import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs';
import { Workbench } from './core/workbench';
import { zh } from './core/zh';
import { Icon, IconName } from './ui/icon/icon';
import { Select } from './ui/select/select';
import { Ui } from './ui/ui';
import { switchWorkspace } from './core/workspace';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, Icon, Select],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown)': 'onKey($event)',
    class: 'grid h-screen grid-cols-[4.2rem_minmax(0,1fr)] grid-rows-[4.6rem_minmax(0,1fr)_2.2rem]',
  },
  templateUrl: './app.html',
})
export class App {
  protected readonly t = zh;
  protected readonly switchTo = switchWorkspace;
  protected readonly workspaces = [
    { value: 'live' as const, label: zh.brand.liveWorkspace },
    { value: 'demo' as const, label: zh.brand.workspace },
  ];
  protected readonly wb = inject(Workbench);
  protected readonly ui = inject(Ui);
  private readonly router = inject(Router);
  private readonly url = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map((e) => e.urlAfterRedirects),
    ),
    { initialValue: '/' },
  );
  /** 当前所在的导航项；看板和任务都归在总览下 */
  protected readonly section = computed(
    () => this.nav.find((n) => n.path !== '/' && this.url().startsWith(n.path))?.path ?? '/',
  );
  protected readonly hotkey = /Mac/.test(navigator.userAgent) ? '⌘K' : 'Ctrl K';
  protected readonly nav: { path: string; icon: IconName; label: string }[] = [
    { path: '/agents', icon: 'agent', label: zh.nav.agents },
    { path: '/', icon: 'map', label: zh.nav.overview },
    { path: '/approvals', icon: 'approve', label: zh.nav.approvals },
    { path: '/library', icon: 'library', label: zh.nav.library },
    { path: '/worktrees', icon: 'branch', label: zh.nav.worktrees },
    { path: '/settings', icon: 'settings', label: zh.nav.settings },
  ];

  protected onKey(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      this.ui.palette();
    }
  }
}
