import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { COLORS, makeAgent } from '../../core/agents';
import { DraftSection, EngineId, GroupDraft, Role, STAGES } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Check } from '../../ui/check/check';
import { Select } from '../../ui/select/select';
import { Face } from '../../ui/face/face';
import { Icon, IconName } from '../../ui/icon/icon';
import { ListEditor } from '../../ui/list-editor/list-editor';
import { Ui } from '../../ui/ui';

@Component({
  selector: 'q-group-dialog',
  imports: [Check, Face, Icon, ListEditor, Select],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class:
      'block max-h-[90vh] overflow-y-auto rounded-2xl border border-edge bg-[#1f1f1f] p-6 shadow-2xl shadow-black/60',
  },
  styleUrl: './group-dialog.css',
  templateUrl: './group-dialog.html',
})
export class GroupDialog {
  protected readonly z = zh;
  protected readonly t = zh.group;
  protected readonly wb = inject(Workbench);
  protected readonly ref = inject(DialogRef);
  private readonly ui = inject(Ui);
  private readonly router = inject(Router);
  private readonly data = inject<{ groupId?: string }>(DIALOG_DATA);

  protected readonly editing = !!this.data.groupId;
  protected readonly stages = STAGES;
  protected readonly roles = (
    ['explorer', 'builder', 'tester', 'reviewer', 'recorder', 'triage'] as const
  ).map((value) => ({ value, label: zh.role[value] }));
  protected readonly projects = computed(() =>
    this.wb.state().projects.map((p) => ({ value: p.id, label: p.name })),
  );
  protected readonly engines = computed(() =>
    this.wb.state().engines.map((e) => ({ value: e.id, label: e.name })),
  );
  protected readonly cells: { id: DraftSection; icon: IconName; label: string }[] = [
    { id: 'goal', icon: 'target', label: this.t.goal },
    { id: 'roles', icon: 'people', label: this.t.roles },
    { id: 'flow', icon: 'branch', label: this.t.flow },
    { id: 'checks', icon: 'approve', label: this.t.checks },
    { id: 'limits', icon: 'lock', label: this.t.limits },
    { id: 'knowledge', icon: 'book', label: this.t.knowledge },
  ];
  protected readonly prompt = signal('');
  protected readonly busy = signal(false);
  protected readonly tried = signal(false);
  protected readonly latest = signal<DraftSection | null>(null);
  protected readonly shown = signal(
    new Set<DraftSection>(this.editing ? this.cells.map((c) => c.id) : []),
  );
  protected readonly draft = signal<GroupDraft | null>(this.load());
  protected readonly lead = computed(() => this.wb.agent(this.draft()?.leadId ?? ''));
  protected readonly valid = computed(() => {
    const d = this.draft();
    return !!d && !!d.name.trim() && !!d.goal.trim() && d.members.length > 0;
  });
  protected readonly heading = computed(() =>
    this.editing
      ? this.t.edit
      : this.busy()
        ? this.t.building
        : this.draft()
          ? this.t.ready
          : this.t.create,
  );

  private load(): GroupDraft | null {
    const g = this.wb.group(this.data.groupId ?? null);
    if (!g) return null;
    const members = this.wb.members(g.id).filter((a) => a.id !== g.leadId);
    return {
      ...g,
      members: members.map(({ id, name, role, engine, shape, color }) => ({
        id,
        name,
        role,
        engine,
        shape,
        color,
      })),
    };
  }

  constructor() {
    if (!this.editing && this.wb.mode === 'live') void this.generate();
  }

  protected async generate(e?: Event) {
    e?.preventDefault();
    const text = this.prompt().trim();
    if ((e && !text) || this.busy()) return;
    this.draft.set(null);
    this.shown.set(new Set());
    this.busy.set(true);
    await this.wb.draftGroup(text, (section, draft) => {
      if (!this.draft()) this.draft.set(draft);
      this.latest.set(section);
      this.shown.update((x) => new Set(x).add(section));
    });
    this.busy.set(false);
  }

  protected set(p: Partial<GroupDraft>) {
    this.draft.update((d) => d && { ...d, ...p });
  }
  protected engineOf(i: number, engine: EngineId) {
    this.set({ members: this.draft()!.members.map((m, n) => (n === i ? { ...m, engine } : m)) });
  }
  protected dropMember(i: number) {
    this.set({ members: this.draft()!.members.filter((_, n) => n !== i) });
  }
  protected addMember(role: Role) {
    const same = this.draft()!.members.filter((m) => m.role === role).length;
    const { shape, color: own, engine } = makeAgent({ id: '', name: '', role });
    const color = same ? COLORS[(COLORS.indexOf(own) + same * 3) % COLORS.length] : own;
    this.set({
      members: [
        ...this.draft()!.members,
        {
          id: null,
          name: `${zh.role[role]}${same ? ' ' + (same + 1) : ''}`,
          role,
          engine,
          shape,
          color,
        },
      ],
    });
  }

  protected async save() {
    this.tried.set(true);
    if (!this.valid()) return;
    const id = await this.wb.saveGroup(this.draft()!);
    if (!id) return;
    this.ui.toast(this.editing ? zh.common.saved : this.t.created(this.draft()!.name));
    this.ref.close();
    if (!this.editing) this.router.navigate(['/groups', id]);
  }
}
