import type { EvidenceKind, Task, WorkEvent, WorkState } from './model.ts';

/** 填了验证命令就要有测试结果，指定了评审者就要有评审结论 */
export const required = (
  verify: string,
  reviewerId: string | null,
  manual = '',
): EvidenceKind[] => [
  ...(verify ? ['test' as const] : []),
  ...(manual ? ['human' as const] : []),
  ...(reviewerId ? ['review' as const] : []),
];

/** 把一条事件归约进状态。纯函数，不产生新的业务决定。 */
export function applyEvent(state: WorkState, e: WorkEvent): WorkState {
  const s: WorkState = { ...state, seq: e.seq, events: [...state.events, e] };
  const patch = (fn: (t: Task) => Partial<Task>): WorkState => ({
    ...s,
    tasks: s.tasks.map((t) => (t.id === e.taskId ? { ...t, ...fn(t) } : t)),
  });

  switch (e.type) {
    case 'task.created':
      // 旧记录没有验证和评审
      return {
        ...s,
        tasks: [
          ...s.tasks,
          {
            ...e.task,
            verify: e.task.verify ?? '',
            baseline: e.task.baseline ?? null,
            reviewerId: e.task.reviewerId ?? null,
            reviews: e.task.reviews ?? [],
            findings: e.task.findings ?? [],
            rounds: e.task.rounds ?? 0,
            kind: e.task.kind ?? 'build',
            planId: e.task.planId ?? null,
            manual: e.task.manual ?? '',
            released: e.task.released ?? false,
            merged: e.task.merged ?? null,
            allowed: e.task.allowed ?? null,
            conflict: e.task.conflict ?? [],
          },
        ],
      };
    case 'task.verify':
      return patch((t) => ({
        verify: e.command,
        baseline: null,
        evidence: t.evidence.filter((x) => x.kind !== 'test'),
        requires: required(e.command, t.reviewerId, t.manual),
      }));
    case 'task.reviewer':
      return patch((t) => ({
        reviewerId: e.reviewerId,
        evidence: t.evidence.filter((x) => x.kind !== 'review'),
        requires: required(t.verify, e.reviewerId, t.manual),
      }));
    case 'review':
      return patch((t) => ({
        reviews: [...t.reviews, e.review],
        findings: [...t.findings, ...e.findings],
      }));
    case 'finding':
      return patch((t) => ({
        findings: t.findings.map((x) => (x.id === e.id ? { ...x, ...e.patch } : x)),
      }));
    case 'round':
      return patch(() => ({ rounds: e.count }));
    case 'task.released':
      return patch(() => ({ released: true }));
    case 'task.merged':
      return patch(() => ({ merged: e.commit }));
    case 'task.allowed':
      return patch(() => ({ allowed: e.commit }));
    case 'conflict':
      return patch(() => ({ conflict: e.files }));
    case 'carried': {
      const move = (commit: string) => (commit === e.from ? e.to : commit);
      return patch((t) => ({
        allowed: t.allowed && move(t.allowed),
        reviews: t.reviews.map((x) => ({ ...x, commit: move(x.commit) })),
        evidence: t.evidence.map((x) =>
          x.kind === 'review' || x.kind === 'human' ? { ...x, commit: move(x.commit) } : x,
        ),
      }));
    }
    case 'delivered':
      return {
        ...s,
        tasks: s.tasks.map((t) =>
          t.planId === e.taskId && t.merged ? { ...t, deliveredAt: e.at } : t,
        ),
      };
    case 'task.closed':
      return patch(() => ({ stage: 'done', state: 'finished', deliveredAt: null }));
    case 'baseline':
      return patch(() => ({ baseline: e.run }));
    case 'task.stage':
      return patch((t) => ({
        stage: e.stage,
        steps: e.steps,
        // 方案里的任务并入后还不算交付，等整个方案批准
        deliveredAt: e.stage === 'done' && t.kind !== 'plan' && !t.merged ? e.at : null,
      }));
    case 'task.assigned':
      return patch(() => ({ assigneeId: e.assigneeId }));
    case 'run.started':
      return patch((t) => ({
        attempt: e.attempt,
        error: null,
        ...(e.mode === 'fresh'
          ? {
              workedMs: 0,
              sessionId: null,
              tokens: 0,
              commit: null,
              changes: [],
              evidence: [],
              reviews: [],
              findings: [],
              rounds: 0,
              allowed: null,
              conflict: [],
              steps: t.steps.map((x) => ({ ...x, done: false })),
            }
          : {}),
      }));
    case 'run.state':
      return patch((t) => {
        const ticking = e.state === 'running' || e.state === 'collecting';
        return {
          state: e.state,
          error: e.error ?? (e.state === 'failed' ? t.error : null),
          workedMs: t.startedAt ? t.workedMs + (e.at - t.startedAt) : t.workedMs,
          startedAt: ticking ? e.at : null,
        };
      });
    case 'step.done':
      return patch((t) => ({
        steps: t.steps.map((x, i) => (i === e.index ? { ...x, done: true } : x)),
      }));
    case 'activity':
      return patch(() => ({ activity: e.text }));
    case 'changes':
      // 代码变了，旧提交上的证据和待审批都不再有效
      return {
        ...patch((t) => ({
          commit: e.commit,
          changes: e.files,
          evidence: t.evidence.filter((x) => x.commit === e.commit),
        })),
        approvals: s.approvals.map((a) =>
          a.taskId === e.taskId &&
          a.kind === 'delivery' &&
          a.status === 'pending' &&
          a.commit !== e.commit
            ? { ...a, status: 'expired' as const, resolvedAt: e.at }
            : a,
        ),
      };
    case 'evidence':
      return patch((t) => ({
        evidence: [...t.evidence.filter((x) => x.kind !== e.evidence.kind), e.evidence],
      }));
    case 'approval.requested':
      return { ...s, approvals: [...s.approvals, e.approval] };
    case 'approval.resolved':
      return {
        ...s,
        approvals: s.approvals.map((a) =>
          a.id === e.approvalId
            ? { ...a, status: e.status, reason: e.reason, resolvedAt: e.at }
            : a,
        ),
      };
    case 'group.saved': {
      const ids = new Set(e.agents.map((a) => a.id));
      const known = s.groups.some((g) => g.id === e.group.id);
      return {
        ...s,
        groups: known
          ? s.groups.map((g) => (g.id === e.group.id ? e.group : g))
          : [...s.groups, e.group],
        agents: [
          ...s.agents
            .filter((a) => !ids.has(a.id))
            .map((a) => (a.groupId === e.group.id ? { ...a, groupId: null } : a)),
          ...e.agents,
        ],
      };
    }
    case 'agent.saved':
      return {
        ...s,
        agents: s.agents.some((a) => a.id === e.agent.id)
          ? s.agents.map((a) => (a.id === e.agent.id ? e.agent : a))
          : [...s.agents, e.agent],
      };
    case 'memory.added':
      return {
        ...s,
        groups: s.groups.map((g) =>
          g.id === e.groupId ? { ...g, memory: [{ text: e.text, fresh: true }, ...g.memory] } : g,
        ),
      };
    case 'worktree.created':
      // 旧记录没有 setup，那些工作树 Agent 多半已经动过，当作初始化过
      return {
        ...s,
        worktrees: [
          ...s.worktrees,
          {
            ...e.worktree,
            setup: e.worktree.setup === undefined ? '' : e.worktree.setup,
            check: e.worktree.check ?? null,
            origin: e.worktree.origin ?? e.worktree.base,
          },
        ],
      };
    case 'worktree.setup':
      return {
        ...s,
        worktrees: s.worktrees.map((w) => (w.id === e.id ? { ...w, setup: e.command } : w)),
      };
    case 'worktree.base':
      return {
        ...s,
        worktrees: s.worktrees.map((w) => (w.id === e.id ? { ...w, base: e.base } : w)),
      };
    case 'worktree.check':
      return {
        ...s,
        worktrees: s.worktrees.map((w) => (w.id === e.id ? { ...w, check: e.check } : w)),
      };
    case 'worktree.removed':
      return { ...s, worktrees: s.worktrees.filter((w) => w.id !== e.id) };
    case 'engine.changed':
      return {
        ...s,
        engines: s.engines.map((x) => (x.id === e.id ? { ...x, ...e.patch } : x)),
      };
    case 'limit.changed':
      return { ...s, limit: e.limit };
    case 'project.saved': {
      // 旧记录没有 setup
      const project = {
        ...e.project,
        setup: e.project.setup ?? '',
        fenced: e.project.fenced ?? true,
        ports: e.project.ports ?? [],
      };
      return {
        ...s,
        projects: s.projects.some((p) => p.id === project.id)
          ? s.projects.map((p) => (p.id === project.id ? project : p))
          : [...s.projects, project],
      };
    }
    case 'capabilities':
      return { ...s, capabilities: e.list };
    case 'steps':
      return patch(() => ({ steps: e.steps }));
    case 'session':
      return patch(() => ({ sessionId: e.sessionId }));
    case 'usage':
      return patch(() => ({ tokens: e.tokens }));
    case 'log':
    case 'crew.ready':
    case 'chat':
    case 'turn.input':
    case 'turn.acked':
      return s;
    default:
      // 服务升级后，没刷新的旧页面会收到它不认识的事件，跳过，不能把状态弄丢
      e satisfies never;
      return s;
  }
}
