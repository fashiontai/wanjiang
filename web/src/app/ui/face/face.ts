import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { Shape } from '../../core/model';

export const SHAPES: Record<Shape, string> = {
  circle: 'M20 4a16 16 0 1 1 0 32 16 16 0 0 1 0-32z',
  square: 'M12 5h16a7 7 0 0 1 7 7v16a7 7 0 0 1-7 7H12a7 7 0 0 1-7-7V12a7 7 0 0 1 7-7z',
  hex: 'M17.5 4.4a5 5 0 0 1 5 0l9.5 5.5a5 5 0 0 1 2.5 4.3v11.6a5 5 0 0 1-2.5 4.3l-9.5 5.5a5 5 0 0 1-5 0L8 30.1a5 5 0 0 1-2.5-4.3V14.2A5 5 0 0 1 8 9.9z',
  arch: 'M20 4c9 0 15 6.5 15 15v12a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4V19C5 10.5 11 4 20 4z',
  shield: 'M9 5h22a4 4 0 0 1 4 4v9c0 9-6 15-15 18C11 33 5 27 5 18V9a4 4 0 0 1 4-4z',
  diamond:
    'M16.5 4.9a5 5 0 0 1 7 0l11.6 11.6a5 5 0 0 1 0 7L23.5 35.1a5 5 0 0 1-7 0L4.9 23.5a5 5 0 0 1 0-7z',
  plus: 'M15 4h10a3 3 0 0 1 3 3v5h5a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-5v5a3 3 0 0 1-3 3H15a3 3 0 0 1-3-3v-5H7a3 3 0 0 1-3-3V15a3 3 0 0 1 3-3h5V7a3 3 0 0 1 3-3z',
  house:
    'M17 4.8a5 5 0 0 1 6 0l10 7.7a5 5 0 0 1 2 4V31a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4V16.5a5 5 0 0 1 2-4z',
};

/** Agent 形象：形状加颜色，戴一副工匠护目镜 */
@Component({
  selector: 'q-face',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'inline-flex flex-none items-center justify-center',
    '[class.tile]': 'tile()',
    '[style.width]': 'size()',
    '[style.height]': 'size()',
    'aria-hidden': 'true',
  },
  styleUrl: './face.css',
  templateUrl: './face.html',
})
export class Face {
  readonly shape = input.required<Shape>();
  readonly color = input.required<string>();
  readonly size = input('1.5rem');
  readonly tile = input(false);
  readonly live = input(false);
  protected readonly shapes = SHAPES;
}
