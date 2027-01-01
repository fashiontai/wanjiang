import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { touchedChecks } from '../../shared/checks.ts';
import { groupFromDraft } from '../../shared/groups.ts';
import type {
  Agent,
  Approval,
  CheckRun,
  EngineId,
  Evidence,
  EnginePatch,
  EventBody,
  Finding,
  GroupDraft,
  Plan,
  Project,
  RetryMode,
  RunState,
  Task,
  WorkEvent,
  WorkState,
} from '../../shared/model.ts';
import { builders, ordered, planProblems } from '../../shared/plan.ts';
import { applyEvent, required } from '../../shared/reducer.ts';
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
import { parsePlan, planBrief, planCorrection, planRevision } from './plan.ts';
import {
  AnswerError,
  correction,
  feedback,
  judge,
  parseDisputes,
  parseReview,
  placeFiles,
  reviewBrief,
  type Rerun,
  type ReviewAnswer,
} from './review.ts';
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
  reviewerId: string | null;
}
export interface NewPlan {
  goal: string;
  description: string;
  groupId: string;
  projectId: string;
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
  /** 现在跑的是评审者，使用者的话不能发给它 */
  reviewing?: boolean;
  /** 开发者这一轮说过的原话，只用来找异议 */
  said: string;
  done: Promise<void>;
}

/** 已经证实、还没有了结的意见 */
const unsettled = (f: Finding) =>
  f.verdict === 'confirmed' && (f.status === 'open' || f.status === 'disputed');
