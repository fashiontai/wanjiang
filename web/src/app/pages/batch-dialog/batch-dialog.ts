import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Check } from '../../ui/check/check';
import { Sheet } from '../../ui/sheet/sheet';
import { Ui } from '../../ui/ui';

@Component({
  selector: 'q-batch-dialog',
  imports: [Check, Sheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './batch-dialog.html',
})
export class BatchDialog {
  protected readonly z = zh;
  protected readonly t = zh.approvals;
  protected readonly wb = inject(Workbench);
  protected readonly ref = inject(DialogRef);
  private readonly ui = inject(Ui);
  private readonly ids = new Set(inject<{ ids: string[] }>(DIALOG_DATA).ids);
  private readonly list = computed(() => this.wb.pending().filter((a) => this.ids.has(a.id)));
  protected readonly ready = computed(() => this.list().filter((a) => !this.wb.batchBlocker(a)));
  protected readonly hold = computed(() => this.list().filter((a) => this.wb.batchBlocker(a)));
  protected readonly picked = signal(new Set(this.ready().map((a) => a.id)));

  protected toggle(id: string) {
    this.picked.update((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  }
  protected go() {
    const ids = [...this.picked()];
    this.ref.close(ids.length);
    this.wb.approve(ids);
    this.ui.toast(this.t.toastApproved(ids.length));
  }
}
