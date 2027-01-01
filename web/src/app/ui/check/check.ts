import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { Icon } from '../icon/icon';

@Component({
  selector: 'q-check',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  templateUrl: './check.html',
})
export class Check {
  readonly checked = input.required<boolean>();
  readonly checkedChange = output<boolean>();
}
