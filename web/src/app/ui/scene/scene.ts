import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { zh } from '../../core/zh';

/** 示例应用画面，用来代替真实截图和录屏。画面里带「演示」水印。 */
@Component({
  selector: 'q-scene',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block overflow-hidden' },
  templateUrl: './scene.html',
})
export class Scene {
  protected readonly t = zh.media;
  readonly progress = input(0.6);
  readonly color = input('#ff8a3d');
  protected readonly rows = Array.from({ length: 14 }, (_, i) => i);
  protected readonly scroll = computed(
    () => Math.sin(Math.min(1, this.progress() * 1.6) * Math.PI * 0.5) * 200,
  );
  protected readonly active = computed(() => 6 + Math.floor(this.progress() * 3.99));
  protected readonly folder = computed(() => Math.floor(this.progress() * 3.99));
  protected readonly lines = computed(() =>
    Array.from({ length: 3 + Math.floor(this.progress() * 9) }, (_, i) => ({
      y: 42 + i * 12,
      w: 70 + ((i * 29 + this.active() * 11) % 50),
    })),
  );
  protected readonly cx = computed(() => 120 + Math.sin(this.progress() * 12) * 24);
  protected readonly cy = computed(() => 40 + ((this.active() * 34 - this.scroll()) % 130));
}
