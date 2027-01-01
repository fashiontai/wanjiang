import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { INTENTS } from '../../core/intents';
import { Task } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Face } from '../../ui/face/face';
import { Icon } from '../../ui/icon/icon';
import { Ui } from '../../ui/ui';

@Component({
  selector: 'q-overview',
  imports: [RouterLink, Face, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './overview.css',
  templateUrl: './overview.html',
})
export class Overview {
  protected readonly z = zh;
  protected readonly t = zh.overview;
  protected readonly wb = inject(Workbench);
  protected readonly ui = inject(Ui);
  protected readonly s = this.wb.state;
  protected readonly live = this.wb.mode === 'live';
  protected readonly intents = INTENTS;
  protected readonly icons = {
    learn: 'book',
    fix: 'pencil',
    feature: 'plus',
    dig: 'search',
  } as const;
  protected readonly leads = computed(
    () => this.s().agents.filter((a) => a.role === 'lead').length,
  );

  protected readonly stats = computed(() => [
    {
      label: this.t.forYou,
      value: this.wb.pending().length,
      tone: this.wb.pending().length ? 'text-brand' : '',
    },
    { label: this.t.running, value: this.wb.running().length, tone: '' },
    { label: this.t.today, value: this.wb.deliveredToday(), tone: '' },
    {
      label: this.t.trouble,
      value: this.wb.troubled().length,
      tone: this.wb.troubled().length ? 'text-bad' : '',
    },
  ]);

  protected readonly bars = computed(() => {
    const values = [...this.s().history, this.wb.deliveredToday()];
    const max = Math.max(...values, 1);
    const now = this.wb.now();
    return values.map((value, i) => {
      const today = i === values.length - 1;
      const d = new Date(now - (values.length - 1 - i) * 86_400_000);
      return {
        value,
        today,
        h: Math.max(3, (value / max) * 66),
        label: today ? this.t.todayLabel : `${d.getMonth() + 1}/${d.getDate()}`,
      };
    });
  });

  protected readonly max = Math.max;
  /** 满 5 个小组后，新建入口移到页头，保持一屏 5 列 */
  protected readonly full = computed(() => this.s().groups.length >= 5);
  /** 每个小组一列，没满时最后一列留给新建小组 */
  protected readonly cols = computed(() => {
    const { groups, agents, projects, tasks } = this.s();
    const used = new Set(groups.map((g) => g.projectId));
    const cols = groups.map((group) => ({
      key: group.id,
      group,
      lead: agents.find((a) => a.id === group.leadId),
      project: projects.find((p) => p.id === group.projectId),
      recent: tasks.filter((t) => t.groupId === group.id && t.state === 'running').reverse(),
    }));
    if (this.full()) return cols;
    return [
      ...cols,
      {
        key: 'new',
        group: undefined,
        lead: agents.find((a) => a.role === 'lead' && !a.groupId),
        project: projects.find((p) => !used.has(p.id)),
        recent: [] as Task[],
      },
    ];
  });

  /** 第 i 列的中心位置，列间距 1.5rem */
  protected center(i: number) {
    return `calc((100% + 1.5rem) * ${(i + 0.5) / this.cols().length} - 0.75rem)`;
  }
  protected doneIn(groupId: string) {
    return this.wb.tasksOf(groupId).filter((t) => t.deliveredAt !== null).length;
  }
}
