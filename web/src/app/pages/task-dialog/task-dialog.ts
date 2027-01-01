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
import { Intent, readOnly } from '../../core/intents';
import { zh } from '../../core/zh';
import { LiveWorkbench } from '../../live/live-workbench';
import { ListEditor } from '../../ui/list-editor/list-editor';
import { Radios } from '../../ui/radios/radios';
import { Select } from '../../ui/select/select';
import { Sheet } from '../../ui/sheet/sheet';

/** 真实工作区的下达任务。从首页入口进来时先替使用者选好，只问必须回答的 */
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
  private readonly data = inject<{ goal?: string; groupId?: string; intent?: Intent }>(DIALOG_DATA);

  protected readonly modes = [
    { value: 'agent', label: zh.direct.byAgent },
    { value: 'lead', label: zh.direct.byLead },
  ];
  protected readonly intent = this.data.intent ?? null;
  /** 各个入口自己的说法，没有入口时为 null */
  protected readonly i = this.intent && zh.intent[this.intent];
  protected readonly z = zh;
  protected readonly full = signal(!this.intent);
  protected readonly mode = signal(this.intent === 'feature' ? 'lead' : 'agent');
  protected readonly title = signal(this.data.goal || this.i?.preset || '');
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
        return {
          value: a.id,
          label: `${a.name} · ${e.name}（${zh.engineStatus[e.status]}）`,
          reads: a.permission === 'read',
          ready: e.status === 'ready',
        };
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
  /** 只看代码的交给只读成员，要改代码的交给能改的；引擎可用的优先 */
  private pick() {
    const reads = readOnly(this.intent);
    const score = (a: { reads: boolean; ready: boolean }) =>
      (a.reads === reads ? 2 : 0) + (a.ready ? 1 : 0);
    return [...this.crew()].sort((a, b) => score(b) - score(a))[0]?.value ?? '';
  }
  protected readonly agentId = signal(this.pick());
  /** 这个成员改不了代码，不用填验收、验证和评审 */
  protected readonly reads = computed(
    () =>
      this.mode() === 'agent' &&
      (readOnly(this.intent) || this.wb.agent(this.agentId())?.permission === 'read'),
  );
  /** 收起设置时，用一行话说清替使用者选了什么 */
  protected readonly chosen = computed(() => {
    const t = zh.intent;
    if (this.mode() === 'lead') {
      const lead = this.wb.agent(this.wb.group(this.groupId())?.leadId ?? '');
      if (!lead) return '';
      const e = this.wb.engine(lead.engine);
      return t.to(`${lead.name} · ${e.name}（${zh.engineStatus[e.status]}）`);
    }
    const to = t.to(this.crew().find((a) => a.value === this.agentId())?.label ?? '');
    if (this.reads()) return [to, t.read].join('，');
    const reviewer = this.wb.agent(this.reviewerId());
    return [
      to,
      ...(this.verify().trim() ? [t.check(this.verify().trim())] : []),
      reviewer ? t.review(reviewer.name) : t.noReview,
    ].join('，');
  });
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
    const writer = this.wb.agent(this.agentId())?.permission !== 'read';
    // 只读的入口万一交给了能改代码的成员，要明说不许改
    const noEdit = readOnly(this.intent) && writer ? zh.intent.noEdit : '';
    const description = [this.description().trim(), this.i?.brief, noEdit]
      .filter(Boolean)
      .join('\n\n');
    const what = { description, projectId: this.projectId() };
    const reads = this.reads();
    const id =
      this.mode() === 'lead'
        ? await this.wb.createPlan({ ...what, goal: this.title(), groupId: this.groupId() })
        : await this.wb.createTask({
            ...what,
            title: this.title(),
            acceptance: reads ? [] : this.acceptance(),
            scope: this.scope(),
            agentId: this.agentId(),
            verify: reads ? '' : this.verify().trim(),
            reviewerId: reads ? null : this.reviewerId() || null,
          });
    this.busy.set(false);
    if (!id) return;
    this.ref.close();
    await this.router.navigate(['/tasks', id], { queryParams: { tab: 'log' } });
  }
}
