import { CdkListbox, CdkOption } from '@angular/cdk/listbox';
import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { Icon } from '../icon/icon';

export interface Option<T extends string = string> {
  value: T;
  label: string;
  /** 展开后显示在名字下面的说明 */
  note?: string;
}

@Component({
  selector: 'q-select',
  imports: [CdkListbox, CdkOption, CdkConnectedOverlay, CdkOverlayOrigin, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  templateUrl: './select.html',
})
export class Select<T extends string = string> {
  private static count = 0;
  readonly options = input.required<readonly Option<T>[]>();
  readonly value = input<T | ''>('');
  /** 没有选中项时显示的文字 */
  readonly placeholder = input('');
  /** 旁边没有 label 元素时，用它说明用途 */
  readonly label = input<string>();
  readonly inputId = input<string>();
  readonly disabled = input(false);
  readonly look = input<'field' | 'line' | 'inline'>('field');
  readonly valueChange = output<T>();

  protected readonly listId = `q-select-${++Select.count}`;
  protected readonly open = signal(false);
  protected readonly width = signal(0);
  protected readonly selected = computed(() =>
    this.options().some((o) => o.value === this.value()) ? [this.value() as T] : [],
  );
  protected readonly text = computed(
    () => this.options().find((o) => o.value === this.value())?.label ?? this.placeholder(),
  );
  private readonly trigger = viewChild.required<ElementRef<HTMLButtonElement>>('trigger');
  private readonly list = viewChild(CdkListbox);

  constructor() {
    afterRenderEffect(() => {
      const list = this.list();
      if (!list) return;
      this.width.set(this.trigger().nativeElement.offsetWidth);
      list.focus();
    });
  }

  protected onKey(e: KeyboardEvent) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    this.open.set(true);
  }
  /** 选中当前项时 CDK 不发变化事件，所以这些按键都要自己收起 */
  protected onListKey(e: KeyboardEvent) {
    if (['Escape', 'Enter', ' ', 'Tab'].includes(e.key)) this.close();
  }
  protected pick(value: T | undefined) {
    this.close();
    if (value !== undefined && value !== this.value()) this.valueChange.emit(value);
  }
  protected close() {
    this.open.set(false);
    this.trigger().nativeElement.focus();
  }
}
