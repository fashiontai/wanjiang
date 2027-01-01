import { Intent } from '../core/intents';
import { zh } from '../core/zh';
import type { ReasonText } from './reason-dialog/reason-dialog';
import { Dialog } from '@angular/cdk/dialog';
import { ApplicationRef, Injectable, Type, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { currentWorkspace } from '../core/workspace';

export interface ConfirmData {
  title: string;
  text: string;
  yes: string;
  no: string;
  danger?: boolean;
}

/** 弹窗、提示和转场。弹窗内容按需加载。 */
@Injectable({ providedIn: 'root' })
export class Ui {
  private readonly dialog = inject(Dialog);
  private readonly router = inject(Router);
  private readonly app = inject(ApplicationRef);
  readonly toasts = signal<{ id: number; text: string }[]>([]);
  /** 正在展开或收回的小组 */
  readonly morph = signal<string | null>(null);
  private next = 0;
  private zooming: ViewTransition | null = null;

  toast(text: string) {
    const id = ++this.next;
    this.toasts.update((l) => [...l, { id, text }]);
    setTimeout(() => this.toasts.update((l) => l.filter((x) => x.id !== id)), 3200);
  }

  /** 小组卡片展开成看板，或从看板收回。按住修饰键点击时交给浏览器开新标签。 */
  async zoom(e: MouseEvent, groupId: string, url: string) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await this.router.navigateByUrl(url);
      return;
    }
    this.morph.set(groupId);
    this.app.tick();
    document.documentElement.classList.toggle('going-back', url === '/');
    const transition = (this.zooming = document.startViewTransition(async () => {
      await this.router.navigateByUrl(url);
      this.app.tick();
    }));
    await transition.finished;
    // 连续点击时，只有最后一次转场负责收尾
    if (this.zooming === transition) this.morph.set(null);
  }

  async newTask(goal = '', groupId?: string, intent?: Intent) {
    if (currentWorkspace() === 'live') {
      const { TaskDialog } = await import('../pages/task-dialog/task-dialog');
      return this.open(TaskDialog, { goal, groupId, intent }, '46rem');
    }
    const { PlanDialog } = await import('../pages/plan-dialog/plan-dialog');
    return this.open(PlanDialog, { goal, groupId }, '52rem');
  }
  async reviewPlan(approvalId: string) {
    const { PlanDialog } = await import('../pages/plan-dialog/plan-dialog');
    this.open(PlanDialog, { approvalId }, '52rem');
  }
  confirmDropPlan() {
    const t = zh.newTask;
    return this.confirm({
      title: t.dropTitle,
      text: t.dropText,
      yes: t.dropYes,
      no: zh.common.cancel,
      danger: true,
    });
  }
  async editGroup(groupId?: string) {
    const { GroupDialog } = await import('../pages/group-dialog/group-dialog');
    this.open(GroupDialog, { groupId }, '54rem');
  }
  async approveMany(ids: string[]) {
    const { BatchDialog } = await import('../pages/batch-dialog/batch-dialog');
    return this.result<number>(BatchDialog, { ids }, '36rem');
  }
  async palette() {
    if (this.dialog.openDialogs.length) return;
    const { Palette } = await import('../pages/palette/palette');
    this.open(Palette, null, '40rem');
  }
  async confirm(data: ConfirmData) {
    const { ConfirmDialog } = await import('./confirm-dialog/confirm-dialog');
    return !!(await this.result<boolean>(ConfirmDialog, data, '28rem'));
  }
  async askReason(text: ReasonText | null = null) {
    const { ReasonDialog } = await import('./reason-dialog/reason-dialog');
    return this.result<string>(ReasonDialog, text, '30rem');
  }
  async askRetry() {
    const { RetryDialog } = await import('./retry-dialog/retry-dialog');
    return this.result<'continue' | 'fresh'>(RetryDialog, null, '30rem');
  }

  private open<C>(type: Type<C>, data: unknown, width: string) {
    return this.dialog.open<unknown, unknown, C>(type, {
      data,
      width,
      maxWidth: '94vw',
      panelClass: 'sheet',
      backdropClass: 'scrim',
      ariaModal: true,
    });
  }
  private result<R>(type: Type<unknown>, data: unknown, width: string): Promise<R | undefined> {
    return new Promise((done) =>
      this.open(type, data, width).closed.subscribe((r) => done(r as R | undefined)),
    );
  }
}
