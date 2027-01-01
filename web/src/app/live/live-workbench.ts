import { DestroyRef, Injectable, Injector, inject, signal } from '@angular/core';
import {
  Agent,
  DraftSection,
  DRAFT_SECTIONS,
  EngineId,
  EnginePatch,
  GroupDraft,
  Plan,
  Project,
  RetryMode,
  WorkEvent,
  WorkState,
} from '../core/model';
import { makeAgent } from '../core/agents';
import { applyEvent } from '../core/reducer';
import { Link, Workbench } from '../core/workbench';
import { zh } from '../core/zh';
import { Ui } from '../ui/ui';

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

/** 服务每 5 秒发一次心跳，超过这个时间没有任何消息就当作断线 */
const SILENCE_MS = 12_000;

const EMPTY: WorkState = {
  seq: 0,
  limit: 3,
  projects: [],
  engines: [],
  groups: [],
  agents: [],
  tasks: [],
  approvals: [],
  worktrees: [],
  capabilities: [],
  history: [],
  events: [],
};

/** 连接本机服务。状态只来自服务端事件，连不上时如实显示，不使用演示数据。 */
@Injectable()
export class LiveWorkbench extends Workbench {
  readonly mode = 'live' as const;
  readonly state = signal(EMPTY);
  readonly now = signal(Date.now());
  readonly link = signal<Link>('connecting');
  override readonly loaded = signal(false);

