import { DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { answered } from '../../../../../shared/answer';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Icon, IconName } from '../../ui/icon/icon';
import { Ui } from '../../ui/ui';

interface Hit {
  icon: IconName;
  text: string;
  kind: string;
  go: () => void;
}

@Component({
  selector: 'q-palette',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class:
      'block overflow-hidden rounded-2xl border border-edge bg-[#1f1f1f] shadow-2xl shadow-black/60',
  },
  templateUrl: './palette.html',
})
export class Palette {
  protected readonly t = zh.palette;
  private readonly wb = inject(Workbench);
  private readonly router = inject(Router);
  private readonly ref = inject(DialogRef);
  private readonly ui = inject(Ui);
  protected readonly query = signal('');
  protected readonly at = signal(0);

  protected readonly hits = computed((): Hit[] => {
    const raw = this.query().trim();
    const q = raw.toLowerCase();
    const s = this.wb.state();
    const to =
      (...path: string[]) =>
      () =>
        this.router.navigate(path);
    const pages: Hit[] = (
      ['overview', 'approvals', 'agents', 'library', 'worktrees', 'settings'] as const
    ).map((p) => ({
      icon: 'out',
      text: zh.nav[p],
      kind: this.t.page,
      go: to(p === 'overview' ? '/' : `/${p}`),
    }));
    const all: Hit[] = [
      ...s.groups.map((g): Hit => ({
        icon: 'map',
        text: g.name,
        kind: this.t.group,
        go: to('/groups', g.id),
      })),
      ...pages,
      ...s.tasks.map((x): Hit => ({
        icon: 'target',
        text: `${x.id} ${x.title}`,
        kind: answered(x) ? zh.answer.name : zh.stage[x.stage],
        go: to('/tasks', x.id),
      })),
      ...s.agents.map((a): Hit => ({
        icon: 'agent',
        text: `${a.name} · ${this.wb.group(a.groupId)?.name ?? zh.agents.noGroup}`,
        kind: this.t.agent,
        go: to('/agents', a.id),
      })),
    ];
    const found = all.filter((h) => h.text.toLowerCase().includes(q)).slice(0, raw ? 12 : 10);
    return raw
      ? [
          ...found,
          { icon: 'plus', text: this.t.create(raw), kind: '', go: () => this.ui.newTask(raw) },
        ]
      : found;
  });

  protected move(d: number, e: Event) {
    e.preventDefault();
    const n = this.hits().length;
    this.at.update((i) => (i + d + n) % n);
    setTimeout(() =>
      document.getElementById(`hit-${this.at()}`)?.scrollIntoView({ block: 'nearest' }),
    );
  }
  protected run(h?: Hit) {
    if (!h) return;
    this.ref.close();
    h.go();
  }
}
