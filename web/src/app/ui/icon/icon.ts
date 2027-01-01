import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

const PATHS = {
  agent:
    'M5 9h14v9a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2zM12 9V5M9.5 5h5M9 13.5v2M15 13.5v2M2.5 13v3M21.5 13v3',
  map: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  approve: 'M12 3l7.5 3v5.5c0 4.5-3 7.8-7.5 9.5-4.5-1.7-7.5-5-7.5-9.5V6zM8.8 12l2.3 2.3 4.2-4.4',
  library: 'M5 4v16M9.5 4v16M14 4.6l4.8 15',
  branch:
    'M7 8.5v7M7 8.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5zM7 20a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5zM17.5 13a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5zM17.5 13c0 3-3 4.5-8.3 4.7',
  settings:
    'M4 7h9M17 7h3M4 17h3M11 17h9M15 9.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM9 19.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  search: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5L20 20',
  plus: 'M12 5v14M5 12h14',
  down: 'M7 10l5 5 5-5',
  up: 'M12 19V5M6 11l6-6 6 6',
  out: 'M8 16L16.5 7.5M9 7h8v8',
  back: 'M14.5 6l-6 6 6 6',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  close: 'M6 6l12 12M18 6L6 18',
  screen: 'M3.5 5h17v11h-17zM9 20h6M12 16v4',
  repo: 'M6 4h12v16H6zM6 16h12M9.5 4v12',
  play: 'M8 5.5v13l10.5-6.5z',
  pause: 'M8.5 5.5v13M15.5 5.5v13',
  retry: 'M19.5 12a7.5 7.5 0 1 1-2.3-5.4M19.5 4v4h-4',
  target: 'M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z',
  people:
    'M9 11.5a3.25 3.25 0 1 0 0-6.5 3.25 3.25 0 0 0 0 6.5zM3 19.5c.3-3.3 2.7-5 6-5s5.7 1.7 6 5M16 11.3a3 3 0 0 0 0-6M17.5 14.8c2 .6 3.2 2.2 3.5 4.7',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  book: 'M12 6.5C10 5 7 4.5 4 5v13.5c3-.5 6 0 8 1.5 2-1.5 5-2 8-1.5V5c-3-.5-6 0-8 1.5zM12 6.5V20',
  chat: 'M4 5h16v11H10l-4.5 4v-4H4z',
  alert: 'M12 4l9 16H3zM12 10v4.5M12 17.2v.1',
  terminal: 'M4 5h16v14H4zM7.5 9.5L10 12l-2.5 2.5M12.5 15H16',
  pencil: 'M5 19l1-4L16.5 4.5l3 3L9 18zM14 7l3 3',
} as const;
export type IconName = keyof typeof PATHS;

@Component({
  selector: 'q-icon',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-flex flex-none', 'aria-hidden': 'true' },
  templateUrl: './icon.html',
})
export class Icon {
  readonly name = input.required<IconName>();
  readonly size = input('1.15rem');
  protected readonly d = computed(() => PATHS[this.name()]);
}
