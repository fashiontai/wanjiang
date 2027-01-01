import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { touchedChecks } from '../../../../../shared/checks';
import { Finding, Task } from '../../core/model';
import { zh } from '../../core/zh';
import { LiveWorkbench } from '../../live/live-workbench';
import { Icon } from '../icon/icon';
import { Select } from '../select/select';
import { Ui } from '../ui';

const unsettled = (f: Finding) => f.status === 'open' || f.status === 'disputed';

/** 评审意见。只有平台重跑证实的才会拦住任务，其余折叠起来供参考 */
@Component({
  selector: 'q-reviews',
  imports: [Icon, NgTemplateOutlet, Select],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  templateUrl: './reviews.html',
})
export class Reviews {
  readonly task = input.required<Task>();
  protected readonly t = zh.review;
  protected readonly z = zh;
  protected readonly wb = inject(LiveWorkbench);
  private readonly ui = inject(Ui);

  protected readonly options = computed(() => this.wb.reviewers(this.task().assigneeId));
  protected readonly last = computed(() => this.task().reviews.at(-1));
  protected readonly current = computed(
    () => this.last()?.commit === this.task().commit && !this.last()?.missing,
  );
  protected readonly confirmed = computed(() =>
    this.task().findings.filter((f) => f.verdict === 'confirmed' || f.verdict === 'pending'),
  );
  protected readonly others = computed(() =>
    this.task().findings.filter((f) => f.verdict !== 'confirmed' && f.verdict !== 'pending'),
  );
  protected readonly left = computed(
    () => this.confirmed().filter((f) => f.verdict === 'confirmed' && unsettled(f)).length,
  );
  protected readonly suspects = computed(() => touchedChecks(this.task().changes));
  protected readonly idle = computed(
    () =>
      ['waiting', 'failed', 'paused', 'interrupted', 'queued'].includes(this.task().state) &&
      !this.wb.pending().some((a) => a.taskId === this.task().id),
  );
  protected readonly done = computed(
    () => this.task().stage === 'review' && this.task().state === 'waiting',
  );

  protected who(id: string) {
    return this.wb.agent(id)?.name ?? '';
  }
  protected mark(f: Finding): { text: string; tone: 'ok' | 'bad' | 'you' | 'dim' } {
    if (f.verdict !== 'confirmed') return { text: this.t.verdict[f.verdict], tone: 'dim' };
    const tone = f.status === 'fixed' ? 'ok' : f.status === 'dismissed' ? 'dim' : 'bad';
    return { text: this.t.status[f.status], tone: f.status === 'disputed' ? 'you' : tone };
  }
  protected canRule(f: Finding) {
    return this.done() && f.verdict === 'confirmed' && unsettled(f);
  }
  protected async dismiss(f: Finding) {
    const reason = await this.ui.askReason(this.t.dismissDialog);
    if (reason) this.wb.dismiss(this.task().id, f.id, reason);
  }
}
