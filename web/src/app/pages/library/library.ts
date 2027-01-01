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
  protected readonly z = zh;
  protected readonly t = zh.library;
  protected readonly wb = inject(Workbench);
  /** 项目规则还没有接入本机扫描，真实工作区先不显示，免得看成「没有规则」 */
  protected readonly kinds = (['skill', 'mcp', 'rules'] as const).filter(
    (k) => k !== 'rules' || this.wb.mode === 'demo',
  );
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
    if (this.wb.mode === 'live') return zh.live.auto;
    if (c.kind === 'rules') return zh.common.all;
    const used = this.wb
      .state()
      .agents.filter((a) => a.skills.includes(c.name) || a.mcp.includes(c.name));
    return used.length ? zh.overview.agents(used.length) : this.t.nobody;
  }
}
