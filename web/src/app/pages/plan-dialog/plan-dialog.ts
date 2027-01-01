import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Plan, PlanItem } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Select } from '../../ui/select/select';
import { Face } from '../../ui/face/face';
import { Icon } from '../../ui/icon/icon';
import { Sheet } from '../../ui/sheet/sheet';
import { Ui } from '../../ui/ui';

@Component({
  selector: 'q-plan-dialog',
  imports: [Face, Icon, Select, Sheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './plan-dialog.html',
})
export class PlanDialog {
  protected readonly z = zh;
  protected readonly t = zh.newTask;
  protected readonly wb = inject(Workbench);
  protected readonly data = inject<{ goal?: string; groupId?: string; approvalId?: string }>(
    DIALOG_DATA,
  );
  private readonly ref = inject(DialogRef);
  private readonly ui = inject(Ui);
  private readonly router = inject(Router);

  protected readonly goal = signal(this.data.goal ?? '');
  protected readonly groupId = signal(this.data.groupId ?? 'build');
  protected readonly projectId = signal(
    this.wb.group(this.groupId())?.projectId ?? this.wb.state().projects[0].id,
  );
  protected readonly busy = signal(false);
  protected readonly tried = signal(false);
  protected readonly plan = signal<Plan | null>(
    this.wb.state().approvals.find((a) => a.id === this.data.approvalId)?.plan ?? null,
  );
  protected readonly leadName = computed(
    () => this.wb.agent(this.wb.group(this.groupId())?.leadId ?? '')?.name ?? '',
  );
  protected readonly groups = computed(() =>
    this.wb.state().groups.map((g) => ({ value: g.id, label: g.name })),
  );
  protected readonly projects = computed(() =>
    this.wb.state().projects.map((p) => ({ value: p.id, label: p.name })),
  );
  protected readonly crew = computed(() =>
    this.wb
      .members(this.plan()?.groupId ?? '')
      .filter((a) => a.role !== 'lead')
      .map((a) => ({ value: a.id, label: `${a.name} · ${this.wb.engine(a.engine).name}` })),
  );
  /** 每个任务只能等排在它前面的任务，所以不会出现循环依赖 */
  protected readonly deps = computed(() => {
    const items = this.plan()?.items ?? [];
    return items.map((_, i) => [
      { value: '', label: this.t.noDep },
      ...items.slice(0, i).map((o, n) => ({ value: o.id, label: `${n + 1}. ${o.title}` })),
    ]);
  });
  protected readonly valid = computed(
    () => !!this.plan()?.items.every((i) => i.title.trim() && i.acceptance.trim()),
  );

  protected pickGroup(id: string) {
    this.groupId.set(id);
    this.projectId.set(this.wb.group(id)!.projectId);
  }
  protected async draft(e: Event) {
    e.preventDefault();
    if (!this.goal().trim() || this.busy()) return;
    this.busy.set(true);
    this.plan.set(await this.wb.draftPlan(this.goal().trim(), this.groupId(), this.projectId()));
    this.busy.set(false);
  }
  protected edit(i: number, patch: Partial<PlanItem>) {
    this.plan.update(
      (p) => p && { ...p, items: p.items.map((x, n) => (n === i ? { ...x, ...patch } : x)) },
    );
  }
  protected drop(i: number) {
    this.plan.update((p) => {
      if (!p) return p;
      const gone = p.items[i].id;
      return {
        ...p,
        items: p.items
          .filter((_, n) => n !== i)
          .map((x) => ({ ...x, deps: x.deps.filter((d) => d !== gone) })),
      };
    });
  }
  protected add() {
    this.plan.update((p) => {
      if (!p) return p;
      const id = String(Math.max(0, ...p.items.map((x) => Number(x.id))) + 1);
      return {
        ...p,
        items: [
          ...p.items,
          {
            id,
            title: this.t.untitled,
            assigneeId: this.crew()[0]?.value ?? '',
            deps: [],
            acceptance: '',
            scope: 'src',
            risk: 'low',
          },
        ],
      };
    });
  }
  protected hold() {
    this.wb.holdPlan(this.plan()!);
    this.ui.toast(this.t.held);
    this.ref.close();
  }
  protected start() {
    this.tried.set(true);
    if (!this.valid()) return;
    const p = this.plan()!;
    this.wb.submitPlan(p, this.data.approvalId);
    this.ui.toast(this.t.started(p.items.length));
    this.ref.close();
    this.router.navigate(['/groups', p.groupId]);
  }
}
