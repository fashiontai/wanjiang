import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  Injector,
  input,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { clock, duration } from '../../core/format';
import { answered } from '../../../../../shared/answer';
import { barrier, strayed } from '../../../../../shared/plan';
import { STAGES, Stage, Task } from '../../core/model';
import { orphaned, standing } from '../../core/standing';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { LiveWorkbench } from '../../live/live-workbench';
import { Chat } from '../../ui/chat/chat';
import { Diff } from '../../ui/diff/diff';
import { EvidenceView } from '../../ui/evidence/evidence';
import { Face } from '../../ui/face/face';
import { Icon } from '../../ui/icon/icon';
import { Reviews } from '../../ui/reviews/reviews';
import { LogView } from '../../ui/log-view/log-view';
import { StateBadge } from '../../ui/state-badge/state-badge';
import { Verification } from '../../ui/verification/verification';
import { Ui } from '../../ui/ui';

const TABS = ['overview', 'log', 'chat', 'changes', 'evidence', 'approvals'] as const;
type Tab = (typeof TABS)[number];

@Component({
  selector: 'q-task',
  imports: [
    RouterLink,
    Chat,
    Diff,
    EvidenceView,
    Face,
    Icon,
    LogView,
    Reviews,
    StateBadge,
    Verification,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block h-full' },
  templateUrl: './task.html',
})
export class TaskPage {
  readonly id = input.required<string>();
  readonly tab = input<string>();
  protected readonly z = zh;
  protected readonly t = zh.task;
  protected readonly wb = inject(Workbench);
  protected readonly ui = inject(Ui);
  private readonly injector = inject(Injector);
  private readonly router = inject(Router);
  protected readonly duration = duration;
  protected readonly clock = clock;
  protected readonly answered = computed(() => answered(this.task()!));
  /** 只给了回答的任务不经过验证和审批 */
  protected readonly stages = computed((): readonly Stage[] =>
    this.answered() ? ['planned', 'building', 'done'] : STAGES,
  );
  protected nameOf(s: Stage) {
    const k = this.task()!;
    if (s !== 'done') return zh.stage[s];
    if (this.answered()) return zh.answer.name;
    return k.merged && !k.deliveredAt ? zh.standing.merged : zh.stage.done;
  }
  /** 没有改动时，把最后一轮的回答直接放到概要里。null 表示不用显示 */
  protected readonly reply = computed(() => {
    const k = this.task()!;
    if (!this.live || this.planning() || k.commit) return null;
    if (!this.answered() && !(k.stage === 'review' && k.state === 'waiting')) return null;
    // 只取最近一轮的，上一轮的回答不能当成这一轮的
    let said = '';
    for (const e of this.wb.eventsOf(k.id)) {
      if (e.type === 'turn.input') said = '';
      if (e.type === 'chat' && e.from === 'agent') said = e.text;
    }
    return said || zh.answer.none;
  });
  protected acknowledge() {
    this.injector.get(LiveWorkbench).acknowledge(this.id());
  }
  protected readonly live = this.wb.mode === 'live';
  protected readonly planning = computed(() => this.task()?.kind === 'plan');
  /** 方案已经确认，这里显示整体进度 */
  protected readonly whole = computed(() => this.planning() && this.task()!.stage !== 'planned');
  protected readonly tabs = computed(() =>
    TABS.filter((x) =>
      this.whole() ? x !== 'chat' : !this.planning() || (x !== 'changes' && x !== 'evidence'),
    ),
  );
  /** 由这次拆解建出来的任务 */
  protected readonly made = computed(() =>
    this.wb.state().tasks.filter((k) => k.planId === this.id()),
  );
  /** 还没建出任务时，说清拆解走到哪了 */
  protected readonly planState = computed(() => {
    const t = zh.newTask.planState;
    const a = this.approval();
    if (a?.plan) return t.ready(a.plan.items.length);
    if (a) return t.asking;
    switch (this.task()!.state) {
      case 'queued':
        return t.queued;
      case 'cancelling':
      case 'cancelled':
        return t.dropped;
      case 'paused':
      case 'failed':
      case 'interrupted':
        return t.stopped;
      default:
        return t.reading;
    }
  });
  protected standing(k: Task) {
    return standing(k, this.wb.state().tasks);
  }
  protected readonly progress = computed(() => {
    const mine = this.made().filter((k) => k.state !== 'cancelled');
    return zh.standing.progress(mine.filter((k) => k.merged).length, mine.length);
  });
  /** 所属方案的集成分支，直接下达的任务没有 */
  protected readonly into = computed(
    () => this.wb.state().worktrees.find((w) => w.taskId === (this.task()?.planId ?? '-')) ?? null,
  );
  /** 要使用者决定才能开工：等的任务取消了，或者是没有集成分支的老方案 */
  protected readonly held = computed(() => {
    const k = this.task()!;
    if (!this.live || k.state !== 'queued' || !k.deps.length || k.released || k.merged) return null;
    const t = zh.newTask;
    if (!this.into()) return { text: t.legacy(k.deps.join('、')), yes: t.legacyUnblock };
    const gone = orphaned(k, this.wb.state().tasks);
    return gone.length ? { text: t.orphaned(gone.join('、')), yes: t.unblock } : null;
  });
  protected readonly risky = computed(
    () =>
      !!this.into() &&
      this.task()!.stage === 'review' &&
      this.task()!.state === 'waiting' &&
      barrier(this.task()!) === 'risk',
  );
  protected readonly outside = computed(() => strayed(this.task()!.changes, this.task()!.scope));
  /** 看板上的状态说不清方案里的任务，换成更具体的说法 */
  protected readonly label = computed(() => {
    const k = this.task()!;
    if (this.answered()) return zh.answer.name;
    if (this.whole() && k.stage === 'building' && k.state === 'queued') return this.progress();
    if (this.into() && !['running', 'pausing', 'resuming', 'cancelling'].includes(k.state))
      return this.standing(k).text;
    return this.live && k.stage === 'review' && k.state === 'waiting' ? zh.live.toView : '';
  });
  protected allow() {
    this.injector.get(LiveWorkbench).allow(this.id());
  }
  protected readonly unseen = computed(() => {
    const k = this.task()!;
    return (
      !!k.manual &&
      !!k.commit &&
      k.stage === 'review' &&
      k.state === 'waiting' &&
      !k.evidence.some((e) => e.kind === 'human' && e.commit === k.commit)
    );
  });
  protected unblock() {
    this.injector.get(LiveWorkbench).unblock(this.id());
  }
  protected looked() {
    this.injector.get(LiveWorkbench).looked(this.id());
  }

  protected readonly task = computed(() => this.wb.task(this.id()));
  protected readonly current = computed(
    (): Tab => this.tabs().find((x) => x === this.tab()) ?? 'overview',
  );
  protected readonly agent = computed(() => this.wb.agent(this.task()?.assigneeId ?? ''));
  protected readonly engineName = computed(() =>
    this.agent() ? this.wb.engine(this.agent()!.engine).name : zh.common.none,
  );
  protected readonly tree = computed(() =>
    this.wb.state().worktrees.find((w) => w.taskId === this.id()),
  );
  protected readonly at = computed(() =>
    this.stages().indexOf(this.answered() ? 'done' : this.task()!.stage),
  );
  protected readonly now = computed(() => this.task()!.steps.findIndex((s) => !s.done));
  protected readonly approval = computed(() =>
    this.wb.pending().find((a) => a.taskId === this.id()),
  );
  protected readonly history = computed(() =>
    this.wb
      .state()
      .approvals.filter((a) => a.taskId === this.id())
      .reverse(),
  );
  protected readonly canCancel = computed(
    () =>
      !this.answered() &&
      !['finished', 'cancelled', 'cancelling', 'pausing', 'resuming'].includes(this.task()!.state),
  );

  /** 真实工作区里，走过验证阶段不等于验证通过，以当前提交的结果为准 */
  protected verdict(s: Stage) {
    if (!this.live || s !== 'verifying' || this.at() <= STAGES.indexOf('verifying')) return null;
    return this.wb.verdict(this.task()!);
  }
  protected readonly tokens = computed(() =>
    this.task()!.reviews.reduce((sum, r) => sum + r.tokens, this.task()!.tokens),
  );
  protected count(x: Tab) {
    const k = this.task()!;
    return x === 'changes'
      ? k.changes.length
      : x === 'evidence'
        ? k.evidence.length
        : x === 'approvals'
          ? this.history().length
          : 0;
  }
  protected open(tab: Tab) {
    this.router.navigate([], {
      queryParams: { tab: tab === 'overview' ? null : tab },
      replaceUrl: true,
    });
  }
  protected step(d: number) {
    const next = this.tabs().at((this.tabs().indexOf(this.current()) + d) % this.tabs().length)!;
    this.open(next);
    document.getElementById(`tab-${next}`)?.focus();
  }
  protected approve() {
    const a = this.approval()!;
    this.wb.approve([a.id]);
    this.ui.toast(
      a.kind === 'danger'
        ? zh.approvals.toastAllowed
        : this.live
          ? zh.standing.handed
          : zh.approvals.toastApproved(1),
    );
  }
  protected async reject() {
    const { id, byPlatform, kind } = this.approval()!;
    if (kind === 'plan') {
      if (await this.ui.confirmDropPlan()) this.wb.reject(id, '');
      return;
    }
    const reason = byPlatform ? '' : await this.ui.askReason();
    if (!reason && !byPlatform) return;
    this.wb.reject(id, reason ?? '');
    this.ui.toast(zh.approvals.toastRejected);
  }
  protected async cancel() {
    if (
      await this.ui.confirm({
        title: this.t.cancelTitle,
        text: this.t.cancelText,
        yes: this.t.cancelYes,
        no: this.t.cancelNo,
        danger: true,
      })
    )
      this.wb.cancel(this.id());
  }
  protected async retry() {
    // 确认后的方案只能接着验证，不能从头来
    const mode = this.whole() ? 'continue' : await this.ui.askRetry();
    if (mode) this.wb.retry(this.id(), mode);
  }
}
