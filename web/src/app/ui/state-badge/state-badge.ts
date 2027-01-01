import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RunState } from '../../core/model';
import { zh } from '../../core/zh';

const TONE: Partial<Record<RunState, string>> = {
  running: 'text-ok bg-ok-bg',
  collecting: 'text-ok bg-ok-bg',
  finished: 'text-ok bg-ok-bg',
  waiting: 'text-you bg-you-bg',
  failed: 'text-bad bg-bad-bg',
  interrupted: 'text-bad bg-bad-bg',
};

@Component({
  selector: 'q-state',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './state-badge.html',
})
export class StateBadge {
  readonly state = input.required<RunState>();
  /** 需要换个说法时用它代替默认文字 */
  readonly label = input('');
  protected readonly text = computed(() => this.label() || zh.state[this.state()]);
  protected readonly tone = computed(() => TONE[this.state()] ?? 'text-dim bg-white/7');
}
