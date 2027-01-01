import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { clock } from '../../core/format';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Diff } from '../../ui/diff/diff';
import { EvidenceView } from '../../ui/evidence/evidence';
import { Face } from '../../ui/face/face';
import { Icon } from '../../ui/icon/icon';
import { Ui } from '../../ui/ui';

@Component({
  selector: 'q-approvals',
  imports: [RouterLink, Diff, EvidenceView, Face, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block h-full' },
  templateUrl: './approvals.html',
})
export class ApprovalsPage {
  readonly id = input<string>();
  protected readonly z = zh;
  protected readonly t = zh.approvals;
  protected readonly clock = clock;
  protected readonly wb = inject(Workbench);
  protected readonly ui = inject(Ui);
  private readonly router = inject(Router);
  protected readonly list = computed(() =>
    [...this.wb.pending()].sort((a, b) => a.requestedAt - b.requestedAt),
  );
  protected readonly deliveries = computed(() =>
    this.list()
      .filter((a) => a.kind === 'delivery')
      .map((a) => a.id),
  );
  protected readonly current = computed(
    () => this.list().find((a) => a.id === this.id()) ?? this.list()[0],
  );
  protected readonly task = computed(() => this.wb.task(this.current()?.taskId ?? null));

  protected approve() {
    const a = this.current()!;
    this.wb.approve([a.id]);
    this.ui.toast(
      a.kind === 'danger'
        ? this.t.toastAllowed
        : this.wb.mode === 'live'
          ? zh.standing.handed
          : this.t.toastApproved(1),
    );
    this.router.navigate(['/approvals'], { replaceUrl: true });
  }
  protected async reject() {
    const a = this.current()!;
    if (a.kind === 'plan' && this.wb.mode === 'live') {
      if (await this.ui.confirmDropPlan()) this.wb.reject(a.id, '');
      return;
    }
    const reason = a.byPlatform ? '' : await this.ui.askReason();
    if (!reason && !a.byPlatform) return;
    this.wb.reject(a.id, reason ?? '');
    this.ui.toast(this.t.toastRejected);
  }
}
