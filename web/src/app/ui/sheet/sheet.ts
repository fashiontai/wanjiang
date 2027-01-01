import { DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { zh } from '../../core/zh';
import { Icon } from '../icon/icon';

/** 弹窗外框：标题、正文、底部操作 */
@Component({
  selector: 'q-sheet',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class:
      'flex max-h-[88vh] flex-col overflow-hidden rounded-2xl border border-edge bg-[#1f1f1f] shadow-2xl shadow-black/60',
  },
  templateUrl: './sheet.html',
})
export class Sheet {
  readonly heading = input.required<string>();
  protected readonly ref = inject(DialogRef);
  protected readonly t = zh;
}
