import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { groupFromDraft } from '../../shared/groups.ts';
import type {
  Agent,
  EngineId,
  EnginePatch,
  EventBody,
  GroupDraft,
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
import {
  addWorktree,
  changesSince,
  commitAll,
  inspectRepo,
  pendingFiles,
  removeWorktree,
  resetWorktree,
  type Tree,
} from './git.ts';
import { killTree, listProcs } from './procs.ts';
import { replay } from './seed.ts';
import { runSetup, SETUP_MARK } from './setup.ts';
import type { EventStore } from './store.ts';

export interface NewTask {
  title: string;
  description: string;
  acceptance: string[];
  scope: string;
  agentId: string;
  projectId: string;
}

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

const uid = () => randomUUID().slice(0, 8);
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
  setProject(id: string, setup: string) {
    const project = this.state.projects.find((p) => p.id === id);
    if (!project) throw new UserError('找不到这个项目');
    const command = setup.trim();
    if (/[\r\n]/.test(command)) throw new UserError('只能填一行命令，多步可以用 && 连起来');
    if (command.length > 1000) throw new UserError('命令太长，可以写成仓库里的脚本再调用');
    this.emit({ type: 'project.saved', project: { ...project, setup: command } });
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
      requires: [],
      error: null,
      deliveredAt: null,
      sessionId: null,
      tokens: 0,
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
    if (!ok && reason) void this.send(a.taskId!, reason);
  }

  async removeWorktree(id: string) {
    const w = this.state.worktrees.find((x) => x.id === id);
    if (!w) throw new UserError('找不到这个工作树');
    if (this.live.has(w.taskId)) throw new UserError('任务还在运行，不能清理');
    const t = this.task(w.taskId);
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
      this.emit({ type: 'run.state', state: 'running' }, id);
      this.emit({ type: 'activity', text: '运行初始化命令' }, id);
      this.emit({ type: 'log', level: 'cmd', text: redact(command) }, id);
      const from = Date.now();
      const { error, output } = await runSetup({
        command,
        cwd: w.path,
        env: { PORT: String(w.port) },
        signal: run.abort.signal,
        started: (pid) => writeFileSync(join(this.home, 'pids', String(pid)), SETUP_MARK),
        progress: (line) => {
          if (!run.stop)
            this.emit({ type: 'activity', text: `初始化：${redact(line).slice(0, 80)}` }, id);
        },
      });
      if (run.stop) return null;
      const shown = redact(tail(output, error ? 40 : undefined));
      if (shown) this.emit({ type: 'log', level: error ? 'error' : 'info', text: shown }, id);
      if (error)
        return `${error}。Agent 没有开工，更多输出见执行日志。\n${redact(tail(output, 5))}`.trim();
      const seconds = Math.max(1, Math.round((Date.now() - from) / 1000));
      this.emit({ type: 'log', level: 'ok', text: `初始化完成，用时约 ${seconds} 秒` }, id);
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
      approve: (r) => {
        if (run.stop) return Promise.resolve(false);
        const t = this.task(id);
        const approvalId = `a-${uid()}`;
        const answer = new Promise<boolean>((ok) => run.asks.set(approvalId, ok));
        this.emit(
          {
            type: 'approval.requested',
            approval: {
              id: approvalId,
              kind: 'danger',
              title: r.title,
              groupId: t.groupId,
              taskId: id,
              risk: 'high',
              commit: null,
              command: r.command,
              detail: r.reason,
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
      },
    };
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
    const pid = readdirSync(join(this.home, 'pids'));
    if (pid.length) {
      const alive = new Set((await listProcs()).map((p) => String(p.pid)));
      pid
        .filter((p) => !alive.has(p))
        .forEach((p) => rmSync(join(this.home, 'pids', p), { force: true }));
    }
    this.expireAsks(id, '执行已结束');
    if (run.stop || result.status !== 'completed') this.release(run);
    if (run.stop === 'shutdown') return this.interrupted(id);
    if (run.stop === 'cancel') return void this.emit({ type: 'run.state', state: 'cancelled' }, id);
    if (run.stop === 'pause') {
      this.emit({ type: 'run.state', state: 'paused' }, id);
      return void this.emit(
        { type: 'log', level: 'info', text: '引擎和它启动的命令都已停止。会话和工作树保留。' },
        id,
      );
    }
    if (result.status !== 'completed') {
      return void this.emit(
        { type: 'run.state', state: 'failed', error: result.error || '引擎意外停止，没有给出原因' },
        id,
      );
    }
    await this.collect(run);
  }

  /** 一轮正常结束：由平台提交改动并计算差异 */
  private async collect(run: Live) {
    const id = run.taskId;
    const t = this.task(id);
    const w = this.state.worktrees.find((x) => x.taskId === id)!;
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
    // 这一轮快结束时说的话，引擎可能没接住，接着再跑一轮
    run.again = this.owed(id).length > 0;
    if (run.again) return;
    this.release(run);
    this.emit({ type: 'run.state', state: 'waiting' }, id);
    this.emit({ type: 'task.stage', stage: 'review', steps: this.task(id).steps }, id);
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