  private readonly injector = inject(Injector);
  private source: EventSource | null = null;
  private heard = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    super();
    const clock = setInterval(() => {
      this.now.set(Date.now());
      // 服务被强制结束时，连接不一定会报错
      if (this.link() === 'ready' && Date.now() - this.heard > SILENCE_MS) this.lost();
    }, 1000);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(clock);
      clearTimeout(this.retryTimer);
      this.source?.close();
    });
    void this.load();
  }

  // ---- 连接 ----

  private async load() {
    this.source?.close();
    try {
      const res = await fetch('/api/state');
      if (res.status === 401 || res.status === 403) return this.link.set('denied');
      if (!res.ok) throw new Error();
      this.state.set(await res.json());
      this.loaded.set(true);
      this.listen();
    } catch {
      this.lost();
    }
  }

  private lost() {
    this.source?.close();
    this.link.set('offline');
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.load(), 2000);
  }

  private listen() {
    const source = new EventSource(`/api/events?after=${this.state().seq}`);
    this.source = source;
    const alive = () => {
      this.heard = Date.now();
      this.link.set('ready');
    };
    source.onopen = alive;
    source.addEventListener('beat', alive);
    source.onmessage = (m) => {
      this.heard = Date.now();
      const e: WorkEvent = JSON.parse(m.data);
      const seq = this.state().seq;
      if (e.seq <= seq) return;
      // 中间缺了事件就整份重取，不在错误的基础上继续算
      if (e.seq > seq + 1) return void this.load();
      this.state.update((s) => applyEvent(s, e));
    };
    source.onerror = () => {
      this.link.set('offline');
      if (source.readyState === EventSource.CLOSED) this.lost();
    };
  }

  /** 执行命令。失败时提示原因并返回 null。 */
  private async run<T = true>(name: string, body: object): Promise<T | null> {
    try {
      const res = await fetch(`/api/commands/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      return (data.result ?? true) as T;
    } catch (e) {
      const known = e instanceof Error && !(e instanceof TypeError) && !(e instanceof SyntaxError);
      this.injector.get(Ui).toast(known ? e.message : zh.live.commandLost);
      return null;
    }
  }

  // ---- 只有真实工作区才有的操作 ----

  async createTask(task: NewTask): Promise<string | null> {
    return (await this.run<{ id: string }>('createTask', { task }))?.id ?? null;
  }
  async createPlan(plan: NewPlan): Promise<string | null> {
    return (await this.run<{ id: string }>('createPlan', { plan }))?.id ?? null;
  }
  /** 高风险的任务，看过之后放行并入 */
  allow(taskId: string) {
    void this.run('allow', { taskId });
  }
  /** 整体验证没通过时，在方案里加一个任务接着修 */
  repair(planId: string) {
    return this.run('repair', { taskId: planId });
  }
  /** 前面的任务取消了，仍然让它开工 */
  unblock(taskId: string) {
    void this.run('unblock', { taskId });
  }
  /** 只给了回答的任务，看过后结束 */
  acknowledge(taskId: string) {
    void this.run('acknowledge', { taskId });
  }
  looked(taskId: string) {
    void this.run('looked', { taskId });
  }
  addProject(path: string) {
    return this.run<{ id: string; dirty: number }>('addProject', { path, note: '' });
  }
  setProject(id: string, patch: Partial<Pick<Project, 'setup' | 'fenced' | 'ports'>>) {
    return this.run('setProject', { id, patch });
  }
  setVerify(taskId: string, command: string) {
    return this.run('setVerify', { taskId, command });
  }
  setReviewer(taskId: string, reviewerId: string) {
    void this.run('setReviewer', { taskId, reviewerId });
  }
  dismiss(taskId: string, findingId: string, reason: string) {
    void this.run('dismiss', { taskId, findingId, reason });
  }
  /** 没解决的意见都让开发者改 */
  pursue(taskId: string) {
    void this.run('pursue', { taskId });
  }
  /** 可以选的评审者，第一项是不评审。换一种引擎的排在前面 */
  reviewers(assigneeId: string) {
    const mine = this.agent(assigneeId)?.engine;
    const list = this.state()
      .agents.filter((a) => a.role === 'reviewer')
      .map((a) => ({ a, same: a.engine === mine }))
      .sort((x, y) => Number(x.same) - Number(y.same))
      .map(({ a, same }) => ({
        value: a.id,
        label: zh.review.option(a.name, this.engine(a.engine).name, same),
      }));
    return [{ value: '', label: zh.review.none }, ...list];
  }
  /** 不动代码，把验证命令再跑一遍；还缺评审时接着评审 */
  verify(taskId: string) {
    void this.run('verify', { taskId });
  }
  checkEngine(id: EngineId) {
    return this.run('checkEngine', { id });
  }

  // ---- 通用操作 ----

  async approve(ids: string[]) {
    for (const id of ids) await this.run('approve', { id });
  }
  reject(id: string, reason: string) {
    void this.run('reject', { id, reason });
  }
  pause(taskId: string) {
    void this.run('pause', { taskId });
  }
  resume(taskId: string) {
    void this.run('resume', { taskId });
  }
  cancel(taskId: string) {
    void this.run('cancel', { taskId });
  }
  retry(taskId: string, mode: RetryMode) {
    void this.run('retry', { taskId, mode });
  }
  send(target: { taskId?: string; agentId: string }, text: string) {
    if (target.taskId) void this.run('send', { taskId: target.taskId, text });
  }
  async saveGroup(draft: GroupDraft) {
    return (await this.run<{ id: string }>('saveGroup', { draft }))?.id ?? null;
  }
  async saveAgent(agent: Agent) {
    return (await this.run<{ id: string }>('saveAgent', { agent }))?.id ?? null;
  }
  removeWorktree(id: string) {
    return this.run('removeWorktree', { id }).then((ok) => ok !== null);
  }
  setEngine(id: EngineId, patch: EnginePatch) {
    void this.run('setEngine', { id, patch });
  }
  setLimit(limit: number) {
    void this.run('setLimit', { limit });
  }

  /** 自动生成配置在第三阶段开放，这里给一份可以直接改的常用配置 */
  async draftGroup(_: string, onSection: (section: DraftSection, draft: GroupDraft) => void) {
    const { name, role, engine, shape, color } = makeAgent({
      id: '',
      name: '开发 1',
      role: 'builder',
    });
    const draft: GroupDraft = {
      id: null,
      name: '',
      goal: '',
      projectId: this.state().projects[0]?.id ?? '',
      leadId: null,
      members: [{ id: null, name, role, engine, shape, color }],
      crossReview: false,
      checks: [],
      limits: ['推送和合并只由平台执行'],
      knowledge: ['仓库 AGENTS.md'],
    };
    DRAFT_SECTIONS.forEach((s) => onSection(s, draft));
  }

  // ---- 第三、四阶段才有的能力，界面上没有入口 ----

  draftPlan(): Promise<Plan> {
    throw new Error(zh.live.notYet);
  }
  async submitPlan(plan: Plan, approvalId?: string) {
    return !!(await this.run('confirmPlan', { approvalId, plan }));
  }
  holdPlan() {
    throw new Error(zh.live.notYet);
  }
  collectEvidence() {
    throw new Error(zh.live.notYet);
  }
  reset() {
    throw new Error(zh.live.notYet);
  }
}
