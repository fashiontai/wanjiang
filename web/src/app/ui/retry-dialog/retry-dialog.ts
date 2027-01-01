import { DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { zh } from '../../core/zh';
import { Sheet } from '../sheet/sheet';

@Component({
  selector: 'q-retry',
  imports: [Sheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './retry-dialog.html',
})
export class RetryDialog {
  protected readonly t = zh.task;
  protected readonly ref = inject(DialogRef);
}
