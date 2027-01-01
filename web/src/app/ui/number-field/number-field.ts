import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

/** 整数输入：离开或回车时生效，超出范围自动收回 */
@Component({
  selector: 'q-number',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  styleUrl: './number-field.css',
  templateUrl: './number-field.html',
})
export class NumberField {
  readonly value = input.required<number>();
  readonly min = input(1);
  readonly max = input(99);
  readonly inputId = input<string>();
  readonly valueChange = output<number>();
  protected commit(box: HTMLInputElement) {
    const typed = box.value.trim() === '' ? this.value() : Math.round(Number(box.value));
    const n = Math.min(this.max(), Math.max(this.min(), typed));
    box.value = String(n);
    if (n !== this.value()) this.valueChange.emit(n);
  }
}
