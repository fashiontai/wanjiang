import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Capability } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';

@Component({
  selector: 'q-library',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block h-full' },
  templateUrl: './library.html',
})
export class LibraryPage {
  protected readonly t = zh.library;
  protected readonly wb = inject(Workbench);
  protected readonly kinds = ['skill', 'mcp', 'rules'] as const;
  protected readonly kind = signal<Capability['kind']>('skill');
  protected readonly query = signal('');
  protected readonly list = computed(() =>
    this.wb
      .state()
      .capabilities.filter(
        (c) =>
          c.kind === this.kind() &&
          c.name.toLowerCase().includes(this.query().trim().toLowerCase()),
      ),
  );
  protected count(k: Capability['kind']) {
    return this.wb.state().capabilities.filter((c) => c.kind === k).length;
  }
  protected users(c: Capability) {
    if (c.kind === 'rules') return zh.common.all;
    const used = this.wb
      .state()
      .agents.filter((a) => a.skills.includes(c.name) || a.mcp.includes(c.name));
    return used.length ? zh.overview.agents(used.length) : this.t.nobody;
  }
}
