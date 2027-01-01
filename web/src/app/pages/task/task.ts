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
import { STAGES, Stage } from '../../core/model';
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
  protected readonly stages = STAGES;
  protected readonly live = this.wb.mode === 'live';
  protected readonly planning = computed(() => this.task()?.kind === 'plan');
  protected readonly tabs = computed(() =>
    TABS.filter((x) => !this.planning() || (x !== 'changes' && x !== 'evidence')),
  );
  /** 由这次拆解建出来的任务 */
  protected readonly made = computed(() =>
    this.wb.state().tasks.filter((k) => k.planId === this.id()),
  );
  /** 真实工作区里，要等前面任务的由使用者放行 */
  protected readonly held = computed(() => {
    const k = this.task()!;
    return this.live && k.state === 'queued' && k.deps.length > 0 && !k.released;
  });
  protected readonly unseen = computed(() => {
    const k = this.task()!;
    return (
      !!k.manual &&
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
  protected readonly at = computed(() => STAGES.indexOf(this.task()!.stage));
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
    this.ui.toast(a.kind === 'danger' ? zh.approvals.toastAllowed : zh.approvals.toastApproved(1));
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
    const mode = await this.ui.askRetry();
    if (mode) this.wb.retry(this.id(), mode);
  }
}
