import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { Option } from '../select/select';

@Component({
  selector: 'q-radios',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'grid gap-2 text-sm', role: 'radiogroup', '[attr.aria-label]': 'label()' },
  templateUrl: './radios.html',
})
export class Radios<T extends string = string> {
  private static count = 0;
  readonly options = input.required<readonly Option<T>[]>();
  readonly value = input.required<T>();
  readonly label = input.required<string>();
  readonly valueChange = output<T>();
  protected readonly name = `q-radios-${++Radios.count}`;
}
