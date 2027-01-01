import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { groupFromDraft } from '../../shared/groups.ts';
import type {
  Agent,
  CheckRun,
  EngineId,
  EnginePatch,
  EventBody,
  GroupDraft,
  Project,
  RetryMode,
  RunState,
  Task,
  WorkEvent,
  WorkState,
} from '../../shared/model.ts';
import { applyEvent } from '../../shared/reducer.ts';
import { NO_PUSH, redact, splitCommand, tail } from './engines/command.ts';
import type { EngineAdapter, EngineRun, RunHooks, RunResult } from './engines/engine.ts';
import { messageOf, UserError } from './errors.ts';
import { busyPorts, fence, hasSandbox } from './engines/sandbox.ts';
import {
  addCheckTree,
  addWorktree,
  changedManifests,
  changesSince,
  checkoutAt,
  commitAll,
  dropCheckTree,
  inspectRepo,
  pendingFiles,
  removeWorktree,
  resetWorktree,
  type Tree,
} from './git.ts';
import { killTree, listProcs } from './procs.ts';
import { replay } from './seed.ts';
import { failure, runScript, SCRIPT_MARK, unrunnable, type ScriptInput } from './script.ts';
import type { EventStore } from './store.ts';

export interface NewTask {
  title: string;
  description: string;
  acceptance: string[];
  scope: string;
  agentId: string;
  projectId: string;
  verify: string;
}
export type ProjectPatch = Partial<Pick<Project, 'setup' | 'fenced' | 'ports'>>;

type Stop = 'pause' | 'cancel' | 'shutdown';
interface Live {
  taskId: string;
  agentId: string;
  engine?: EngineRun;
  stop?: Stop;
  /** 正在等使用者决定的审批 */
  asks: Map<string, (ok: boolean) => void>;
  abort: AbortController;
  /** 结束后要马上再跑一轮 */
  again?: boolean;
  done: Promise<void>;
}

/** 使用者填的命令只收一行 */
const oneLine = (text: string) => {
  const command = text.trim();
  if (/[\r\n]/.test(command)) throw new UserError('只能填一行命令，多步可以用 && 连起来');
  if (command.length > 1000) throw new UserError('命令太长，可以写成仓库里的脚本再调用');
  return command;
};
const uid = () => randomUUID().slice(0, 8);
/** 验证命令最长运行多久。测试停在监听模式时要能自己结束 */
const VERIFY_MS = 30 * 60_000;
/** 命令可能是被断网沙箱拦下的，而不是代码有问题 */
const FENCED_OFF =
  /operation not permitted|EPERM|ENOTFOUND|EAI_AGAIN|ENETUNREACH|getaddrinfo|could not resolve|unable to resolve|unknown ?host/i;
const ACTIVE: RunState[] = ['running', 'pausing', 'resuming', 'cancelling', 'collecting'];

/**
 * 真实工作区。负责调度、审批和恢复；状态全部由事件算出来。
 * 和演示引擎不同，这里的每个事件都来自引擎、Git 或使用者的操作。
 */
export class Workshop {
  state: WorkState;
  private readonly store: EventStore;
  private readonly home: string;
  private readonly adapters: Partial<Record<EngineId, EngineAdapter>>;
  private readonly live = new Map<string, Live>();
  private readonly listeners = new Set<(e: WorkEvent) => void>();
  private closing = false;
  /** 事件写不进数据库时不能继续跑，否则界面和记录会对不上 */
  onFatal: (e: unknown) => void = (e) => {
    throw e;
  };

  private constructor(
    store: EventStore,
    home: string,
    adapters: Partial<Record<EngineId, EngineAdapter>>,
    state: WorkState,
  ) {
    this.store = store;
    this.home = home;
    this.adapters = adapters;
    this.state = state;
  }

  static async open(
    store: EventStore,
    home: string,
    adapters: Partial<Record<EngineId, EngineAdapter>>,
  ): Promise<Workshop> {
    mkdirSync(join(home, 'pids'), { recursive: true });
    const w = new Workshop(store, home, adapters, replay(await store.load()));
    await w.recover();
    return w;
  }

