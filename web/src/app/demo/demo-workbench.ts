import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import {
  Agent,
  Approval,
  DRAFT_SECTIONS,
  DraftSection,
  EngineId,
  EnginePatch,
  EngineStatus,
  EventBody,
  EvidenceKind,
  GroupDraft,
  Plan,
  RetryMode,
  Task,
  WorkEvent,
} from '../core/model';
import { COLORS, makeAgent } from '../core/agents';
import { groupFromDraft } from '../../../../shared/groups';
import { applyEvent } from '../core/reducer';
import { Workbench } from '../core/workbench';
import { demoChanges } from './patches';
import { buildScript, demoEvidence, toSteps, verifyScript } from './scripts';
import { createSeed } from './seed';

const uid = () => crypto.randomUUID().slice(0, 7);
const ENGINE_ERROR: Partial<Record<EngineStatus, string>> = {
  missing: '没有安装，任务没有启动。请先安装，再重试。',
  'signed-out': '未登录，任务没有启动。请先在终端登录，再重试。',
  'untested-version': '的版本还没有验证过，任务没有启动。请在设置里确认后再重试。',
};

/** 演示引擎：按预设脚本产生事件，不调用任何真实引擎，不读写本机文件。 */
@Injectable()
export class DemoWorkbench extends Workbench {
  readonly mode = 'demo' as const;
  readonly state = signal(createSeed(Date.now()));
  readonly now = signal(Date.now());
  readonly link = signal('ready' as const);

  /** 当前步骤已经走了多久、写了几条日志 */
  private cursor = new Map<string, { ms: number; logged: number }>();
  private timers = new Set<ReturnType<typeof setTimeout>>();

