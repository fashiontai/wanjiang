import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { builders, planProblems, turns } from '../../../../../shared/plan';
import { Plan, PlanItem } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Check } from '../../ui/check/check';
import { Select } from '../../ui/select/select';
import { Icon } from '../../ui/icon/icon';
import { PlanItemEditor } from '../../ui/plan-item/plan-item';
import { Sheet } from '../../ui/sheet/sheet';
import { Ui } from '../../ui/ui';

@Component({
  selector: 'q-plan-dialog',
  imports: [Check, Icon, PlanItemEditor, Select, Sheet],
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
  protected readonly plan = signal<Plan | null>(
    this.wb.state().approvals.find((a) => a.id === this.data.approvalId)?.plan ?? null,
  );
  protected readonly leadName = computed(() => {
    const group = this.wb.group(this.plan()?.groupId ?? this.groupId());
    return this.wb.agent(group?.leadId ?? '')?.name ?? '';
  });
  protected readonly groups = computed(() =>
    this.wb.state().groups.map((g) => ({ value: g.id, label: g.name })),
  );
  protected readonly projects = computed(() =>
    this.wb.state().projects.map((p) => ({ value: p.id, label: p.name })),
  );
  protected readonly live = this.wb.mode === 'live';
  protected readonly crew = computed(() =>
    builders(this.wb.state().agents, this.plan()?.groupId ?? '').map((a) => ({
      value: a.id,
      label: `${a.name} · ${this.wb.engine(a.engine).name}`,
    })),
  );
  protected readonly canReview = computed(() =>
    this.wb.state().agents.some((a) => a.role === 'reviewer'),
  );
  protected readonly others = computed(() => {
    const all = (this.plan()?.items ?? []).map((o, n) => ({
      id: o.id,
      label: `${n + 1}. ${o.title}`,
    }));
    return new Map(all.map((me) => [me.id, all.filter((o) => o.id !== me.id)]));
  });
  protected readonly problems = computed(() => {
    const p = this.plan();
    return p ? planProblems(p, this.wb.state()) : [];
  });
  protected readonly valid = computed(() => this.problems().every((p) => p.level !== 'error'));
  protected readonly cost = computed(() => (this.plan() ? turns(this.plan()!) : null));
  /** 想让主管怎么改 */
  protected readonly ask = signal('');

  protected problemsOf(id: string | null) {
    return this.problems().filter((p) => p.itemId === id);
  }
  protected setReview(review: boolean) {
    this.plan.update((p) => p && { ...p, review });
  }
  protected redo() {
    const a = this.wb.state().approvals.find((x) => x.id === this.data.approvalId);
    if (!this.ask().trim() || !a?.taskId) return;
    this.wb.send(
      { taskId: a.taskId, agentId: this.wb.task(a.taskId)!.assigneeId },
      this.ask().trim(),
    );
    this.ui.toast(this.t.redoing(this.leadName()));
    this.ref.close();
    void this.router.navigate(['/tasks', a.taskId], { queryParams: { tab: 'log' } });
  }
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
      let n = p.items.length + 1;
      while (p.items.some((x) => x.id === `T${n}`)) n++;
      const id = `T${n}`;
      return {
        ...p,
        items: [
          ...p.items,
          {
            id,
            title: this.t.untitled,
            assigneeId: this.crew()[0]?.value ?? '',
            deps: [],
            description: '',
            acceptance: [],
            scope: [],
            verify: p.items.at(-1)?.verify ?? '',
            manual: '',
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
  protected async start() {
    if (!this.valid() || this.busy()) return;
    const p = this.plan()!;
    this.busy.set(true);
    const done = await this.wb.submitPlan(p, this.data.approvalId);
    this.busy.set(false);
    if (!done) return;
    this.ui.toast(this.t.started(p.items.length));
    this.ref.close();
    await this.router.navigate(['/groups', p.groupId]);
  }
}
