import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  Injector,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Worktree } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { LiveWorkbench } from '../../live/live-workbench';
import { Icon } from '../../ui/icon/icon';
import { StateBadge } from '../../ui/state-badge/state-badge';
import { Ui } from '../../ui/ui';

@Component({
  selector: 'q-worktrees',
  imports: [RouterLink, Icon, StateBadge],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block h-full' },
  templateUrl: './worktrees.html',
})
export class WorktreesPage {
  readonly project = input<string>();
  protected readonly z = zh;
  protected readonly t = zh.worktrees;
  private readonly injector = inject(Injector);
  protected readonly adding = signal(false);
  protected readonly wb = inject(Workbench);
  private readonly ui = inject(Ui);
  private readonly router = inject(Router);
  protected readonly current = computed(
    () => this.wb.project(this.project() ?? '') ?? this.wb.state().projects.at(0),
  );
  protected readonly rows = computed(() =>
    this.wb
      .state()
      .worktrees.filter((w) => w.projectId === this.current()?.id)
      .map((w) => {
        const task = this.wb.task(w.taskId);
        return {
          w,
          task,
          merged: task?.stage === 'done',
          // 到了「编写实现」就当作有改动，宁可多提醒一次
          touched:
            !!task &&
            (task.changes.length > 0 ||
              task.stage !== 'building' ||
              task.steps.filter((s) => s.done).length >= 2),
          busy:
            !!task &&
            !['finished', 'cancelled', 'failed', 'interrupted', 'paused'].includes(task.state),
        };
      }),
  );
  protected readonly live = this.wb.mode === 'live';
  protected async add(e: Event, box: HTMLInputElement) {
    e.preventDefault();
    if (!box.value.trim()) return;
    this.adding.set(true);
    const done = await this.injector.get(LiveWorkbench).addProject(box.value.trim());
    this.adding.set(false);
    if (!done) return;
    box.value = '';
    this.ui.toast(done.dirty ? zh.live.projectDirty(done.dirty) : zh.live.projectAdded);
    await this.router.navigate(['/worktrees'], { queryParams: { project: done.id } });
  }
  // 源是文字，别的事件刷新状态时不会冲掉正在填的内容；带上编号，切换项目时才会重置
  private readonly saved = computed(() => `${this.current()?.id}\n${this.current()?.setup}`);
  protected readonly setup = linkedSignal(() => {
    this.saved();
    return untracked(this.current)?.setup ?? '';
  });
  protected async saveSetup(e: Event, projectId: string) {
    e.preventDefault();
    const setup = this.setup().trim();
    if (!(await this.injector.get(LiveWorkbench).setProjectSetup(projectId, setup))) return;
    this.ui.toast(setup ? zh.live.setupSaved : zh.live.setupCleared);
  }
  protected countOf(id: string) {
    return this.wb.state().worktrees.filter((w) => w.projectId === id).length;
  }
  protected async remove(w: Worktree, dirty: boolean) {
    if (
      dirty &&
      !(await this.ui.confirm({
        title: this.t.confirmTitle,
        text: this.live ? zh.live.removeText(w.branch) : this.t.confirmText(w.branch),
        yes: this.t.confirmYes,
        no: zh.common.cancel,
        danger: true,
      }))
    )
      return;
    if (!(await this.wb.removeWorktree(w.id))) return;
    this.ui.toast(this.t.removed);
  }
}