  constructor() {
    super();
    const loop = setInterval(() => this.tick(1000), 1000);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(loop);
      this.clearTimers();
    });
  }

  reset() {
    this.clearTimers();
    this.cursor.clear();
    this.state.set(createSeed(Date.now()));
  }

  // ---- 推进脚本 ----

  tick(ms: number) {
    this.now.set(Date.now());
    for (const t of this.state().tasks) if (t.state === 'running') this.advance(t, ms);
    this.schedule();
  }

  private schedule() {
    const done = new Set(
      this.state()
        .tasks.filter((t) => t.stage === 'done')
        .map((t) => t.id),
    );
    for (const t of this.state().tasks) {
      if (this.running().length >= this.state().limit) return;
      const free = !this.currentTask(t.assigneeId);
      if (t.stage === 'planned' && t.state === 'queued' && free && t.deps.every((d) => done.has(d)))
        this.start(t, 'fresh');
    }
  }

  private start(t: Task, mode: RetryMode) {
    this.cursor.delete(t.id);
    if (t.stage === 'planned' || mode === 'fresh')
      this.emit({ type: 'task.stage', stage: 'building', steps: toSteps(buildScript(t)) }, t);
    this.emit({ type: 'run.started', attempt: t.attempt + 1, mode }, t);
    const agent = this.agent(t.assigneeId);
    const engine = agent && this.engine(agent.engine);
    if (!engine || engine.status !== 'ready') {
      const why = engine
        ? `${engine.name} ${ENGINE_ERROR[engine.status]}`
        : '负责的 Agent 已不存在。';
      this.emit({ type: 'run.state', state: 'failed', error: why }, t);
      return;
    }
    if (!this.state().worktrees.some((w) => w.taskId === t.id)) {
      this.emit(
        {
          type: 'worktree.created',
          worktree: {
            id: `wt-${t.id}`,
            taskId: t.id,
            projectId: t.projectId,
            branch: `qunjiang/${t.id.toLowerCase()}`,
            base: uid(),
            origin: '',
            port: Math.max(4309, ...this.state().worktrees.map((w) => w.port)) + 1,
            merged: false,
            path: '',
            setup: '',
            check: null,
          },
        },
        t,
      );
    }
    this.emit({ type: 'run.state', state: 'running' }, t);
    this.announce(t.id);
  }

  private script(t: Task) {
    return t.stage === 'verifying' ? verifyScript(t) : buildScript(t);
  }

  private announce(taskId: string) {
    const t = this.task(taskId)!;
    const next = this.script(t)[t.steps.findIndex((s) => !s.done)];
    if (next) this.emit({ type: 'activity', text: next.activity }, t);
  }

  private advance(t: Task, ms: number) {
    const index = t.steps.findIndex((s) => !s.done);
    const step = this.script(t)[index];
    if (!step) return this.finishStage(t);
    const c = this.cursor.get(t.id) ?? { ms: 0, logged: 0 };
    c.ms += ms;
    this.cursor.set(t.id, c);
    while (
      c.logged < step.logs.length &&
      c.ms >= ((c.logged + 1) * step.ms) / (step.logs.length + 1)
    ) {
      const [level, text] = step.logs[c.logged++];
      this.emit({ type: 'log', level, text }, t);
    }
    if (c.ms < step.ms) return;
    this.cursor.delete(t.id);
    this.emit({ type: 'step.done', index }, t);
    if (index === t.steps.length - 1) return this.finishStage(this.task(t.id)!);
    if (t.stage === 'verifying') {
      if (index === 0) this.addEvidence(t.id, 'test');
      if (index === 2) {
        this.addEvidence(t.id, 'shot');
        this.addEvidence(t.id, 'video');
        const reviewer = this.pick(t.groupId, 'reviewer');
        if (reviewer) this.emit({ type: 'task.assigned', assigneeId: reviewer }, t);
      }
    }
    this.announce(t.id);
  }

  private finishStage(t: Task) {
    if (t.stage === 'building') {
      this.emit({ type: 'changes', commit: uid(), files: demoChanges(t.id, t.title) }, t);
      const tester = this.pick(t.groupId, 'tester');
      this.emit(
        { type: 'task.stage', stage: 'verifying', steps: toSteps(verifyScript(this.task(t.id)!)) },
        t,
      );
      if (tester) this.emit({ type: 'task.assigned', assigneeId: tester }, t);
      this.announce(t.id);
      return;
    }
    this.addEvidence(t.id, 'review');
    this.emit({ type: 'run.state', state: 'waiting' }, t);
    this.emit({ type: 'task.stage', stage: 'review', steps: this.task(t.id)!.steps }, t);
    this.requestApproval({
      kind: 'delivery',
      title: t.title,
      groupId: t.groupId,
      taskId: t.id,
      risk: t.risk,
      commit: this.task(t.id)!.commit,
    });
    if (t.id === 'N-126')
      this.emit({ type: 'memory.added', groupId: t.groupId, text: '角标数字只从未读列表计算' }, t);
  }

  private addEvidence(taskId: string, kind: EvidenceKind) {
    const t = this.task(taskId)!;
    if (t.requires.includes(kind))
      this.emit({ type: 'evidence', evidence: demoEvidence(kind, t) }, t);
  }

  /** 优先挑本组空闲的人，没有就从其他小组借 */
  private pick(groupId: string, role: 'tester' | 'reviewer') {
    const all = this.state().agents.filter(
      (a) => a.role === role && this.engine(a.engine).status === 'ready',
    );
    const own = all.filter((a) => a.groupId === groupId);
    const free = (a: Agent) => !this.currentTask(a.id);
    return (own.find(free) ?? all.find(free) ?? own[0] ?? all[0])?.id;
  }

  // ---- 审批 ----

  private requestApproval(p: Partial<Approval> & Pick<Approval, 'kind' | 'title' | 'groupId'>) {
    this.emit(
      {
        type: 'approval.requested',
        approval: {
          id: uid(),
          taskId: null,
          risk: 'low',
          commit: null,
          command: null,
          detail: '',
          plan: null,
          requestedAt: Date.now(),
          status: 'pending',
          resolvedAt: null,
          reason: '',
          ...p,
        },
      },
      p.taskId ? this.task(p.taskId) : undefined,
    );
  }

  approve(ids: string[]) {
    for (const id of ids) {
      const a = this.pending().find((x) => x.id === id);
      if (!a || this.blocker(a)) continue;
      if (a.kind === 'plan') {
        this.submitPlan(a.plan!, a.id);
        continue;
      }
      const t = this.task(a.taskId)!;
      this.emit({ type: 'approval.resolved', approvalId: id, status: 'approved', reason: '' }, t);
      if (a.kind === 'danger') {
        this.emit({ type: 'log', level: 'cmd', text: a.command ?? '' }, t);
        this.emit({ type: 'run.state', state: 'running' }, t);
        this.announce(t.id);
      } else {
        this.emit({ type: 'log', level: 'ok', text: `平台已合并到 main，提交 ${t.commit}` }, t);
        this.emit({ type: 'run.state', state: 'finished' }, t);
        this.emit({ type: 'task.stage', stage: 'done', steps: t.steps }, t);
      }
    }
  }

  reject(id: string, reason: string) {
    const a = this.pending().find((x) => x.id === id);
    if (!a) return;
    const t = this.task(a.taskId);
    this.emit({ type: 'approval.resolved', approvalId: id, status: 'rejected', reason }, t);
    if (!t) return;
    this.emit({ type: 'chat', from: 'you', text: reason }, t);
    if (a.kind === 'danger') {
      this.emit(
        {
          type: 'log',
          level: 'warn',
          text: '操作被驳回，命令没有执行。改用不需要这条命令的做法。',
        },
        t,
      );
      this.emit({ type: 'run.state', state: 'running' }, t);
      this.announce(t.id);
      return;
    }
    this.restart(t.id, '按你的意见修改');
  }

  /** 退回开发：保留工作树里的改动，从「编写实现」继续 */
  private restart(taskId: string, note: string) {
    const t = this.task(taskId)!;
    const builder = this.agent(t.assigneeId)?.role === 'builder' ? t.assigneeId : this.builderOf(t);
    this.emit({ type: 'run.started', attempt: t.attempt + 1, mode: 'continue' }, t);
    this.emit({ type: 'task.stage', stage: 'building', steps: toSteps(buildScript(t), 2) }, t);
    this.emit({ type: 'task.assigned', assigneeId: builder }, t);
    this.emit({ type: 'log', level: 'info', text: note }, t);
    this.emit({ type: 'run.state', state: 'running' }, t);
    this.announce(taskId);
  }

  private builderOf(t: Task) {
    return (
      this.members(t.groupId).find((a) => a.role === 'builder' && !this.currentTask(a.id))?.id ??
      t.assigneeId
    );
  }

  // ---- 执行控制 ----

  pause(taskId: string) {
    if (this.task(taskId)?.state !== 'running') return;
    this.transition(taskId, 'pausing', 'paused', '引擎已确认打断。会话和工作树保留。');
  }

  resume(taskId: string) {
    const s = this.task(taskId)?.state;
    if (s !== 'paused' && s !== 'interrupted') return;
    this.transition(taskId, 'resuming', 'running', '用原会话继续，先检查现场再动手。', () => {
      this.announce(taskId);
      this.answerQueued(taskId);
    });
  }

  cancel(taskId: string) {
    const t = this.task(taskId);
    if (!t || ['finished', 'cancelled', 'cancelling'].includes(t.state)) return;
    for (const a of this.pending().filter((x) => x.taskId === taskId)) {
      this.emit(
        { type: 'approval.resolved', approvalId: a.id, status: 'expired', reason: '任务已取消' },
        t,
      );
    }
    this.transition(
      taskId,
      'cancelling',
      'cancelled',
      '执行已停止。工作树保留，可以在「代码与工作树」里清理。',
    );
  }

  retry(taskId: string, mode: RetryMode) {
    const t = this.task(taskId);
    if (!t || !['failed', 'interrupted', 'cancelled', 'paused'].includes(t.state)) return;
    this.start(t, mode);
  }

  collectEvidence(taskId: string) {
    const t = this.task(taskId);
    if (!t || t.state !== 'waiting') return;
    const missing = this.missingEvidence(t);
    this.emit({ type: 'run.state', state: 'collecting' }, t);
    this.emit({ type: 'activity', text: '补采证据' }, t);
    this.later(2600, () => {
      if (this.task(taskId)?.state !== 'collecting') return;
      missing.forEach((k) => this.addEvidence(taskId, k));
      this.emit({ type: 'run.state', state: 'waiting' }, t);
    });
  }

  private transition(
    taskId: string,
    via: 'pausing' | 'resuming' | 'cancelling',
    to: 'paused' | 'running' | 'cancelled',
    text: string,
    then?: () => void,
  ) {
    const t = this.task(taskId)!;
    this.emit({ type: 'run.state', state: via }, t);
    this.later(900, () => {
      if (this.task(taskId)?.state !== via) return;
      this.emit({ type: 'run.state', state: to }, t);
      this.emit({ type: 'log', level: 'info', text }, t);
      then?.();
    });
  }

  // ---- 对话 ----

  send(target: { taskId?: string; agentId: string }, text: string) {
    const t = target.taskId ? this.task(target.taskId) : undefined;
    const queued = !!t && t.state !== 'running';
    this.emit({ type: 'chat', from: 'you', text, queued }, t, target.agentId);
    if (!queued) this.answer(t, target.agentId);
  }

  private answer(t: Task | undefined, agentId: string) {
    this.later(1200, () =>
      this.emit(
        {
          type: 'chat',
          from: 'agent',
          text: '收到。这是预设的演示回复，接入真实引擎后由 Agent 回答。',
        },
        t,
        agentId,
      ),
    );
  }

  private answerQueued(taskId: string) {
    const last = this.eventsOf(taskId)
      .filter((e) => e.type === 'chat')
      .at(-1);
    if (last?.type === 'chat' && last.from === 'you' && last.queued)
      this.answer(this.task(taskId), last.agentId ?? '');
  }

  // ---- 小组与拆解方案 ----

  async draftGroup(
    prompt: string,
    onSection: (section: DraftSection, draft: GroupDraft) => void,
  ): Promise<void> {
    const idle = this.state().agents.find((a) => a.role === 'lead' && !a.groupId);
    const m = (
      name: string,
      role: Agent['role'],
      engine: EngineId,
      color?: string,
    ): GroupDraft['members'][number] => {
      const a = makeAgent({ id: '', name, role, engine, ...(color ? { color } : {}) });
      return { id: null, name, role, engine, shape: a.shape, color: a.color };
    };
    const draft: GroupDraft = {
      id: null,
      name: /夜|晚|睡|早上/.test(prompt) ? '夜班小组' : `小组 ${this.state().groups.length + 1}`,
      goal: prompt,
      projectId: 'docs',
      leadId: idle?.id ?? null,
      members: [
        m('探路员', 'explorer', 'codex'),
        m('开发 1', 'builder', 'codex'),
        m('开发 2', 'builder', 'claude', COLORS[0]),
        m('测试员', 'tester', 'codex'),
        m('审查员', 'reviewer', 'claude'),
        m('录制员', 'recorder', 'codex'),
      ],
      crossReview: true,
      checks: ['平台运行测试通过', '附上截图和录屏'],
      limits: ['登录相关改动必须等你批准', '一个问题只交付一次'],
      knowledge: ['仓库 AGENTS.md'],
    };
    for (const s of DRAFT_SECTIONS) {
      await new Promise<void>((done) => setTimeout(done, 420));
      onSection(s, draft);
    }
  }

  async saveGroup(draft: GroupDraft) {
    const { group, agents } = groupFromDraft(this.state(), draft, uid);
    this.emit({ type: 'group.saved', group, agents });
    return group.id;
  }

  async draftPlan(goal: string, groupId: string, projectId: string): Promise<Plan> {
    await new Promise<void>((done) => setTimeout(done, 1600));
    const crew = this.members(groupId).filter((a) => a.role !== 'lead');
    const by = (role: Agent['role'], n = 0) => {
      const match = crew.filter((a) => a.role === role);
      return (match[n] ?? match[0] ?? crew[0] ?? this.state().agents[0]).id;
    };
    return {
      goal,
      groupId,
      projectId,
      summary: '',
      review: false,
      items: [
        {
          id: '1',
          title: '梳理现状和改动范围',
          assigneeId: by('explorer'),
          deps: [],
          description: '',
          acceptance: ['列出要改的文件和不改的理由'],
          scope: ['src'],
          verify: 'npm test',
          manual: '',
          risk: 'low',
        },
        {
          id: '2',
          title: goal.length > 18 ? `${goal.slice(0, 18)}…` : goal,
          assigneeId: by('builder'),
          deps: ['1'],
          description: '',
          acceptance: ['按目标描述生效，相邻功能不受影响'],
          scope: ['src'],
          verify: 'npm test',
          manual: '',
          risk: 'low',
        },
        {
          id: '3',
          title: '补充边界情况测试',
          assigneeId: by('builder', 1),
          deps: ['1'],
          description: '',
          acceptance: ['新测试在旧代码上失败，在新代码上通过'],
          scope: ['tests'],
          verify: 'npm test',
          manual: '',
          risk: 'low',
        },
      ],
    };
  }

  async submitPlan(plan: Plan, approvalId?: string) {
    if (approvalId)
      this.emit({ type: 'approval.resolved', approvalId, status: 'approved', reason: '' });
    let n = Math.max(169, ...this.state().tasks.map((t) => Number(t.id.slice(2))));
    const ids = new Map(plan.items.map((i) => [i.id, `N-${++n}`]));
    const needs = this.group(plan.groupId)?.checks.some((c) => c.includes('录屏'));
    for (const i of plan.items) {
      const task: Task = {
        id: ids.get(i.id)!,
        title: i.title,
        description: '',
        groupId: plan.groupId,
        projectId: plan.projectId,
        stage: 'planned',
        state: 'queued',
        assigneeId: i.assigneeId,
        risk: i.risk,
        attempt: 0,
        steps: [],
        activity: '',
        startedAt: null,
        workedMs: 0,
        acceptance: [...i.acceptance, '现有测试全部通过'],
        scope: i.scope,
        deps: i.deps.map((d) => ids.get(d)).filter((d) => d !== undefined),
        commit: null,
        changes: [],
        evidence: [],
        requires: needs ? ['test', 'shot', 'video', 'review'] : ['test', 'review'],
        error: null,
        deliveredAt: null,
        sessionId: null,
        tokens: 0,
        verify: '',
        baseline: null,
        reviewerId: null,
        reviews: [],
        findings: [],
        rounds: 0,
        kind: 'build',
        planId: null,
        manual: '',
        released: false,
        merged: null,
        allowed: null,
        conflict: [],
      };
      task.steps = toSteps(buildScript(task));
      this.emit({ type: 'task.created', task }, task);
    }
    return true;
  }

  holdPlan(plan: Plan) {
    this.requestApproval({ kind: 'plan', title: plan.goal, groupId: plan.groupId, plan });
  }

  // ---- 配置 ----

  async saveAgent(agent: Agent) {
    const id = agent.id || `ag-${uid()}`;
    this.emit({ type: 'agent.saved', agent: { ...agent, id } });
    return id;
  }
  async removeWorktree(id: string) {
    this.emit({ type: 'worktree.removed', id });
    return true;
  }
  setEngine(id: EngineId, patch: EnginePatch) {
    this.emit({ type: 'engine.changed', id, patch });
  }
  setLimit(limit: number) {
    this.emit({ type: 'limit.changed', limit });
  }

  // ---- 内部 ----

  private emit(body: EventBody, task?: Task, agentId?: string) {
    this.state.update((s) => {
      const e = {
        ...body,
        seq: s.seq + 1,
        at: Date.now(),
        taskId: task?.id ?? null,
        agentId: agentId ?? task?.assigneeId ?? null,
      } as WorkEvent;
      return applyEvent(s, e);
    });
  }

  private later(ms: number, fn: () => void) {
    const id = setTimeout(() => {
      this.timers.delete(id);
      fn();
    }, ms);
    this.timers.add(id);
  }

  private clearTimers() {
    this.timers.forEach(clearTimeout);
    this.timers.clear();
  }
}
