import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { zh } from '../../core/zh';
import { LiveWorkbench } from '../../live/live-workbench';
import { ListEditor } from '../../ui/list-editor/list-editor';
import { Radios } from '../../ui/radios/radios';
import { Select } from '../../ui/select/select';
import { Sheet } from '../../ui/sheet/sheet';

/** 真实工作区的下达任务：直接交给某个 Agent */
@Component({
  selector: 'q-task-dialog',
  imports: [ListEditor, Radios, RouterLink, Select, Sheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './task-dialog.html',
})
export class TaskDialog {
  protected readonly t = zh.direct;
  protected readonly v = zh.verify;
  protected readonly r = zh.review;
  protected readonly wb = inject(LiveWorkbench);
  protected readonly ref = inject(DialogRef);
  private readonly router = inject(Router);
  private readonly data = inject<{ goal?: string; groupId?: string }>(DIALOG_DATA);

  protected readonly modes = [
    { value: 'agent', label: zh.direct.byAgent },
    { value: 'lead', label: zh.direct.byLead },
  ];
  protected readonly mode = signal('agent');
  protected readonly title = signal(this.data.goal ?? '');
  protected readonly description = signal('');
  protected readonly acceptance = signal<string[]>([]);
  protected readonly scope = signal('');
  protected readonly busy = signal(false);

  protected readonly projects = computed(() =>
    this.wb.state().projects.map((p) => ({ value: p.id, label: p.name })),
  );
  protected readonly crew = computed(() =>
    this.wb
      .state()
      .agents.filter((a) => a.role !== 'lead' && a.role !== 'reviewer' && a.groupId)
      .filter((a) => !this.data.groupId || a.groupId === this.data.groupId)
      .map((a) => {
        const e = this.wb.engine(a.engine);
        return { value: a.id, label: `${a.name} · ${e.name}（${zh.engineStatus[e.status]}）` };
      }),
  );
  protected readonly projectId = signal(
    this.wb.group(this.data.groupId ?? null)?.projectId || (this.projects()[0]?.value ?? ''),
  );
  /** 同一个项目多半用同一条命令，先填上次用过的 */
  private readonly lastVerify = computed(
    () =>
      this.wb
        .state()
        .tasks.filter((t) => t.projectId === this.projectId() && t.verify)
        .at(-1)?.verify ?? '',
  );
  protected readonly verify = linkedSignal(() => this.lastVerify());
  protected readonly agentId = signal(this.crew()[0]?.value ?? '');
  protected readonly reviewers = computed(() => this.wb.reviewers(this.agentId()));
  /** 小组开了交叉审查就默认选一位，换一种引擎的优先 */
  private readonly usual = computed(() => {
    const group = this.wb.group(this.wb.agent(this.agentId())?.groupId ?? null);
    return group?.crossReview ? (this.reviewers()[1]?.value ?? '') : '';
  });
  protected readonly reviewerId = linkedSignal(() => this.usual());
  protected readonly groups = computed(() =>
    this.wb.state().groups.map((g) => ({ value: g.id, label: g.name })),
  );
  protected readonly groupId = signal(this.data.groupId ?? this.groups()[0]?.value ?? '');
  protected readonly ready = computed(
    () =>
      !!this.title().trim() &&
      !!this.projectId() &&
      !!(this.mode() === 'lead' ? this.groupId() : this.agentId()) &&
      !this.busy(),
  );

  protected async submit(e: Event) {
    e.preventDefault();
    if (!this.ready()) return;
    this.busy.set(true);
    const what = { description: this.description(), projectId: this.projectId() };
    const id =
      this.mode() === 'lead'
        ? await this.wb.createPlan({ ...what, goal: this.title(), groupId: this.groupId() })
        : await this.wb.createTask({
            ...what,
            title: this.title(),
            acceptance: this.acceptance(),
            scope: this.scope(),
            agentId: this.agentId(),
            verify: this.verify().trim(),
            reviewerId: this.reviewerId() || null,
          });
    this.busy.set(false);
    if (!id) return;
    this.ref.close();
    await this.router.navigate(['/tasks', id], { queryParams: { tab: 'log' } });
  }
}
