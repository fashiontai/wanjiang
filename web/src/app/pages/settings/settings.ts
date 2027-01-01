import { ChangeDetectionStrategy, Component, inject, Injector } from '@angular/core';
import { EngineId, EngineStatus } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { LiveWorkbench } from '../../live/live-workbench';
import { NumberField } from '../../ui/number-field/number-field';
import { Select } from '../../ui/select/select';
import { Ui } from '../../ui/ui';

@Component({
  selector: 'q-settings',
  imports: [NumberField, Select],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block h-full' },
  templateUrl: './settings.html',
})
export class SettingsPage {
  protected readonly z = zh;
  protected readonly t = zh.settings;
  private readonly injector = inject(Injector);
  protected readonly wb = inject(Workbench);
  private readonly ui = inject(Ui);
  protected readonly statuses = (
    ['ready', 'missing', 'signed-out', 'untested-version'] satisfies EngineStatus[]
  ).map((value) => ({
    value,
    label: zh.engineStatus[value],
  }));
  protected readonly live = this.wb.mode === 'live';
  protected bad(status: EngineStatus) {
    return status === 'missing' || status === 'signed-out' || status === 'untested-version';
  }
  protected recheck(id: EngineId) {
    void this.injector.get(LiveWorkbench).checkEngine(id);
  }
  protected used(id: EngineId) {
    return this.wb.state().agents.filter((a) => a.engine === id).length;
  }
  protected command(id: EngineId, command: string) {
    this.wb.setEngine(id, { command });
    this.ui.toast(zh.common.saved);
  }
  protected limit(n: number) {
    this.wb.setLimit(n);
    this.ui.toast(zh.common.saved);
  }
  protected async reset() {
    if (
      !(await this.ui.confirm({
        title: this.t.resetTitle,
        text: this.t.resetText,
        yes: zh.common.reset,
        no: zh.common.cancel,
        danger: true,
      }))
    )
      return;
    this.wb.reset();
    this.ui.toast(zh.common.resetDone);
  }
}
