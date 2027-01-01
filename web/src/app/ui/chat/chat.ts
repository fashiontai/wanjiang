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
import { answered } from '../../../../../shared/answer';
import { clock } from '../../core/format';
import { Agent, Task } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Face } from '../face/face';

/** 和 Agent 对话。带任务时消息进入该任务，否则是单独聊天。 */
@Component({
  selector: 'q-chat',
  imports: [Face],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex h-full min-h-0 flex-col' },
  templateUrl: './chat.html',
})
export class Chat {
  readonly agent = input.required<Agent>();
  readonly task = input<Task>();
  protected readonly z = zh;
  protected readonly clock = clock;
  private readonly wb = inject(Workbench);
  private readonly box = viewChild.required<ElementRef<HTMLElement>>('box');
  protected readonly text = signal('');
  protected readonly closed = computed(() =>
    ['finished', 'cancelled'].includes(this.task()?.state ?? ''),
  );

  protected readonly items = computed(() => {
    const t = this.task();
    const list = this.wb
      .state()
      .events.filter((e) => (t ? e.taskId === t.id : !e.taskId && e.agentId === this.agent().id));
    // 排队的消息在任务恢复运行后视为已送达
    const resumed =
      list
        .filter((e) =>
          // 真实工作区以实际发给引擎的那一刻为准；平台自己验证时也会显示运行中
          this.wb.mode === 'live'
            ? e.type === 'turn.input'
            : e.type === 'run.state' && e.state === 'running',
        )
        .at(-1)?.seq ?? 0;
    return list.flatMap((e) =>
      e.type === 'chat'
        ? [
            {
              seq: e.seq,
              at: e.at,
              from: e.from,
              text: e.text,
              queued: !!e.queued && e.seq > resumed,
            },
          ]
        : [],
    );
  });

  constructor() {
    afterRenderEffect(() => {
      this.items();
      const el = this.box().nativeElement;
      el.scrollTop = el.scrollHeight;
    });
  }
  protected hint(t: Task) {
    if (this.wb.mode === 'live' && t.stage === 'verifying') return zh.live.chatChecking;
    if (t.state === 'running') return zh.task.chatHint;
    if (answered(t)) return zh.answer.hint;
    const review = this.wb.mode === 'live' && t.stage === 'review' && t.state === 'waiting';
    return review ? zh.live.chatReview : zh.task.chatQueued;
  }
  protected send(e: Event, box: HTMLInputElement) {
    e.preventDefault();
    const text = this.text().trim();
    if (!text) return;
    this.wb.send({ taskId: this.task()?.id, agentId: this.agent().id }, text);
    this.text.set('');
    box.value = '';
  }
}
