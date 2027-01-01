import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { PlanProblem } from '../../../../../shared/plan';
import { PlanItem } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Check } from '../check/check';
import { Face } from '../face/face';
import { Icon } from '../icon/icon';
import { ListEditor } from '../list-editor/list-editor';
import { Option, Select } from '../select/select';

/** 拆解方案里的一个任务，可以直接改 */
@Component({
  selector: 'q-plan-item',
  imports: [Check, Face, Icon, ListEditor, Select],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'card block p-3.5' },
  templateUrl: './plan-item.html',
})
export class PlanItemEditor {
  readonly item = input.required<PlanItem>();
  readonly index = input.required<number>();
  readonly others = input.required<{ id: string; label: string }[]>();
  readonly crew = input.required<Option[]>();
  readonly problems = input.required<PlanProblem[]>();
  readonly removable = input(true);
  readonly edited = output<Partial<PlanItem>>();
  readonly removed = output<void>();

  protected readonly z = zh;
  protected readonly t = zh.newTask;
  protected readonly wb = inject(Workbench);
  protected readonly uid = computed(() => `plan-${this.item().id}`);
  protected readonly hows = [
    { value: 'command', label: zh.newTask.byCommand },
    { value: 'manual', label: zh.newTask.byEye },
  ];
  /** 切换时两边填过的内容都留着，以选中的为准 */
  private readonly picked = signal<string | null>(null);
  protected readonly how = computed(
    () => this.picked() ?? (this.item().manual && !this.item().verify ? 'manual' : 'command'),
  );
  private kept = '';
  protected pick(how: string) {
    if (how === this.how()) return;
    const { verify, manual } = this.item();
    const next = this.kept;
    this.kept = how === 'manual' ? verify : manual;
    this.picked.set(how);
    this.edited.emit(
      how === 'manual' ? { verify: '', manual: next } : { verify: next, manual: '' },
    );
  }
  protected paths(text: string) {
    this.edited.emit({ scope: text.split(/[,，、\s]+/).filter(Boolean) });
  }
  protected wait(id: string, on: boolean) {
    const deps = this.item().deps.filter((d) => d !== id);
    this.edited.emit({ deps: on ? [...deps, id] : deps });
  }
}
