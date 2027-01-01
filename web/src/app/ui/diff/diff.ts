import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { FileChange } from '../../core/model';

interface Line {
  old: number | null;
  now: number | null;
  tone: string;
  text: string;
}

export function parsePatch(patch: string): Line[] {
  let old = 0;
  let now = 0;
  return patch.split('\n').map((raw): Line => {
    const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw);
    if (head) {
      old = Number(head[1]);
      now = Number(head[2]);
      return { old: null, now: null, tone: '@', text: raw };
    }
    const tone = raw[0] === '+' || raw[0] === '-' ? raw[0] : ' ';
    return {
      old: tone === '+' ? null : old++,
      now: tone === '-' ? null : now++,
      tone,
      text: raw.slice(1),
    };
  });
}

export const countLines = (f: FileChange) => ({
  add: f.patch.split('\n').filter((l) => l[0] === '+').length,
  del: f.patch.split('\n').filter((l) => l[0] === '-').length,
});

@Component({
  selector: 'q-diff',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block overflow-hidden rounded-xl border border-line bg-[#121212]' },
  templateUrl: './diff.html',
})
export class Diff {
  readonly file = input.required<FileChange>();
  protected readonly lines = computed(() => parsePatch(this.file().patch));
  protected readonly n = computed(() => countLines(this.file()));
}
