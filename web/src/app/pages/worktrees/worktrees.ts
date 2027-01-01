import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Worktree } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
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
  protected readonly t = zh.worktrees;
  protected readonly wb = inject(Workbench);
  private readonly ui = inject(Ui);
  protected readonly current = computed(
    () => this.wb.project(this.project() ?? '') ?? this.wb.state().projects[0],
  );
  protected readonly rows = computed(() =>
    this.wb
      .state()
      .worktrees.filter((w) => w.projectId === this.current().id)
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
  protected countOf(id: string) {
    return this.wb.state().worktrees.filter((w) => w.projectId === id).length;
  }
  protected async remove(w: Worktree, dirty: boolean) {
    if (
      dirty &&
      !(await this.ui.confirm({
        title: this.t.confirmTitle,
        text: this.t.confirmText(w.branch),
        yes: this.t.confirmYes,
        no: zh.common.cancel,
        danger: true,
      }))
    )
      return;
    this.wb.removeWorktree(w.id);
    this.ui.toast(this.t.removed);
  }
}
