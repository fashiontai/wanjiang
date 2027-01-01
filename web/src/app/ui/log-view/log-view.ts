import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { Tone, clock, describe } from '../../core/format';
import { Task } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Check } from '../check/check';
import { Select } from '../select/select';

const KEEP: Record<string, Tone[] | null> = { all: null, cmd: ['cmd'], warn: ['warn', 'error'] };

@Component({
  selector: 'q-log',
  imports: [Check, Select],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex h-full min-h-0 flex-col' },
  templateUrl: './log-view.html',
})
export class LogView {
  readonly task = input.required<Task>();
  protected readonly t = zh.task;
  private readonly wb = inject(Workbench);
  private readonly box = viewChild.required<ElementRef<HTMLElement>>('box');
  protected readonly filters = [
    { value: 'all', label: zh.task.logAll },
    { value: 'cmd', label: zh.task.logCmd },
    { value: 'warn', label: zh.task.logWarn },
  ];
  protected readonly filter = signal('all');
  protected readonly follow = signal(true);
  protected readonly lines = computed(() => {
    const keep = KEEP[this.filter()];
    return this.wb.eventsOf(this.task().id).flatMap((e) => {
      const d = describe(e, this.wb);
      return d && (!keep || keep.includes(d.tone)) ? [{ seq: e.seq, at: clock(e.at), ...d }] : [];
    });
  });
  constructor() {
    afterRenderEffect(() => {
      this.lines();
      const el = this.box().nativeElement;
      if (this.follow()) el.scrollTop = el.scrollHeight;
    });
  }
  protected onWheel(e: WheelEvent) {
    if (e.deltaY < 0) this.follow.set(false);
  }
}
