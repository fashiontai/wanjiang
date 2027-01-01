import { ChangeDetectionStrategy, Component, input, model } from '@angular/core';
import { zh } from '../../core/zh';
import { Icon } from '../icon/icon';

/** 可增删的短句列表 */
@Component({
  selector: 'q-list-editor',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './list-editor.html',
})
export class ListEditor {
  readonly items = model.required<string[]>();
  readonly label = input.required<string>();
  protected readonly t = zh;
  protected drop(i: number) {
    this.items.update((l) => l.filter((_, n) => n !== i));
  }
  protected add(box: HTMLInputElement, e?: Event) {
    e?.preventDefault();
    const v = box.value.trim();
    if (v && !this.items().includes(v)) this.items.update((l) => [...l, v]);
    box.value = '';
  }
}