const lines = (list: string[]) => list.map((x) => x.trim()).filter(Boolean);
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
const REPRO_MS = 5 * 60_000;
/** 平台最多自动退回几轮，之后交给使用者 */
const ROUNDS = 2;
/** 评审结果格式不对时，最多让它重交几次 */
const CORRECTIONS = 2;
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
      // 方案在等使用者确认，和服务有没有停过无关
      const ready = this.state.approvals.some(
        (a) => a.taskId === t.id && a.kind === 'plan' && a.status === 'pending',
      );
      const asking = t.state === 'waiting' && t.stage !== 'review' && !ready;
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
    if (agent.role === 'reviewer') throw new UserError('审查成员只负责评审，请交给其他成员');
    if (!agent.groupId) throw new UserError(`${agent.name}还没有加入小组`);
    if (!this.state.projects.some((p) => p.id === input.projectId))
      throw new UserError('请先选择项目');
    const verify = oneLine(input.verify ?? '');
    const reviewerId = this.reviewer(input.reviewerId ?? null);
    return this.addTask({
      title: input.title.trim(),
      description: input.description.trim(),
      groupId: agent.groupId,
      projectId: input.projectId,
      assigneeId: agent.id,
      acceptance: lines(input.acceptance),
      scope: lines([input.scope]),
      verify,
      reviewerId,
    });
  }

  /** 让小组主管只读代码，给出拆解方案 */
  createPlan(input: NewPlan) {
    if (!input.goal.trim()) throw new UserError('请写清楚要做什么');
    const group = this.state.groups.find((g) => g.id === input.groupId);
    if (!group) throw new UserError('找不到这个小组');
    if (!this.state.projects.some((p) => p.id === input.projectId))
      throw new UserError('请先选择项目');
    if (!builders(this.state.agents, group.id).length)
      throw new UserError(`${group.name}里还没有能做开发的成员`);
    return this.addTask({
      kind: 'plan',
      title: input.goal.trim(),
      description: input.description.trim(),
      groupId: group.id,
      projectId: input.projectId,
      assigneeId: this.agent(group.leadId).id,
    });
  }

  private addTask(
    given: Pick<Task, 'title' | 'description' | 'groupId' | 'projectId' | 'assigneeId'> &
      Partial<Task>,
  ) {
    const id = `N-${Math.max(0, ...this.state.tasks.map((t) => Number(t.id.slice(2)))) + 1}`;
    const { verify = '', reviewerId = null, manual = '' } = given;
    const task: Task = {
      kind: 'build',
      planId: null,
      stage: 'planned',
      state: 'queued',
      risk: 'low',
      attempt: 0,
      steps: [],
      activity: '',
      startedAt: null,
      workedMs: 0,
      acceptance: [],
      scope: [],
      deps: [],
      released: false,
      commit: null,
      changes: [],
      evidence: [],
      requires: required(verify, reviewerId, manual),
      error: null,
      deliveredAt: null,
      sessionId: null,
      tokens: 0,
      verify,
      manual,
      baseline: null,
      reviewerId,
      reviews: [],
      findings: [],
      rounds: 0,
      ...given,
      id,
    };
    this.emit({ type: 'task.created', task }, id);
    this.schedule();
    return { id };
  }

  // ---- 拆解方案 ----

  private planErrors(plan: Plan): string[] {
    return planProblems(plan, this.state)
      .filter((p) => p.level === 'error')
      .map((p) => {
        const at = plan.items.find((i) => i.id === p.itemId);
        return at ? `「${at.title || at.id}」${p.text}` : p.text;
      });
  }

  /** 使用者确认（可能改过的）方案，建好全部任务 */
  async confirmPlan(approvalId: string, edited: Plan) {
    const a = this.state.approvals.find((x) => x.id === approvalId);
    if (!a?.plan || a.status !== 'pending' || this.live.has(a.taskId!))
      throw new UserError('这份方案已经失效');
    const source = this.task(a.taskId!);
    const plan: Plan = {
      ...edited,
      goal: source.title,
      groupId: source.groupId,
      projectId: source.projectId,
      items: edited.items.map((i) => ({
        ...i,
        verify: oneLine(i.verify),
        manual: i.manual.trim(),
        acceptance: lines(i.acceptance),
        scope: lines(i.scope),
      })),
    };
    const errors = this.planErrors(plan);
    if (errors.length) throw new UserError(`方案还不能开工：${errors.join('；')}`);

    this.emit({ type: 'approval.resolved', approvalId, status: 'approved', reason: '' }, source.id);
    const ids = new Map<string, string>();
    for (const i of ordered(plan.items)) {
      const { id } = this.addTask({
        planId: source.id,
        title: i.title.trim(),
        description: [i.description.trim(), `这个任务是「${source.title}」的一部分。`]
          .filter(Boolean)
          .join('\n\n'),
        groupId: plan.groupId,
        projectId: plan.projectId,
        assigneeId: i.assigneeId,
        acceptance: i.acceptance,
        scope: i.scope,
        deps: i.deps.map((d) => ids.get(d)!),
        risk: i.risk,
        verify: i.verify,
        manual: i.verify ? '' : i.manual,
        reviewerId: plan.review ? this.usualReviewer(i.assigneeId, plan.groupId) : null,
      });
      ids.set(i.id, id);
    }
    const text = `方案已确认，建了 ${ids.size} 个任务：${[...ids.values()].join('、')}`;
    this.emit({ type: 'log', level: 'ok', text }, source.id);
    this.emit({ type: 'run.state', state: 'finished' }, source.id);
    this.emit({ type: 'task.stage', stage: 'done', steps: source.steps }, source.id);
    await this.dropPlanTree(source);
    return { ids: [...ids.values()] };
  }

  /** 优先同组、换一种引擎、现在可用的审查成员 */
  private usualReviewer(assigneeId: string, groupId: string): string | null {
    const mine = this.agent(assigneeId).engine;
    const score = (a: Agent) =>
      (this.engine(a.engine).status === 'ready' ? 4 : 0) +
      (a.engine === mine ? 0 : 2) +
      (a.groupId === groupId ? 1 : 0);
    const list = this.state.agents.filter((a) => a.role === 'reviewer');
    return list.sort((x, y) => score(y) - score(x))[0]?.id ?? null;
  }

  private async dropPlanTree(t: Task) {
    const w = this.state.worktrees.find((x) => x.taskId === t.id);
    if (!w) return;
    await dropCheckTree(this.tree(t, w.path));
    this.emit({ type: 'worktree.removed', id: w.id }, t.id);
  }

  /** 前面任务的改动还不会自动带过来，由使用者合到自己的分支后放行 */
  unblock(taskId: string) {
    const t = this.task(taskId);
    if (t.stage !== 'planned' || t.state !== 'queued' || !t.deps.length || t.released)
      throw new UserError('这个任务不需要放行');
    const early = t.deps.filter((d) => !['review', 'done'].includes(this.task(d).stage));
    if (early.length) throw new UserError(`还要等 ${early.join('、')} 做完`);
    this.emit({ type: 'task.released' }, taskId);
    this.schedule();
  }

  /** 使用者亲自看过当前的改动，认为没问题 */
  looked(taskId: string) {
    const t = this.task(taskId);
    if (!t.manual || !t.commit || t.stage !== 'review' || t.state !== 'waiting')
      throw new UserError('现在没有需要你看的改动');
    const evidence: Evidence = {
      id: `ev-${uid()}`,
      kind: 'human',
      title: '你看过了',
      ok: true,
      commit: t.commit,
      summary: t.manual,
    };
    this.emit({ type: 'evidence', evidence }, taskId);
  }

  // ---- 执行控制 ----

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
    if (t.rounds) this.emit({ type: 'round', count: 0 }, taskId);
    this.launch(taskId, mode, true);
  }

  /** 换验证命令。做完之后才换的，要再点重新验证 */
  setVerify(taskId: string, command: string) {
    const t = this.task(taskId);
    if (this.live.has(taskId)) throw new UserError('任务还在运行，先暂停再改验证命令');
    if (['finished', 'cancelled'].includes(t.state)) throw new UserError('任务已经结束');
    if (t.kind === 'plan') throw new UserError('拆解不需要验证');
    const verify = oneLine(command);
    if (verify !== t.verify) this.emit({ type: 'task.verify', command: verify }, taskId);
  }

  private reviewer(id: string | null): string | null {
    if (id && this.agent(id).role !== 'reviewer')
      throw new UserError('评审要交给职责是「审查」的成员');
    return id || null;
  }

  setReviewer(taskId: string, id: string | null) {
    const t = this.task(taskId);
    if (this.live.has(taskId)) throw new UserError('任务还在运行，先暂停再换评审者');
    if (['finished', 'cancelled'].includes(t.state)) throw new UserError('任务已经结束');
    if (t.kind === 'plan') throw new UserError('拆解不需要评审');
    const reviewerId = this.reviewer(id);
    if (reviewerId === t.reviewerId) return;
    this.emit({ type: 'task.reviewer', reviewerId }, taskId);
    if (t.commit && t.reviews.length) this.conclude(taskId);
  }

  /** 使用者认为这条意见不用改 */
  dismiss(taskId: string, findingId: string, reason: string) {
    const t = this.task(taskId);
    if (this.live.has(taskId)) throw new UserError('任务还在运行，等它停下再决定');
    const f = t.findings.find((x) => x.id === findingId);
    if (!f || !unsettled(f)) throw new UserError('这条意见已经处理过了');
    if (!reason.trim()) throw new UserError('请写一句不用改的理由');
    this.emit({ type: 'finding', id: f.id, patch: { status: 'dismissed', reason } }, taskId);
    this.conclude(taskId);
  }

  /** 使用者认为没解决的意见都成立，让开发者接着改 */
  pursue(taskId: string) {
    const t = this.task(taskId);
    const list = t.findings.filter(unsettled);
    if (this.live.has(taskId)) throw new UserError('任务还在运行，等它停下再决定');
    if (!list.length) throw new UserError('没有需要改的意见');
    this.ensureReady(t);
    for (const f of list)
      this.emit({ type: 'finding', id: f.id, patch: { status: 'open', reason: '' } }, taskId);
    this.emit({ type: 'round', count: 0 }, taskId);
    this.tell(taskId, feedback(list, true));
    this.launch(taskId, 'continue', true);
  }

  /** 不动代码，把验证命令再跑一遍；还缺评审时接着评审 */
  verify(taskId: string) {
    const t = this.task(taskId);
    if (this.live.has(taskId)) throw new UserError('任务还在运行');
    if (!t.verify && !t.reviewerId) throw new UserError('这个任务没有填验证命令，也没有评审者');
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
    const delivered = !!run?.engine && !run.stop && !run.reviewing && (await run.engine.send(text));
    this.emit({ type: 'chat', from: 'you', text, queued: !delivered }, taskId);
    // 做完之后再发消息，就是让它接着改
    if (
      !delivered &&
      !this.live.has(taskId) &&
      (this.task(taskId).stage === 'review' || t.kind === 'plan') &&
      this.task(taskId).state === 'waiting'
    ) {
      this.ensureReady(t);
      this.emit({ type: 'round', count: 0 }, taskId);
      this.launch(taskId, 'continue', true);
    }
  }

  decide(approvalId: string, ok: boolean, reason = '') {
    const a = this.state.approvals.find((x) => x.id === approvalId);
    if (a?.kind === 'plan' && a.status === 'pending') return this.dropPlan(a.id, a.taskId!, ok);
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

  /** 放弃方案。确认要走 confirmPlan，因为方案可能改过 */
  private dropPlan(approvalId: string, taskId: string, ok: boolean) {
    if (ok) throw new UserError('请打开方案，看过之后再确认');
    this.emit({ type: 'approval.resolved', approvalId, status: 'rejected', reason: '' }, taskId);
    this.emit({ type: 'run.state', state: 'cancelled' }, taskId);
    void this.dropPlanTree(this.task(taskId));
  }

  async removeWorktree(id: string) {
    const w = this.state.worktrees.find((x) => x.id === id);
    if (!w) throw new UserError('找不到这个工作树');
    if (this.live.has(w.taskId)) throw new UserError('任务还在运行，不能清理');
    const t = this.task(w.taskId);
    if (t.kind === 'plan') {
      await this.dropPlanTree(t);
      if (t.state !== 'finished' && t.state !== 'cancelled') await this.cancel(t.id);
      return;
    }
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
      if (t.deps.length && !t.released) continue;
      // 同一个方案里的任务先一个一个做，并行在后面的步骤开放
      if (t.planId && [...this.live.keys()].some((id) => this.task(id).planId === t.planId))
        continue;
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
      said: '',
      abort: new AbortController(),
      done: Promise.resolve(),
    };
    this.live.set(taskId, run);
    if (this.task(taskId).kind === 'plan') this.expireAsks(taskId, '主管正在重新拆解');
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
    const planning = this.task(id).kind === 'plan';
    if (!planning && (this.task(id).stage !== 'building' || mode === 'fresh'))
      this.emit({ type: 'task.stage', stage: 'building', steps: [] }, id);
    if (newAttempt) this.emit({ type: 'run.started', attempt, mode }, id);
    const adapter = this.adapters[agent.engine];
    if (!adapter || engine.status !== 'ready')
      throw new UserError(`${engine.name} 不可用，任务没有启动。${engine.detail}`);

    this.emit({ type: 'activity', text: '准备工作树' }, id);
    const w = await this.ensureWorktree(id, mode, attempt);
    if (run.stop) return { status: 'interrupted', error: '' };
    if (!planning) {
      const problem = (await this.prepare(run)) ?? (run.stop ? null : await this.rehearse(run));
      if (run.stop) return { status: 'interrupted', error: '' };
      if (problem) return { status: 'failed', error: problem };
    }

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
        permission: planning ? 'read' : agent.permission,
        instructions: planning
          ? `${agent.instructions}\n你是主管，只读代码、拆任务，不修改任何文件。`
          : `${agent.instructions}\n只修改当前目录里的文件。不要提交、推送或切换分支，这些由平台完成。${this.worktree(id).setup ? '\n项目的初始化命令已经运行成功，一般不用再安装依赖。' : ''}`,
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
    const fenced = this.fenced(projectId);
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
    const from = Date.now();
    const result = await this.boxed(run, command, label, VERIFY_MS);
    if (run.stop) return null;
    const why = failure(result);
    const suspect = !!why && fenced && FENCED_OFF.test(result.output);
    const hint = suspect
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
      suspect,
    };
    const shown = tail(checked.output, why ? 20 : undefined);
    if (shown) this.emit({ type: 'log', level: 'info', text: shown }, id);
    return { run: checked, unrunnable: unrunnable(result) };
  }

  private fenced(projectId: string) {
    return this.state.projects.find((p) => p.id === projectId)!.fenced && hasSandbox();
  }

  /** 在验证用的工作树里运行命令，能用沙箱就断网、限制写入 */
  private async boxed(run: Live, command: string, label: string, timeoutMs: number) {
    const id = run.taskId;
    const { projectId } = this.task(id);
    const { ports } = this.state.projects.find((p) => p.id === projectId)!;
    const cwd = this.worktree(id).check!.path;
    const fenced = this.fenced(projectId);
    const blocked = fenced ? (await busyPorts()).filter((p) => !ports.includes(p)) : [];
    this.emit({ type: 'run.state', state: 'running' }, id);
    this.emit({ type: 'activity', text: label }, id);
    this.emit({ type: 'log', level: 'cmd', text: redact(command) }, id);
    const common = this.script(run, label);
    return runScript({
      ...common,
      command,
      cwd,
      // 多数测试工具看到 CI 就不会进入监听模式
      env: { ...common.env, CI: 'true' },
      timeoutMs,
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
  }

  // ---- 评审 ----

  /** 平台对开发者说的话。没有在运行时先存着，下一轮开头送到 */
  private tell(taskId: string, text: string) {
    this.emit({ type: 'chat', from: 'platform', text: redact(text), queued: true }, taskId);
  }

  /** 自动退回给开发者改。超过轮数就停下，由使用者决定 */
  private sendBack(run: Live, text: string) {
    const { rounds } = this.task(run.taskId);
    if (rounds >= ROUNDS) {
      const note = `已经自动退回 ${ROUNDS} 轮还没改好，停下来等你决定`;
      return this.emit({ type: 'log', level: 'warn', text: note }, run.taskId);
    }
    this.emit({ type: 'round', count: rounds + 1 }, run.taskId);
    this.tell(run.taskId, text);
  }

  private reviewDue(t: Task) {
    return !!t.reviewerId && !t.reviews.some((r) => r.commit === t.commit && !r.missing);
  }

  /** 验证和评审当前提交，返回没法进行的原因。需要修改时会留下给开发者的话 */
  private async inspect(run: Live): Promise<string | null> {
    const id = run.taskId;
    if (this.task(id).verify) {
      const problem = await this.examine(run);
      if (problem || run.stop) return problem;
      const t = this.task(id);
      const got = t.evidence.find((e) => e.kind === 'test' && e.commit === t.commit)?.run;
      if (got && !got.ok) {
        // 跑不起来、超时或被沙箱拦下，改代码解决不了
        if (got.code && !got.suspect && got.code !== 126 && got.code !== 127)
          this.sendBack(
            run,
            [
              '平台运行验证命令，没有通过。请找出原因并改好，不要改松测试，也不要改验证命令。',
              '如果原始代码上就没通过，而且和这个任务无关，就不要动，直接说明原因。',
              `命令：${got.command}`,
              `结果：${got.result}`,
              `原始代码上：${t.baseline?.result ?? '没有试跑'}`,
              `输出的最后部分：\n${got.output}`,
            ].join('\n'),
          );
        return null;
      }
    }
    if (!this.task(id).reviewerId) return null;
    const problem = await this.ensureCheck(run);
    if (problem || run.stop) return problem;

    // 先看上次的意见改好没有，没改好就不急着再评审
    await this.recheck(run);
    if (run.stop) return null;
    if (!this.task(id).findings.some((f) => unsettled(f) && f.status === 'open')) {
      if (this.reviewDue(this.task(id))) await this.review(run);
      if (run.stop) return null;
      await this.judgePending(run);
      if (run.stop) return null;
    }
    this.conclude(id);
    const open = this.task(id).findings.filter((f) => unsettled(f) && f.status === 'open');
    if (open.length) this.sendBack(run, feedback(open, false));
    return null;
  }

  /** 让评审者看当前提交。交不回合格的结果时记成缺失，不算通过 */
  private async review(run: Live) {
    const id = run.taskId;
    const t = this.task(id);
    const w = this.worktree(id);
    const tree = this.tree(t, w.check!.path);
    const agent = this.agent(t.reviewerId!);
    const engine = this.engine(agent.engine);
    const used = { tokens: 0 };
    let missing = '';
    let answer: ReviewAnswer | null = null;
    if (engine.status !== 'ready') {
      missing = `${engine.name} 现在不可用：${engine.detail || '请先到设置里检测'}`;
    } else {
      this.emit({ type: 'run.state', state: 'running' }, id);
      this.emit({ type: 'activity', text: `${agent.name}正在评审` }, id);
      this.emit(
        { type: 'log', level: 'info', text: `${agent.name}（${engine.name}）开始评审` },
        id,
      );
      await checkoutAt(tree, t.commit!);
      run.reviewing = true;
      try {
        answer = await this.askReviewer(run, agent, used);
      } catch (e) {
        missing = messageOf(e);
      } finally {
        run.reviewing = false;
        await run.engine?.close();
        run.engine = undefined;
      }
    }
    if (run.stop) return;
    if (missing) this.emit({ type: 'log', level: 'warn', text: `评审缺失：${missing}` }, id);
    const first = this.task(id).findings.length + 1;
    const findings = (answer?.findings ?? []).map((f, i): Finding => ({
      ...f,
      id: `F-${first + i}`,
      verdict: 'pending',
      note: '',
      output: '',
      status: 'open',
      reason: '',
    }));
    this.emit(
      {
        type: 'review',
        review: {
          id: `rv-${uid()}`,
          commit: t.commit!,
          reviewerId: agent.id,
          engine: agent.engine,
          sameEngine: agent.engine === this.agent(t.assigneeId).engine,
          checked: (answer?.checked ?? []).map(redact),
          missing: missing || null,
          tokens: used.tokens,
        },
        findings,
      },
      id,
    );
  }

  /** 运行评审者，格式不对就让它在同一个会话里重交。中途停下时返回 null */
  private async askReviewer(
    run: Live,
    agent: Agent,
    used: { tokens: number },
  ): Promise<ReviewAnswer | null> {
    const id = run.taskId;
    const t = this.task(id);
    const w = this.worktree(id);
    const engine = this.engine(agent.engine);
    const adapter = this.adapters[agent.engine]!;
    const last = t.reviews.filter((r) => !r.missing).at(-1);
    let text = reviewBrief(
      t,
      last?.commit ?? w.base.slice(0, 10),
      touchedChecks(t.changes),
      !!last,
    );
    let sessionId: string | null = null;
    for (let n = 0; ; n++) {
      let said = '';
      const before = used.tokens;
      run.engine = await adapter.run(
        {
          command: engine.command,
          cwd: w.check!.path,
          repo: this.tree(t, '').repo,
          text,
          sessionId,
          model: agent.model && agent.model !== '引擎默认' ? agent.model : null,
          // 要能新建复现文件。这个工作树里的东西之后都会丢掉
          permission: agent.permission === 'ask' ? 'ask' : 'write',
          instructions: `${agent.instructions}\n你是代码评审者，只找错误，不修改已有代码。不要提交、推送或切换分支。`,
          env: { ...NO_PUSH, PORT: String(w.port) },
          home: this.home,
          signal: run.abort.signal,
        },
        {
          ...this.hooks(run, engine.command, 0),
          session: (s) => (sessionId = s),
          started: () => {},
          acked: () => {},
          steps: () => {},
          usage: (n) => (used.tokens = adapter.usageScope === 'turn' ? before + n : n),
          say: (shown, raw) => {
            said += `\n${raw}`;
            if (!raw.includes('"findings"'))
              this.emit({ type: 'log', level: 'info', text: `${agent.name}：${shown}` }, id);
          },
        },
      );
      if (run.stop) await this.halt(run);
      const result = await run.engine.result;
      await run.engine.close();
      if (run.stop) return null;
      if (result.status !== 'completed') throw new Error(result.error || '引擎意外停止');
      try {
        return parseReview(said);
      } catch (e) {
        if (!(e instanceof AnswerError)) throw e;
        if (n >= CORRECTIONS) throw new Error(`交回的结果一直不合格：${e.message}`);
        const note = `${agent.name}交回的结果格式不对，让它重交：${e.message}`;
        this.emit({ type: 'log', level: 'warn', text: note }, id);
        text = correction(e.message);
      }
    }
  }

  /** 平台重跑新意见。只有证实了的才算数 */
  private async judgePending(run: Live) {
    const id = run.taskId;
    for (const f of this.task(id).findings.filter((x) => x.verdict === 'pending')) {
      const runs: Rerun[] = [];
      for (let n = 0; n < 2 && !runs[0]?.broken; n++) {
        runs.push(await this.reproduce(run, f, `重跑 ${f.id}`, false, n === 0));
        if (run.stop) return;
      }
      const { verdict, note } = judge(runs, f.proof);
      const { output } = runs.at(-1)!;
      this.emit({ type: 'finding', id: f.id, patch: { verdict, note, output } }, id);
      const level = verdict === 'confirmed' ? 'warn' : 'info';
      this.emit({ type: 'log', level, text: `${f.id} ${f.title}：${note}` }, id);
    }
  }

  /** 代码改过之后，用原来的复现命令看问题还在不在 */
  private async recheck(run: Live) {
    const id = run.taskId;
    const open = this.task(id).findings.filter((f) => unsettled(f) && f.status === 'open');
    for (const f of open) {
      const got = await this.reproduce(run, f, `复查 ${f.id}`, true, true);
      if (run.stop) return;
      const fixed = !got.broken && got.code === 0;
      const note = fixed
        ? '同一条复现命令通过了'
        : got.broken
          ? `没法复查：${got.broken}`
          : `问题还在（退出码 ${got.code}）`;
      const patch: Partial<Finding> = { note, output: got.output };
      if (fixed) patch.status = 'fixed';
      this.emit({ type: 'finding', id: f.id, patch }, id);
      const level = fixed ? 'ok' : 'warn';
      this.emit({ type: 'log', level, text: `${f.id} ${f.title}：${note}` }, id);
    }
  }

  /** 在干净的当前提交上放入复现文件，运行一次复现命令 */
  private async reproduce(
    run: Live,
    f: Finding,
    label: string,
    overwrite: boolean,
    asks: boolean,
  ): Promise<Rerun> {
    const id = run.taskId;
    const t = this.task(id);
    const tree = this.tree(t, this.worktree(id).check!.path);
    const fenced = this.fenced(t.projectId);
    const broken = (why: string): Rerun => ({ code: null, broken: why, output: '' });
    if (!fenced && asks) {
      const added = f.files.length ? `它会新建 ${f.files.map((x) => x.path).join('、')}。` : '';
      const ok = await this.ask(run, {
        byPlatform: true,
        title: '重跑评审者的复现命令',
        command: redact(f.command),
        reason: `${f.id} ${f.title}。没有沙箱，命令和复现文件都是评审者写的，权限和你自己在终端里运行一样。${added}`,
      });
      if (!ok) return broken('你没有同意运行');
    }
    await checkoutAt(tree, t.commit!);
    const refused = await placeFiles(tree.dir, f.files, overwrite);
    if (refused) return broken(refused);
    const got = await this.boxed(run, f.command, label, REPRO_MS);
    if (run.stop) return broken('已停止');
    await checkoutAt(tree, t.commit!);
    const output = redact(tail(got.output, 40));
    if (unrunnable(got)) return { code: got.code, broken: failure(got)!, output };
    if (got.code && fenced && FENCED_OFF.test(got.output))
      return { code: got.code, broken: '像是被断网沙箱拦下的', output };
    return { code: got.code, broken: '', output };
  }

  /** 把评审的现状记成证据。还有没了结的意见，或评审缺失，就不算通过 */
  private conclude(id: string) {
    const t = this.task(id);
    if (!t.reviewerId || !t.commit) return;
    const left = t.findings.filter(unsettled).length;
    const review = t.reviews.filter((r) => r.commit === t.commit).at(-1);
    const real = t.findings.filter((f) => f.verdict === 'confirmed').length;
    const summary = () => {
      if (left) return `还有 ${left} 条意见没解决`;
      if (!review) return '当前代码还没有评审';
      if (review.missing) return `评审缺失：${review.missing}`;
      return real ? `${real} 条证实的意见都处理了` : '没有证实的问题';
    };
    const evidence: Evidence = {
      id: `ev-${uid()}`,
      kind: 'review',
      title: `${this.agent(t.reviewerId).name}评审`,
      ok: !left && !!review && !review.missing,
      commit: t.commit,
      summary: summary(),
    };
    this.emit({ type: 'evidence', evidence }, id);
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
      say: (text, raw) => {
        run.said += `\n${raw}`;
        this.emit({ type: 'chat', from: 'agent', text }, id);
      },
      steps: (steps) => this.emit({ type: 'steps', steps }, id),
      usage: (tokens) => this.emit({ type: 'usage', tokens: usedBefore + tokens }, id),
      approve: (r) => this.ask(run, r),
    };
  }

  private request(
    taskId: string,
    a: Pick<Approval, 'kind' | 'title' | 'risk'> & Partial<Approval>,
  ) {
    const approval: Approval = {
      id: `a-${uid()}`,
      groupId: this.task(taskId).groupId,
      taskId,
      commit: null,
      command: null,
      detail: '',
      plan: null,
      requestedAt: Date.now(),
      status: 'pending',
      resolvedAt: null,
      reason: '',
      ...a,
    };
    this.emit({ type: 'approval.requested', approval }, taskId);
    this.emit({ type: 'run.state', state: 'waiting' }, taskId);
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
    this.request(id, {
      id: approvalId,
      kind: 'danger',
      title: r.title,
      risk: 'high',
      command: r.command,
      detail: r.reason,
      ...(r.byPlatform ? { byPlatform: true } : {}),
    });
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

  /** 主管交回方案。格式或内容不合格就让它重交，合格后等使用者确认 */
  private collectPlan(run: Live) {
    const t = this.task(run.taskId);
    let plan: Plan | null = null;
    let why = '';
    try {
      plan = parsePlan(run.said, t, builders(this.state.agents, t.groupId));
      why = this.planErrors(plan).join('\n');
    } catch (e) {
      if (!(e instanceof AnswerError)) throw e;
      why = e.message;
    }
    if (why && t.rounds < CORRECTIONS) {
      this.emit({ type: 'round', count: t.rounds + 1 }, t.id);
      const text = `交回的方案不合格，让主管重交：${why}`;
      this.emit({ type: 'log', level: 'warn', text }, t.id);
      this.tell(t.id, planCorrection(why));
    }
    if (this.again(run)) return;
    if (!plan) return this.fail(run, `主管没有交回能用的方案：${why}`);

    plan.review =
      this.state.groups.find((g) => g.id === t.groupId)!.crossReview &&
      this.state.agents.some((a) => a.role === 'reviewer');
    if (t.rounds) this.emit({ type: 'round', count: 0 }, t.id);
    this.release(run);
    this.request(t.id, { kind: 'plan', title: t.title, risk: 'low', plan });
    this.emit({ type: 'activity', text: '方案拆好了，等你确认' }, t.id);
  }

  /** 一轮正常结束：由平台提交改动、计算差异，再运行验证命令 */
  private async collect(run: Live) {
    const id = run.taskId;
    if (this.task(id).kind === 'plan') return this.collectPlan(run);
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
    this.hearDisputes(run);
    // 这一轮快结束时说的话，引擎可能没接住，接着再跑一轮
    if (this.again(run)) return;

    const t = this.task(id);
    const fresh = !t.evidence.some((e) => e.kind === 'test' && e.commit === t.commit);
    const due =
      t.stage === 'verifying' ||
      (!!t.verify && fresh) ||
      this.reviewDue(t) ||
      t.findings.some((f) => unsettled(f) && f.status === 'open');
    if (t.commit && (t.verify || t.reviewerId) && due) {
      if (t.stage !== 'verifying')
        this.emit({ type: 'task.stage', stage: 'verifying', steps: t.steps }, id);
      const problem = await this.inspect(run);
      if (this.stopped(run)) return;
      if (problem) return this.fail(run, problem);
      // 平台要退回修改，或者使用者在这期间说了话
      if (this.again(run)) return;
    }
    this.release(run);
    this.emit({ type: 'run.state', state: 'waiting' }, id);
    this.emit({ type: 'task.stage', stage: 'review', steps: this.task(id).steps }, id);
  }

  /** 开发者不认同的意见，交给使用者裁决，不再来回改 */
  private hearDisputes(run: Live) {
    const open = this.task(run.taskId).findings.filter((f) => unsettled(f) && f.status === 'open');
    for (const { id, reason } of parseDisputes(run.said)) {
      if (!open.some((f) => f.id === id)) continue;
      const patch = { status: 'disputed' as const, reason: redact(reason) };
      this.emit({ type: 'finding', id, patch }, run.taskId);
      const text = `开发者不认同 ${id}，等你裁决`;
      this.emit({ type: 'log', level: 'warn', text }, run.taskId);
    }
  }

  private again(run: Live): boolean {
    run.again = this.owed(run.taskId).length > 0;
    return run.again;
  }

  private async ensureWorktree(id: string, mode: RetryMode, attempt: number) {
    const t = this.task(id);
    let old = this.state.worktrees.find((w) => w.taskId === id);
    if (old && t.kind === 'plan' && (mode === 'fresh' || !existsSync(old.path))) {
      await this.dropPlanTree(t);
      old = undefined;
    }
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
    const where = { repo: project.path, dir: path };
    // 拆解只读代码，不需要分支
    const base =
      t.kind === 'plan' ? await addCheckTree(where, 'HEAD') : await addWorktree(where, branch);
    if (dirty)
      this.emit(
        { type: 'log', level: 'warn', text: `主仓库有 ${dirty} 处未提交的改动，不会带进这个任务` },
        id,
      );
    const worktree = {
      id: `wt-${id}`,
      taskId: id,
      projectId: project.id,
      branch: t.kind === 'plan' ? '（只读）' : branch,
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
  private owed(taskId: string): { from: string; text: string }[] {
    const events = this.state.events.filter((e) => e.taskId === taskId);
    const from = events.findLast((e) => e.type === 'turn.input')?.seq ?? 0;
    return events.flatMap((e) =>
      e.type === 'chat' && e.from !== 'agent' && e.queued && e.seq > from
        ? [{ from: e.from, text: e.text }]
        : [],
    );
  }

  /** 组织发给引擎的输入：首次给完整任务，之后给还没送达的内容 */
  private compose(t: Task): string {
    const events = this.state.events.filter((e) => e.taskId === t.id);
    const lastInput = events.findLast((e) => e.type === 'turn.input');
    const acked =
      !lastInput || events.some((e) => e.type === 'turn.acked' && e.seq > lastInput.seq);
    const planning = t.kind === 'plan';
    const fresh = !this.resumable(t);
    const news = this.owed(t.id).map(({ from, text }) =>
      planning && !fresh && from === 'you' ? planRevision(text) : text,
    );
    const first = planning
      ? [planBrief(t, builders(this.state.agents, t.groupId), this.state.engines)]
      : [
          `任务：${t.title}`,
          t.description,
          t.acceptance.length ? `验收标准：\n${t.acceptance.map((a) => `- ${a}`).join('\n')}` : '',
          t.scope.length ? `改动范围：${t.scope.join('、')}` : '',
          '完成后用几句中文说明改了什么、怎么验证的。',
        ];
    const opening = fresh
      ? first
      : !acked && lastInput.type === 'turn.input'
        ? [lastInput.text]
        : news.length
          ? []
          : [
              planning
                ? '继续拆解，最后按之前要求的格式交回完整的方案。'
                : '继续完成这个任务。上一轮没有做完，先检查当前目录的现状，再接着做。',
            ];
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
