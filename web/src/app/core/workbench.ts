import { Signal, computed } from '@angular/core';
import {
  Agent,
  Approval,
  DraftSection,
  Engine,
  EngineId,
  EvidenceKind,
  Group,
  GroupDraft,
  Plan,
  RetryMode,
  Task,
  WorkEvent,
  WorkState,
} from './model';

/**
 * 界面唯一依赖的数据入口。
 * 第一阶段由 DemoWorkbench 实现；第二阶段由连接本机服务的实现替换，页面不改。
 */
export abstract class Workbench {
  abstract readonly mode: 'demo' | 'live';
  abstract readonly state: Signal<WorkState>;
  abstract readonly now: Signal<number>;

  abstract approve(ids: string[]): void;
  abstract reject(id: string, reason: string): void;
  abstract pause(taskId: string): void;
  abstract resume(taskId: string): void;
  abstract cancel(taskId: string): void;
  abstract retry(taskId: string, mode: RetryMode): void;
  abstract collectEvidence(taskId: string): void;
  abstract send(target: { taskId?: string; agentId: string }, text: string): void;
  /** 每生成一项就回调一次，draft 里只有已回调的部分可以展示 */
  abstract draftGroup(
    prompt: string,
    onSection: (section: DraftSection, draft: GroupDraft) => void,
  ): Promise<void>;
  abstract saveGroup(draft: GroupDraft): string;
  abstract draftPlan(goal: string, groupId: string, projectId: string): Promise<Plan>;
  abstract submitPlan(plan: Plan, approvalId?: string): void;
  abstract holdPlan(plan: Plan): void;
  abstract saveAgent(agent: Agent): void;
  abstract removeWorktree(id: string): void;
  abstract setEngine(id: EngineId, patch: Partial<Pick<Engine, 'status' | 'command'>>): void;
  abstract setLimit(limit: number): void;
  abstract reset(): void;

  readonly pending = computed(() => this.state().approvals.filter((a) => a.status === 'pending'));
  readonly running = computed(() =>
    this.state().tasks.filter((t) => t.state === 'running' || t.state === 'collecting'),
  );
  readonly troubled = computed(() =>
    this.state().tasks.filter((t) => t.state === 'failed' || t.state === 'interrupted'),
  );
  readonly deliveredToday = computed(() => {
    const start = new Date(this.now()).setHours(0, 0, 0, 0);
    return this.state().tasks.filter((t) => t.deliveredAt !== null && t.deliveredAt >= start)
      .length;
  });

  private readonly agentMap = computed(() => new Map(this.state().agents.map((a) => [a.id, a])));
  private readonly taskMap = computed(() => new Map(this.state().tasks.map((t) => [t.id, t])));
  private readonly groupMap = computed(() => new Map(this.state().groups.map((g) => [g.id, g])));
  private readonly busy = computed(() => new Map(this.running().map((t) => [t.assigneeId, t])));

  agent(id: string): Agent | undefined {
    return this.agentMap().get(id);
  }
  task(id: string | null): Task | undefined {
    return id ? this.taskMap().get(id) : undefined;
  }
  group(id: string | null): Group | undefined {
    return id ? this.groupMap().get(id) : undefined;
  }
  project(id: string) {
    return this.state().projects.find((p) => p.id === id);
  }
  engine(id: EngineId): Engine {
    return this.state().engines.find((e) => e.id === id)!;
  }
  members(groupId: string): Agent[] {
    return this.state().agents.filter((a) => a.groupId === groupId);
  }
  tasksOf(groupId: string): Task[] {
    return this.state().tasks.filter((t) => t.groupId === groupId);
  }
  pendingOf(groupId: string): Approval[] {
    return this.pending().filter((a) => a.groupId === groupId);
  }
  /** Agent 手上正在运行的任务，没有就是待命 */
  currentTask(agentId: string): Task | undefined {
    return this.busy().get(agentId);
  }
  workingIn(groupId: string): number {
    return this.running().filter((t) => t.groupId === groupId).length;
  }
  eventsOf(taskId: string): WorkEvent[] {
    return this.state().events.filter((e) => e.taskId === taskId);
  }
  elapsed(task: Task): number {
    return task.workedMs + (task.startedAt ? Math.max(0, this.now() - task.startedAt) : 0);
  }
  missingEvidence(task: Task): EvidenceKind[] {
    return task.requires.filter(
      (k) => !task.evidence.some((e) => e.kind === k && e.ok && e.commit === task.commit),
    );
  }
  /** 不能批准的原因；能批准返回 null */
  blocker(a: Approval): 'evidence' | 'stale' | null {
    if (a.kind !== 'delivery') return null;
    const t = this.task(a.taskId);
    if (!t || a.commit !== t.commit) return 'stale';
    return this.missingEvidence(t).length ? 'evidence' : null;
  }
  /** 不能批量批准的原因；能批量返回 null */
  batchBlocker(a: Approval): 'evidence' | 'stale' | 'plan' | 'danger' | 'risk' | null {
    if (a.kind === 'plan') return 'plan';
    if (a.kind === 'danger') return 'danger';
    return this.blocker(a) ?? (a.risk === 'high' ? 'risk' : null);
  }
}
