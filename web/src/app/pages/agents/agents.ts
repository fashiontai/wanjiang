import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { COLORS, makeAgent } from '../../core/agents';
import { Agent, Permission, Role, Shape } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Chat } from '../../ui/chat/chat';
import { Radios } from '../../ui/radios/radios';
import { Select } from '../../ui/select/select';
import { Face, SHAPES } from '../../ui/face/face';
import { Icon } from '../../ui/icon/icon';
import { Ui } from '../../ui/ui';

@Component({
  selector: 'q-agents',
  imports: [RouterLink, Chat, Face, Icon, Radios, Select],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block h-full' },
  templateUrl: './agents.html',
})
export class AgentsPage {
  readonly id = input<string>();
  protected readonly z = zh;
  protected readonly t = zh.agents;
  protected readonly wb = inject(Workbench);
  private readonly ui = inject(Ui);
  private readonly router = inject(Router);

  protected readonly permissions = (Object.keys(zh.permission) as Permission[]).map((value) => ({
    value,
    label: zh.permission[value],
  }));
  /** 主管只在小组配置里指定，这里不能把别人改成主管 */
  protected readonly roleOptions = computed(() =>
    (Object.keys(zh.role) as Role[])
      .filter((x) => x !== 'lead' || this.form()?.role === 'lead')
      .map((value) => ({ value, label: zh.role[value] })),
  );
  protected readonly groupOptions = computed(() => [
    { value: '', label: this.t.noGroup },
    ...this.wb.state().groups.map((g) => ({ value: g.id, label: g.name })),
  ]);
  protected readonly engineOptions = computed(() =>
    this.wb
      .state()
      .engines.map((e) => ({ value: e.id, label: `${e.name} · ${zh.engineStatus[e.status]}` })),
  );
  protected readonly shapes = Object.keys(SHAPES) as Shape[];
  protected readonly colors = COLORS;

  protected readonly query = signal('');
  protected readonly view = signal<'config' | 'chat'>('config');
  protected readonly tried = signal(false);
  protected readonly isNew = computed(() => this.id() === 'new');
  protected readonly saved = computed(() => this.wb.agent(this.id() ?? ''));
  protected readonly form = signal<Agent | null>(null);
  protected readonly dirty = computed(
    () => JSON.stringify(this.form()) !== JSON.stringify(this.saved()),
  );

  protected readonly sections = computed(() => {
    const q = this.query().trim().toLowerCase();
    const s = this.wb.state();
    const hit = (a: Agent) =>
      [a.name, a.motto, zh.role[a.role], this.wb.engine(a.engine).name]
        .join(' ')
        .toLowerCase()
        .includes(q);
    return [
      ...s.groups.map((g) => ({ id: g.id as string | null, name: g.name })),
      { id: null, name: this.t.noGroup },
    ]
      .map((g) => ({ ...g, agents: s.agents.filter((a) => a.groupId === g.id && hit(a)) }))
      .filter((g) => g.agents.length);
  });
  /** 已选能力里，当前引擎没有的 */
  protected readonly lacks = computed(() => {
    const f = this.form();
    if (!f) return '';
    return [...f.skills, ...f.mcp]
      .filter(
        (n) =>
          !this.wb
            .state()
            .capabilities.find((c) => c.name === n)
            ?.engines.includes(f.engine),
      )
      .join('、');
  });

  constructor() {
    effect(() => {
      const id = this.id();
      untracked(() => {
        this.tried.set(false);
        this.view.set('config');
        this.form.set(
          id === 'new'
            ? makeAgent({ id: '', name: '', role: 'builder' })
            : (this.wb.agent(id ?? '') ?? null),
        );
      });
    });
  }

  protected caps(kind: 'skill' | 'mcp') {
    return this.wb.state().capabilities.filter((c) => c.kind === kind);
  }
  protected set(p: Partial<Agent>) {
    this.form.update((f) => f && { ...f, ...p });
  }
  protected toggle(key: 'skills' | 'mcp', name: string) {
    const list = this.form()![key];
    this.set({ [key]: list.includes(name) ? list.filter((x) => x !== name) : [...list, name] });
  }
  protected async save() {
    this.tried.set(true);
    const f = this.form()!;
    if (!f.name.trim()) return;
    const id = await this.wb.saveAgent(f);
    if (!id) return;
    this.ui.toast(this.t.saved(f.name));
    if (this.isNew()) this.router.navigate(['/agents', id]);
  }
}