  subscribe(fn: (e: WorkEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // ---- 启动与关闭 ----

  /** 上次没有正常结束的执行标为已中断，并清掉可能残留的引擎进程 */
  private async recover() {
    const dir = join(this.home, 'pids');
    const procs = await listProcs();
    for (const name of readdirSync(dir)) {
      const pid = Number(name);
      const command = readFileSync(join(dir, name), 'utf8');
      // 进程号可能已经被别的程序占用，命令对得上才结束
      if (procs.some((p) => p.pid === pid && p.command.includes(command))) await killTree(pid);
      rmSync(join(dir, name), { force: true });
    }
    for (const t of this.state.tasks) {
      const starting = t.state === 'queued' && t.stage !== 'planned';
      const asking = t.state === 'waiting' && t.stage !== 'review';
      if (ACTIVE.includes(t.state) || starting || asking) this.interrupted(t.id);
    }
  }

  private interrupted(taskId: string) {
    this.expireAsks(taskId, '服务已重启');
    this.emit(
      {
        type: 'run.state',
        state: 'interrupted',
        error: '本机服务停止时，这次执行还没结束。会话和工作树都在，可以恢复。',
      },
      taskId,
    );
  }

  async start() {
    await Promise.all(Object.keys(this.adapters).map((id) => this.checkEngine(id as EngineId)));
    this.schedule();
  }

  async shutdown() {
    this.closing = true;
    const all = [...this.live.values()];
    for (const l of all) {
      l.stop = 'shutdown';
      if (!l.engine) l.abort.abort();
    }
    await Promise.all(all.map((l) => l.engine?.close()));
    await Promise.all(all.map((l) => l.done));
    await this.store.close();
  }

  // ---- 配置 ----

  async checkEngine(id: EngineId) {
    const adapter = this.adapters[id];
    if (!adapter) throw new UserError('这个引擎还没有接入');
    this.emit({ type: 'engine.changed', id, patch: { status: 'checking', detail: '' } });
    const { capabilities, ...report } = await adapter.check(
      this.engine(id).command,
      this.state.projects.map((p) => p.path),
    );
    this.emit({ type: 'engine.changed', id, patch: report });
    this.emit({
      type: 'capabilities',
      list: [...this.state.capabilities.filter((c) => !c.engines.includes(id)), ...capabilities],
    });
    this.schedule();
  }

  async setEngine(id: EngineId, patch: EnginePatch) {
    if (!this.adapters[id]) throw new UserError('这个引擎还没有接入');
    if (patch.command !== undefined) {
      this.emit({ type: 'engine.changed', id, patch: { command: patch.command } });
      return this.checkEngine(id);
    }
    // 唯一允许手动改的状态：确认使用还没验证过的版本
    if (patch.status === 'ready' && this.engine(id).status === 'untested-version') {
      this.emit({
        type: 'engine.changed',
        id,
        patch: { status: 'ready', detail: '正在使用未验证的版本' },
      });
      this.schedule();
    }
  }

  setLimit(limit: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20)
      throw new UserError('同时运行的任务数要在 1 到 20 之间');
    this.emit({ type: 'limit.changed', limit });
    this.schedule();
  }

  async addProject(path: string, note: string) {
    const { dir, branch, dirty } = await inspectRepo(path);
    if (this.state.projects.some((p) => p.path === dir))
      throw new UserError('这个仓库已经添加过了');
    const id = `p-${uid()}`;
    this.emit({
      type: 'project.saved',
      project: {
        id,
        name: dir.split('/').at(-1)!,
        branch,
        note: note || dir,
        path: dir,
        setup: '',
        fenced: true,
        ports: [],
      },
    });
    for (const g of this.state.groups.filter((x) => !x.projectId))
      this.emit({
        type: 'group.saved',
        group: { ...g, projectId: id },
        agents: this.state.agents.filter((a) => a.groupId === g.id),
      });
    return { id, dirty };
  }

  /** 只影响之后开工的任务 */
  setProject(id: string, patch: ProjectPatch) {
    const project = this.state.projects.find((p) => p.id === id);
    if (!project) throw new UserError('找不到这个项目');
    const ports = patch.ports ?? project.ports;
    if (!Array.isArray(ports) || !ports.every((p) => Number.isInteger(p) && p > 0 && p < 65536))
      throw new UserError('端口要填 1 到 65535 之间的数字');
    this.emit({
      type: 'project.saved',
      project: {
        ...project,
        setup: oneLine(patch.setup ?? project.setup),
        fenced: !!(patch.fenced ?? project.fenced),
        ports: [...new Set(ports)],
      },
    });
  }

  saveGroup(draft: GroupDraft) {
    if (!draft.name.trim() || !draft.goal.trim() || !draft.members.length)
      throw new UserError('小组要有名字、目标和至少一个成员');
    const { group, agents } = groupFromDraft(this.state, draft, uid);
    this.emit({ type: 'group.saved', group, agents });
    return { id: group.id };
  }

  saveAgent(agent: Agent) {
    if (!agent.name.trim()) throw new UserError('请填写名字');
    const id = agent.id || `ag-${uid()}`;
    this.emit({ type: 'agent.saved', agent: { ...agent, id } });
    this.schedule();
    return { id };
  }

  // ---- 任务 ----

  createTask(input: NewTask) {
    if (!input.title.trim()) throw new UserError('请写清楚要做什么');
    const agent = this.agent(input.agentId);
    if (agent.role === 'lead') throw new UserError('主管不直接做任务，请交给其他成员');
    if (!agent.groupId) throw new UserError(`${agent.name}还没有加入小组`);
    if (!this.state.projects.some((p) => p.id === input.projectId))
      throw new UserError('请先选择项目');
    const verify = oneLine(input.verify ?? '');
    const id = `N-${Math.max(0, ...this.state.tasks.map((t) => Number(t.id.slice(2)))) + 1}`;
    const task: Task = {
      id,
      title: input.title.trim(),
      description: input.description.trim(),
      groupId: agent.groupId,
      projectId: input.projectId,
      stage: 'planned',
      state: 'queued',
      assigneeId: agent.id,
      risk: 'low',
      attempt: 0,
      steps: [],
      activity: '',
      startedAt: null,
      workedMs: 0,
      acceptance: input.acceptance.map((a) => a.trim()).filter(Boolean),
      scope: input.scope.trim() ? [input.scope.trim()] : [],
      deps: [],
      commit: null,
      changes: [],
      evidence: [],
      requires: verify ? ['test'] : [],
      error: null,
      deliveredAt: null,
      sessionId: null,
      tokens: 0,
      verify,
      baseline: null,
    };
    this.emit({ type: 'task.created', task }, id);
    this.schedule();
    return { id };
  }

  async pause(taskId: string) {
    const run = this.live.get(taskId);
    const t = this.task(taskId);
    if (!run || run.stop || !['running', 'waiting'].includes(t.state))
      throw new UserError('任务没有在运行，不能暂停');
    run.stop = 'pause';
    this.emit({ type: 'run.state', state: 'pausing' }, taskId);
    await this.halt(run);
  }

  async cancel(taskId: string) {
    const t = this.task(taskId);
    if (['finished', 'cancelled', 'cancelling'].includes(t.state))
      throw new UserError('任务已经结束');
    const run = this.live.get(taskId);
    this.emit({ type: 'run.state', state: 'cancelling' }, taskId);
    if (run) {
      run.stop = 'cancel';
      await this.halt(run);
    } else {
      this.emit({ type: 'run.state', state: 'cancelled' }, taskId);
    }
  }

  resume(taskId: string) {
    const t = this.task(taskId);
    if (!['paused', 'interrupted'].includes(t.state)) throw new UserError('任务不在可恢复的状态');
    this.ensureReady(t);
    this.emit({ type: 'run.state', state: 'resuming' }, taskId);
    this.launch(taskId, 'continue', false);
  }

  retry(taskId: string, mode: RetryMode) {
    const t = this.task(taskId);
    if (
      !['failed', 'interrupted', 'cancelled', 'paused', 'waiting'].includes(t.state) ||
      this.live.has(taskId)
    )
      throw new UserError('任务还在运行，不能重试');
    this.ensureReady(t);
    this.launch(taskId, mode, true);
  }

  /** 换验证命令。做完之后才换的，要再点重新验证 */
  setVerify(taskId: string, command: string) {
    const t = this.task(taskId);
    if (this.live.has(taskId)) throw new UserError('任务还在运行，先暂停再改验证命令');
    if (['finished', 'cancelled'].includes(t.state)) throw new UserError('任务已经结束');
    const verify = oneLine(command);
    if (verify !== t.verify) this.emit({ type: 'task.verify', command: verify }, taskId);
  }

  /** 不动代码，只把验证命令再跑一遍 */
  verify(taskId: string) {
    const t = this.task(taskId);
    if (this.live.has(taskId)) throw new UserError('任务还在运行');
    if (!t.verify) throw new UserError('这个任务没有填验证命令');
    const done = t.stage === 'review' && t.state === 'waiting';
    if (!t.commit || !(done || t.stage === 'verifying'))
      throw new UserError('还没有可以验证的改动');
    this.ensureFree(t);
    this.emit({ type: 'task.stage', stage: 'verifying', steps: t.steps }, taskId);
    this.launch(taskId, 'continue', false);
  }

  async send(taskId: string, text: string) {
    if (!text.trim()) throw new UserError('消息不能为空');
    const t = this.task(taskId);
    if (['finished', 'cancelled'].includes(t.state))
      throw new UserError('任务已经结束，不能再发消息');
    const run = this.live.get(taskId);
    const delivered = !!run?.engine && !run.stop && (await run.engine.send(text));
    this.emit({ type: 'chat', from: 'you', text, queued: !delivered }, taskId);
    // 做完之后再发消息，就是让它接着改
    if (
      !delivered &&
      !this.live.has(taskId) &&
      this.task(taskId).stage === 'review' &&
      this.task(taskId).state === 'waiting'
    ) {
      this.ensureReady(t);
      this.launch(taskId, 'continue', true);
    }
  }

  decide(approvalId: string, ok: boolean, reason = '') {
    const a = this.state.approvals.find((x) => x.id === approvalId);
    const run = a?.taskId ? this.live.get(a.taskId) : undefined;
    const answer = run?.asks.get(approvalId);
    if (!a || a.status !== 'pending' || !run || !answer) throw new UserError('这项审批已经失效');
    run.asks.delete(approvalId);
    this.emit(
      { type: 'approval.resolved', approvalId, status: ok ? 'approved' : 'rejected', reason },
      a.taskId!,
    );
    if (!run.asks.size && !run.stop) this.emit({ type: 'run.state', state: 'running' }, a.taskId!);
    answer(ok);
    // 平台自己的请求被拒绝，和 Agent 无关，转告它只会白跑一轮
    if (!ok && reason && !a.byPlatform) void this.send(a.taskId!, reason);
  }

  async removeWorktree(id: string) {
    const w = this.state.worktrees.find((x) => x.id === id);
    if (!w) throw new UserError('找不到这个工作树');
    if (this.live.has(w.taskId)) throw new UserError('任务还在运行，不能清理');
    const t = this.task(w.taskId);
    await dropCheckTree(this.tree(t, this.checkPath(w.path)));
    await removeWorktree(this.tree(t, w.path), w.base);
    this.emit({ type: 'worktree.removed', id });
    if (!['finished', 'cancelled'].includes(t.state))
      this.emit({ type: 'run.state', state: 'cancelled' }, t.id);
  }

  // ---- 调度 ----

  private schedule() {
    if (this.closing) return;
    for (const t of this.state.tasks) {
      if (this.live.size >= this.state.limit) return;
      if (t.stage !== 'planned' || t.state !== 'queued' || this.live.has(t.id)) continue;
      if ([...this.live.values()].some((l) => l.agentId === t.assigneeId)) continue;
      const status = this.engine(this.agent(t.assigneeId).engine).status;
      if (status === 'checking') continue;
      this.launch(t.id, 'fresh', true);
    }
  }

  private ensureReady(t: Task) {
    const agent = this.agent(t.assigneeId);
    const e = this.engine(agent.engine);
    if (e.status !== 'ready')
      throw new UserError(`${e.name} 现在不可用：${e.detail || '请先到设置里检测'}`);
    this.ensureFree(t);
  }

  private ensureFree(t: Task) {
    const agent = this.agent(t.assigneeId);
    const busy = [...this.live.values()].find((l) => l.agentId === agent.id);
    if (busy) throw new UserError(`${agent.name}正在做 ${busy.taskId}，请等它完成`);
    if (this.live.size >= this.state.limit)
      throw new UserError(`同时运行的任务已达上限 ${this.state.limit} 个`);
  }

  private launch(taskId: string, mode: RetryMode, newAttempt: boolean) {
    const run: Live = {
      taskId,
      agentId: this.task(taskId).assigneeId,
      asks: new Map(),
      abort: new AbortController(),
      done: Promise.resolve(),
    };
    this.live.set(taskId, run);
    run.done = this.execute(run, mode, newAttempt)
      .catch((e): RunResult => ({ status: 'failed', error: messageOf(e) }))
      .then((result) => this.settle(run, result))
      .catch((e) =>
        this.emit(
          { type: 'run.state', state: 'failed', error: `收尾时出错：${messageOf(e)}` },
          taskId,
        ),
      )
      .finally(() => {
        this.release(run);
        if (run.again && !this.closing) this.launch(taskId, 'continue', false);
        this.schedule();
      });
  }

  /** 先释放占用再公布最终状态，否则界面刚显示已暂停时点恢复会被拒绝 */
  private release(run: Live) {
    if (this.live.get(run.taskId) === run) this.live.delete(run.taskId);
  }

  private async execute(run: Live, mode: RetryMode, newAttempt: boolean): Promise<RunResult> {
    const id = run.taskId;
    const agent = this.agent(run.agentId);
    const engine = this.engine(agent.engine);
    const attempt = this.task(id).attempt + (newAttempt ? 1 : 0);
    // 引擎已经做完，上次停在验证上，接着验证就行
    if (mode === 'continue' && this.task(id).stage === 'verifying' && !this.owed(id).length) {
      if (newAttempt) this.emit({ type: 'run.started', attempt, mode }, id);
      return { status: 'completed', error: '' };
    }
    if (this.task(id).stage !== 'building' || mode === 'fresh')
      this.emit({ type: 'task.stage', stage: 'building', steps: [] }, id);
    if (newAttempt) this.emit({ type: 'run.started', attempt, mode }, id);
    const adapter = this.adapters[agent.engine];
    if (!adapter || engine.status !== 'ready')
      throw new UserError(`${engine.name} 不可用，任务没有启动。${engine.detail}`);

    this.emit({ type: 'activity', text: '准备工作树' }, id);
    const w = await this.ensureWorktree(id, mode, attempt);
    if (run.stop) return { status: 'interrupted', error: '' };
    const problem = await this.prepare(run);
    if (run.stop) return { status: 'interrupted', error: '' };
    if (problem) return { status: 'failed', error: problem };
    const blocked = await this.rehearse(run);
    if (run.stop) return { status: 'interrupted', error: '' };
    if (blocked) return { status: 'failed', error: blocked };

    const text = this.compose(this.task(id));
    this.emit({ type: 'activity', text: `等待 ${engine.name} 启动` }, id);
    this.emit({ type: 'turn.input', text }, id);
    run.engine = await adapter.run(
      {
        command: engine.command,
        cwd: w.path,
        repo: this.tree(this.task(id), w.path).repo,
        text,
        sessionId: this.resumable(this.task(id)),
        model: agent.model && agent.model !== '引擎默认' ? agent.model : null,
        permission: agent.permission,
        instructions: `${agent.instructions}\n只修改当前目录里的文件。不要提交、推送或切换分支，这些由平台完成。${this.worktree(id).setup ? '\n项目的初始化命令已经运行成功，一般不用再安装依赖。' : ''}`,
        env: { ...NO_PUSH, PORT: String(w.port) },
        home: this.home,
        signal: run.abort.signal,
      },
      this.hooks(run, engine.command, adapter.usageScope === 'turn' ? this.task(id).tokens : 0),
    );
    // 启动期间点了暂停或取消
    if (run.stop) await this.halt(run);
    return run.engine.result;
  }

  /**
   * Agent 开工前运行项目的初始化命令，返回失败原因。
   * 命令不在沙箱里，所以每个工作树只在 Agent 动手前运行；之后再跑，可能执行到它改过的脚本。
   */
  private async prepare(run: Live): Promise<string | null> {
    const id = run.taskId;
    const w = this.worktree(id);
    const command = this.state.projects.find((p) => p.id === w.projectId)!.setup;
    if (w.setup !== null) {
      if (command && command !== w.setup)
        this.emit(
          {
            type: 'log',
            level: 'info',
            text: '初始化命令在这个任务开工后改过，这次没有运行。要用新命令，请选「从起点重来」',
          },
          id,
        );
      return null;
    }
    if (command) {
      const problem = await this.initialize(run, command, w.path, '初始化');
      if (problem || run.stop) return problem;
      const files = await pendingFiles(this.tree(this.task(id), w.path));
      if (files.length)
        this.emit(
          {
            type: 'log',
            level: 'warn',
            text: `初始化命令改动了 ${files.length} 处没有被 Git 忽略的文件，会和 Agent 的改动一起提交：${files.slice(0, 5).join('、')}${files.length > 5 ? ' 等' : ''}`,
          },
          id,
        );
    }
    this.emit({ type: 'worktree.setup', id: w.id, command }, id);
    return null;
  }

  /** 在指定目录运行初始化命令，返回失败原因 */
  private async initialize(run: Live, command: string, cwd: string, label: string) {
    const id = run.taskId;
    this.emit({ type: 'run.state', state: 'running' }, id);
    this.emit({ type: 'activity', text: `${label}：运行初始化命令` }, id);
    this.emit({ type: 'log', level: 'cmd', text: redact(command) }, id);
    const from = Date.now();
    const result = await runScript({ command, cwd, ...this.script(run, label) });
    if (run.stop) return null;
    const error = failure(result);
    const shown = redact(tail(result.output, error ? 40 : undefined));
    if (shown) this.emit({ type: 'log', level: error ? 'error' : 'info', text: shown }, id);
    const then = this.task(id).stage === 'verifying' ? '没法验证' : 'Agent 没有开工';
    if (error)
      return `初始化命令${error}。${then}，更多输出见执行日志。\n${redact(tail(result.output, 5))}`.trim();
    const seconds = Math.max(1, Math.round((Date.now() - from) / 1000));
    this.emit({ type: 'log', level: 'ok', text: `${label}完成，用时约 ${seconds} 秒` }, id);
    return null;
  }

  /** 平台自己运行命令时共用的部分 */
  private script(run: Live, label: string): Omit<ScriptInput, 'command' | 'cwd'> {
    return {
      env: { PORT: String(this.worktree(run.taskId).port) },
      signal: run.abort.signal,
      started: (pid) => writeFileSync(join(this.home, 'pids', String(pid)), SCRIPT_MARK),
      progress: (line) => {
        if (run.stop) return;
        const text = `${label}：${redact(line).slice(0, 80)}`;
        this.emit({ type: 'activity', text }, run.taskId);
      },
    };
  }

  // ---- 验证 ----

  private checkPath = (path: string) => `${path}-check`;

  /**
   * 准备验证用的工作树，返回失败原因。
   * 和开发用的分开，Agent 在开发目录里动过依赖，不会影响验证结果。
   * 先停在起点的原始代码上装依赖，这时初始化命令不会执行到 Agent 改过的脚本。
   */
  private async ensureCheck(run: Live): Promise<string | null> {
    const id = run.taskId;
    const w = this.worktree(id);
    if (w.check && existsSync(w.check.path)) return null;
    const path = this.checkPath(w.path);
    await addCheckTree(this.tree(this.task(id), path), w.base);
    if (w.setup) {
      const problem = await this.initialize(run, w.setup, path, '准备验证环境');
      if (problem || run.stop) return problem;
    }
    this.emit({ type: 'worktree.check', id: w.id, check: { path, at: w.base } }, id);
    return null;
  }

  /**
   * 开工前在原始代码上试跑验证命令，返回不能开工的原因。
   * 命令跑不起来就不浪费额度；原本就不通过只记下来，不拦。
   */
  private async rehearse(run: Live): Promise<string | null> {
    const id = run.taskId;
    const t = this.task(id);
    if (!t.verify || t.baseline) return null;
    const problem = await this.ensureCheck(run);
    if (problem || run.stop) return problem;
    const { check, base } = this.worktree(id);
    if (t.commit) await checkoutAt(this.tree(t, check!.path), base);
    const got = await this.runVerify(run, '试跑验证命令');
    if (!got) return null;
    this.emit({ type: 'baseline', run: got.run }, id);
    if (got.unrunnable)
      return `验证命令${got.run.result}。Agent 没有开工，请在「验证」里改好命令再重试。\n${tail(got.run.output, 5)}`.trim();
    this.emit(
      got.run.ok
        ? { type: 'log', level: 'ok', text: '原始代码上通过，开始开发' }
        : {
            type: 'log',
            level: 'warn',
            text: '原始代码上就没有通过。如果任务就是要修它，这是正常的；否则可能是原有的问题',
          },
      id,
    );
    return null;
  }

  /** 在 Agent 改完的提交上运行验证命令，返回没法验证的原因 */
  private async examine(run: Live): Promise<string | null> {
    const id = run.taskId;
    const problem = await this.ensureCheck(run);
    if (problem || run.stop) return problem;
    const t = this.task(id);
    const w = this.worktree(id);
    const tree = this.tree(t, w.check!.path);
    const commit = t.commit!;
    await checkoutAt(tree, commit);

    const files = w.setup ? await changedManifests(tree.repo, w.check!.at, commit) : [];
    if (files.length) {
      const ok = await this.ask(run, {
        byPlatform: true,
        title: '依赖清单变了，要重新初始化吗？',
        command: w.setup!,
        reason: `改动了 ${files.slice(0, 5).join('、')}。初始化命令不在沙箱里，可能执行到 Agent 改过的脚本，请先看一眼「代码变更」。不同意就用原来的依赖验证。`,
      });
      if (run.stop) return null;
      if (ok) {
        const failed = await this.initialize(run, w.setup!, tree.dir, '重新初始化');
        if (failed || run.stop) return failed;
        this.emit({ type: 'worktree.check', id: w.id, check: { ...w.check!, at: commit } }, id);
      } else {
        this.emit({ type: 'log', level: 'warn', text: '没有重新初始化，用原来的依赖验证' }, id);
      }
    }

    const got = await this.runVerify(run, '验证', commit);
    if (!got) return null;
    const ev = { id: `ev-${uid()}`, kind: 'test' as const, title: t.verify, commit };
    this.emit(
      {
        type: 'evidence',
        evidence: { ...ev, ok: got.run.ok, summary: got.run.result, run: got.run },
      },
      id,
    );
    return null;
  }

  /** 运行一次验证命令。中途停下，或使用者不同意运行时返回 null */
  private async runVerify(run: Live, label: string, commit?: string) {
    const id = run.taskId;
    const { verify: command, projectId } = this.task(id);
    const project = this.state.projects.find((p) => p.id === projectId)!;
    const cwd = this.worktree(id).check!.path;
    const fenced = project.fenced && hasSandbox();
    // 原始代码不用问；Agent 改过的代码没有沙箱时，每次都要使用者同意
    if (commit && !fenced) {
      const ok = await this.ask(run, {
        byPlatform: true,
        title: '运行验证命令',
        command: redact(command),
        reason: `${project.fenced ? '当前系统没有可用的沙箱' : '这个项目关掉了验证沙箱'}，命令会直接运行 Agent 改过的代码，权限和你自己在终端里运行一样。`,
      });
      if (run.stop) return null;
      if (!ok) {
        this.emit({ type: 'log', level: 'warn', text: '你没有同意运行，这次没有验证' }, id);
        return null;
      }
    }
    const blocked = fenced ? (await busyPorts()).filter((p) => !project.ports.includes(p)) : [];
    this.emit({ type: 'run.state', state: 'running' }, id);
    this.emit({ type: 'activity', text: label }, id);
    this.emit({ type: 'log', level: 'cmd', text: redact(command) }, id);
    const from = Date.now();
    const common = this.script(run, label);
    const result = await runScript({
      ...common,
      command,
      cwd,
      // 多数测试工具看到 CI 就不会进入监听模式
      env: { ...common.env, CI: 'true' },
      timeoutMs: VERIFY_MS,
      tidy: true,
      ...(fenced
        ? {
            // 反正连不出去，留着代理设置只会让报错更难懂
            hide: /_proxy$/i,
            wrap: (argv: string[]) =>
              fence(argv, {
                cwd,
                writable: true,
                home: this.home,
                state: [],
                locked: [],
                offline: { blocked },
              }),
          }
        : {}),
    });
    if (run.stop) return null;
    const why = failure(result);
    const hint =
      why && fenced && FENCED_OFF.test(result.output)
        ? '。输出里有被拒绝或连不上网的报错，可能是断网沙箱造成的，可以在「代码与工作树」里调整'
        : '';
    const checked: CheckRun = {
      command: redact(command),
      code: result.code,
      ok: !why,
      result: why ? `${why}${hint}` : '通过',
      seconds: Math.round((Date.now() - from) / 100) / 10,
      output: redact(tail(result.output, 60)),
      fenced,
    };
    const shown = tail(checked.output, why ? 20 : undefined);
    if (shown) this.emit({ type: 'log', level: 'info', text: shown }, id);
    return { run: checked, unrunnable: unrunnable(result) };
  }

  private hooks(run: Live, command: string, usedBefore: number): RunHooks {
    const id = run.taskId;
    return {
      process: (pid, mark = splitCommand(command).at(-1)!) =>
        writeFileSync(join(this.home, 'pids', String(pid)), mark),
      session: (sessionId) => {
        if (this.task(id).sessionId !== sessionId) this.emit({ type: 'session', sessionId }, id);
      },
      started: () => {
        if (!run.stop) this.emit({ type: 'run.state', state: 'running' }, id);
      },
      acked: () => {
        this.emit({ type: 'turn.acked' }, id);
        if (!run.stop) this.emit({ type: 'activity', text: '正在处理' }, id);
      },
      log: (level, text) => {
        this.emit({ type: 'log', level, text }, id);
        if (level === 'cmd' && !run.stop)
          this.emit({ type: 'activity', text: text.split('\n')[0].slice(0, 80) }, id);
      },
      say: (text) => this.emit({ type: 'chat', from: 'agent', text }, id),
      steps: (steps) => this.emit({ type: 'steps', steps }, id),
      usage: (tokens) => this.emit({ type: 'usage', tokens: usedBefore + tokens }, id),
      approve: (r) => this.ask(run, r),
    };
  }

  /** 请使用者决定，等到有结果为止。任务停下时自动算作不同意 */
  private ask(
    run: Live,
    r: { title: string; command: string; reason: string; byPlatform?: boolean },
  ): Promise<boolean> {
    if (run.stop) return Promise.resolve(false);
    const id = run.taskId;
    const approvalId = `a-${uid()}`;
    const answer = new Promise<boolean>((ok) => run.asks.set(approvalId, ok));
    this.emit(
      {
        type: 'approval.requested',
        approval: {
          id: approvalId,
          kind: 'danger',
          title: r.title,
          groupId: this.task(id).groupId,
          taskId: id,
          risk: 'high',
          commit: null,
          command: r.command,
          detail: r.reason,
          ...(r.byPlatform ? { byPlatform: true } : {}),
          plan: null,
          requestedAt: Date.now(),
          status: 'pending',
          resolvedAt: null,
          reason: '',
        },
      },
      id,
    );
    this.emit({ type: 'run.state', state: 'waiting' }, id);
    return answer;
  }

  /** 让引擎停下，并确认它和它启动的命令都已退出 */
  private async halt(run: Live) {
    this.expireAsks(run.taskId, run.stop === 'pause' ? '任务已暂停' : '任务已取消');
    run.asks.forEach((answer) => answer(false));
    run.asks.clear();
    // 引擎还在启动，直接中止
    if (!run.engine) return run.abort.abort();
    const confirmed = await run.engine.interrupt();
    if (!confirmed)
      this.emit(
        { type: 'log', level: 'warn', text: '引擎没有及时确认打断，已直接结束它的进程' },
        run.taskId,
      );
    await run.engine.close();
  }

  private async settle(run: Live, result: RunResult) {
    const id = run.taskId;
    await run.engine?.close();
    // 之后再要停，停的是平台自己运行的命令
    run.engine = undefined;
    this.expireAsks(id, '执行已结束');
    if (run.stop || result.status !== 'completed') this.release(run);
    if (!(await this.stopped(run))) {
      if (result.status === 'completed') await this.collect(run);
      else this.fail(run, result.error || '引擎意外停止，没有给出原因');
    }
    await this.sweepPids();
  }

  private async sweepPids() {
    const dir = join(this.home, 'pids');
    const pids = readdirSync(dir);
    if (!pids.length) return;
    const alive = new Set((await listProcs()).map((p) => String(p.pid)));
    for (const p of pids) if (!alive.has(p)) rmSync(join(dir, p), { force: true });
  }

  private fail(run: Live, error: string) {
    this.release(run);
    this.emit({ type: 'run.state', state: 'failed', error }, run.taskId);
  }

  /** 使用者要求停下时，公布最终状态并返回 true */
  private stopped(run: Live): boolean {
    const id = run.taskId;
    if (!run.stop) return false;
    this.release(run);
    if (run.stop === 'shutdown') this.interrupted(id);
    if (run.stop === 'cancel') this.emit({ type: 'run.state', state: 'cancelled' }, id);
    if (run.stop === 'pause') {
      this.emit({ type: 'run.state', state: 'paused' }, id);
      this.emit(
        { type: 'log', level: 'info', text: '引擎和它启动的命令都已停止。会话和工作树保留。' },
        id,
      );
    }
    return true;
  }

  /** 一轮正常结束：由平台提交改动、计算差异，再运行验证命令 */
  private async collect(run: Live) {
    const id = run.taskId;
    if (this.task(id).stage !== 'verifying') {
      const t = this.task(id);
      const w = this.worktree(id);
      const tree = this.tree(t, w.path);
      const head = await commitAll(tree, w.base, `${id} ${t.title}`);
      if (head && head.slice(0, 7) !== t.commit) {
        this.emit(
          { type: 'changes', commit: head.slice(0, 7), files: await changesSince(tree, w.base) },
          id,
        );
      } else {
        this.emit({ type: 'log', level: 'warn', text: '这一轮没有改动任何文件' }, id);
      }
    }
    // 这一轮快结束时说的话，引擎可能没接住，接着再跑一轮
    if (this.again(run)) return;

    const t = this.task(id);
    const fresh = !t.evidence.some((e) => e.kind === 'test' && e.commit === t.commit);
    if (t.verify && t.commit && (t.stage === 'verifying' || fresh)) {
      if (t.stage !== 'verifying')
        this.emit({ type: 'task.stage', stage: 'verifying', steps: t.steps }, id);
      const problem = await this.examine(run);
      if (this.stopped(run)) return;
      if (problem) return this.fail(run, problem);
      // 验证期间说的话
      if (this.again(run)) return;
    }
    this.release(run);
    this.emit({ type: 'run.state', state: 'waiting' }, id);
    this.emit({ type: 'task.stage', stage: 'review', steps: this.task(id).steps }, id);
  }

  private again(run: Live): boolean {
    run.again = this.owed(run.taskId).length > 0;
    return run.again;
  }

  private async ensureWorktree(id: string, mode: RetryMode, attempt: number) {
    const t = this.task(id);
    const old = this.state.worktrees.find((w) => w.taskId === id);
    if (old && existsSync(old.path)) {
      if (mode === 'fresh') {
        const { setup } = this.state.projects.find((p) => p.id === t.projectId)!;
        // 初始化命令会重新跑，被忽略的文件里可能有 Agent 改过的脚本，要一起清掉
        const backup = `${id.toLowerCase()}-${attempt}`;
        await resetWorktree(this.tree(t, old.path), old.base, backup, !!setup);
        this.emit({ type: 'worktree.setup', id: old.id, command: null }, id);
        await dropCheckTree(this.tree(t, this.checkPath(old.path)));
        this.emit({ type: 'worktree.check', id: old.id, check: null }, id);
      }
      return old;
    }
    if (old) throw new UserError('工作树目录不见了，可能被手动删除。请取消这个任务后重新下达');
    const project = this.state.projects.find((p) => p.id === t.projectId)!;
    const path = join(this.home, 'worktrees', project.id, id.toLowerCase());
    const branch = `qunjiang/${id.toLowerCase()}`;
    const { dirty } = await inspectRepo(project.path);
    const base = await addWorktree({ repo: project.path, dir: path }, branch);
    if (dirty)
      this.emit(
        { type: 'log', level: 'warn', text: `主仓库有 ${dirty} 处未提交的改动，不会带进这个任务` },
        id,
      );
    const worktree = {
      id: `wt-${id}`,
      taskId: id,
      projectId: project.id,
      branch,
      base,
      port: 4400 + Number(id.slice(2)),
      merged: false,
      path,
      setup: null,
      check: null,
    };
    this.emit({ type: 'worktree.created', worktree }, id);
    return worktree;
  }

  /** 引擎还没受理过任何输入的会话是空的，续接会失败，当作没有会话 */
  private resumable(t: Task): string | null {
    const from =
      this.state.events.findLast((e) => e.taskId === t.id && e.type === 'session')?.seq ?? Infinity;
    return t.sessionId &&
      this.state.events.some((e) => e.taskId === t.id && e.type === 'turn.acked' && e.seq > from)
      ? t.sessionId
      : null;
  }

  /** 使用者说过、但还没交给引擎的话 */
  private owed(taskId: string): string[] {
    const events = this.state.events.filter((e) => e.taskId === taskId);
    const from = events.findLast((e) => e.type === 'turn.input')?.seq ?? 0;
    return events.flatMap((e) =>
      e.type === 'chat' && e.from === 'you' && e.queued && e.seq > from ? [e.text] : [],
    );
  }

  /** 组织发给引擎的输入：首次给完整任务，之后给还没送达的内容 */
  private compose(t: Task): string {
    const events = this.state.events.filter((e) => e.taskId === t.id);
    const lastInput = events.findLast((e) => e.type === 'turn.input');
    const acked =
      !lastInput || events.some((e) => e.type === 'turn.acked' && e.seq > lastInput.seq);
    const news = this.owed(t.id);
    const first = [
      `任务：${t.title}`,
      t.description,
      t.acceptance.length ? `验收标准：\n${t.acceptance.map((a) => `- ${a}`).join('\n')}` : '',
      t.scope.length ? `改动范围：${t.scope.join('、')}` : '',
      '完成后用几句中文说明改了什么、怎么验证的。',
    ];
    const opening = !this.resumable(t)
      ? first
      : !acked && lastInput.type === 'turn.input'
        ? [lastInput.text]
        : news.length
          ? []
          : ['继续完成这个任务。上一轮没有做完，先检查当前目录的现状，再接着做。'];
    return [...opening, ...news].filter(Boolean).join('\n\n');
  }

  // ---- 内部 ----

  private expireAsks(taskId: string, reason: string) {
    for (const a of this.state.approvals.filter(
      (x) => x.taskId === taskId && x.status === 'pending',
    )) {
      this.emit({ type: 'approval.resolved', approvalId: a.id, status: 'expired', reason }, taskId);
    }
  }

  private tree(t: Task, dir: string): Tree {
    return { repo: this.state.projects.find((p) => p.id === t.projectId)!.path, dir };
  }
  private task(id: string): Task {
    const t = this.state.tasks.find((x) => x.id === id);
    if (!t) throw new UserError(`找不到任务 ${id}`);
    return t;
  }
  private worktree(taskId: string) {
    return this.state.worktrees.find((w) => w.taskId === taskId)!;
  }
  private agent(id: string): Agent {
    const a = this.state.agents.find((x) => x.id === id);
    if (!a) throw new UserError('找不到这个 Agent');
    return a;
  }
  private engine(id: EngineId) {
    return this.state.engines.find((e) => e.id === id)!;
  }

  /** 先算出新状态，写进数据库之后再通知界面 */
  private emit(body: EventBody, taskId: string | null = null) {
    const agentId = taskId
      ? (this.state.tasks.find((t) => t.id === taskId)?.assigneeId ?? null)
      : null;
    const event = {
      ...body,
      seq: this.state.seq + 1,
      at: Date.now(),
      taskId,
      agentId,
    } as WorkEvent;
    this.state = applyEvent(this.state, event);
    this.store.append(event).then(
      () => this.listeners.forEach((fn) => fn(event)),
      (e) => this.closing || this.onFatal(e),
    );
  }
}
