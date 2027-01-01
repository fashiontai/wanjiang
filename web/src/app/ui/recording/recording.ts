import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { zh } from '../../core/zh';
import { Icon } from '../icon/icon';
import { Scene } from '../scene/scene';

/** 演示录屏播放器：可播放、暂停、拖动。画面是示例，不是真实录制。 */
@Component({
  selector: 'q-recording',
  imports: [Icon, Scene],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block overflow-hidden rounded-xl border border-line bg-black' },
  templateUrl: './recording.html',
})
export class Recording {
  readonly seconds = input(12);
  protected readonly t = zh.media;
  protected readonly at = signal(0);
  protected readonly playing = signal(false);
  protected readonly label = computed(
    () =>
      `0:${String(Math.floor(this.at())).padStart(2, '0')} / 0:${String(this.seconds()).padStart(2, '0')}`,
  );
  private frame = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => cancelAnimationFrame(this.frame));
  }
  protected toggle() {
    if (this.playing()) {
      this.playing.set(false);
      cancelAnimationFrame(this.frame);
      return;
    }
    if (this.at() >= this.seconds()) this.at.set(0);
    this.playing.set(true);
    let last = performance.now();
    const step = (now: number) => {
      this.at.set(Math.min(this.seconds(), this.at() + (now - last) / 1000));
      last = now;
      if (this.at() >= this.seconds()) this.playing.set(false);
      else this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }
}
