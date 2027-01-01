import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { zh } from '../../core/zh';
import { Sheet } from '../sheet/sheet';

/** 写一句理由。默认用于驳回，别的场合传入自己的文字 */
export interface ReasonText {
  title: string;
  label: string;
  placeholder: string;
  need: string;
  yes: string;
}

@Component({
  selector: 'q-reason',
  imports: [Sheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './reason-dialog.html',
})
export class ReasonDialog {
  protected readonly t: ReasonText = inject(DIALOG_DATA) ?? {
    title: zh.task.rejectTitle,
    label: zh.task.rejectLabel,
    placeholder: zh.task.rejectPlaceholder,
    need: zh.task.rejectNeed,
    yes: zh.task.rejectYes,
  };
  protected readonly c = zh.common;
  protected readonly ref = inject<DialogRef<string>>(DialogRef);
  protected readonly text = signal('');
  protected readonly tried = signal(false);
  submit() {
    this.tried.set(true);
    if (this.text().trim()) this.ref.close(this.text().trim());
  }
}
