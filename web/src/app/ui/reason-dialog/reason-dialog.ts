import { DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { zh } from '../../core/zh';
import { Sheet } from '../sheet/sheet';

@Component({
  selector: 'q-reason',
  imports: [Sheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './reason-dialog.html',
})
export class ReasonDialog {
  protected readonly t = zh.task;
  protected readonly c = zh.common;
  protected readonly ref = inject<DialogRef<string>>(DialogRef);
  protected readonly text = signal('');
  protected readonly tried = signal(false);
  submit() {
    this.tried.set(true);
    if (this.text().trim()) this.ref.close(this.text().trim());
  }
}
