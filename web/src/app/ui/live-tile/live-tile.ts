import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { describe } from '../../core/format';
import { Task } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Face } from '../face/face';
import { Scene } from '../scene/scene';

/** 工作现场：只显示这个任务已经产生的日志、改动或走查画面 */
@Component({
  selector: 'q-live-tile',
  imports: [Face, Scene, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-2' },
  styleUrl: './live-tile.css',
  templateUrl: './live-tile.html',
})
export class LiveTile {
  readonly task = input<Task>();
  readonly night = input(false);
  private readonly wb = inject(Workbench);
  protected readonly z = zh;
  protected readonly agent = computed(() => this.wb.agent(this.task()?.assigneeId ?? ''));
  /** 走查画面按已用时间推进，不代表完成比例 */
  protected readonly walk = computed(() => ((this.wb.elapsed(this.task()!) / 1000) % 16) / 16);
  protected readonly view = computed(() => {
    const t = this.task()!;
    const role = this.agent()?.role;
    // 走查画面是演示用的，真实工作区没有就不显示
    if (this.wb.mode === 'demo' && t.stage === 'verifying' && role === 'tester' && t.steps[0]?.done)
      return { kind: 'scene', title: t.title, tab: 'evidence', lines: [] };
    if (t.stage === 'verifying' && role === 'reviewer' && t.changes.length) {
      const f = t.changes[0];
      return {
        kind: 'diff',
        title: f.path.split('/').pop()!,
        tab: 'changes',
        lines: f.patch
          .split('\n')
          .slice(1, 9)
          .map((text) => ({ tone: text[0], text })),
      };
    }
    const lines = this.wb
      .eventsOf(t.id)
      .map((e) => describe(e, this.wb))
      .filter((l) => l !== null)
      .slice(-7);
    return { kind: 'log', title: t.title, tab: 'log', lines };
  });
}
