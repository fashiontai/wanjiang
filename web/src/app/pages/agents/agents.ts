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
import { COLORS, DEFAULT_MODEL, makeAgent } from '../../core/agents';
import { Agent, EngineId, Permission, Role, Shape } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Chat } from '../../ui/chat/chat';
import { Radios } from '../../ui/radios/radios';
import { Select } from '../../ui/select/select';
import { Face, SHAPES } from '../../ui/face/face';
import { Icon } from '../../ui/icon/icon';
import { Ui } from '../../ui/ui';

/** 下拉里的「手动填写」，不会被保存 */
const TYPE_IN = '\u0000type';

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
  /** 点了「手动填写」，用输入框代替下拉 */
  protected readonly typing = signal(false);
  protected readonly models = computed(() => {
    const f = this.form();
    if (!f) return [];
    const engine = this.wb.engine(f.engine);
    const t = this.t;
    const known = engine.models.map((m) => ({ value: m.id, label: m.name, note: m.note }));
    const odd = f.model !== DEFAULT_MODEL && !engine.models.some((m) => m.id === f.model);
    return [
      { value: DEFAULT_MODEL, label: t.modelDefault, note: t.modelDefaultNote(engine.name) },
      // 以前填过、现在列表里没有的，照实显示，不悄悄换掉
      ...(odd && f.model ? [{ value: f.model, label: t.modelOdd(f.model), note: '' }] : []),
      ...known,
      { value: TYPE_IN, label: t.modelType, note: '' },
    ];
  });
  protected pickModel(model: string) {
    if (model === TYPE_IN) this.typing.set(true);
    else this.set({ model });
  }
  /** 模型名各家不通用，换引擎后回到默认 */
  protected pickEngine(engine: EngineId) {
    this.typing.set(false);
    this.set({ engine, model: DEFAULT_MODEL });
  }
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
        this.typing.set(false);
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
    const id = await this.wb.saveAgent({ ...f, model: f.model.trim() || DEFAULT_MODEL });
    if (!id) return;
    this.ui.toast(this.t.saved(f.name));
    if (this.isNew()) this.router.navigate(['/agents', id]);
  }
}
