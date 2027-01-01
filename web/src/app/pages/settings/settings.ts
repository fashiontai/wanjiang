import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { EngineId, EngineStatus } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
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
  protected readonly wb = inject(Workbench);
  private readonly ui = inject(Ui);
  protected readonly statuses = (Object.keys(zh.engineStatus) as EngineStatus[]).map((value) => ({
    value,
    label: zh.engineStatus[value],
  }));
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
