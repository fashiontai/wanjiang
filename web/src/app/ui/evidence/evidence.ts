import { Dialog } from '@angular/cdk/dialog';
import {
  ChangeDetectionStrategy,
  Component,
  TemplateRef,
  computed,
  inject,
  input,
} from '@angular/core';
import { EvidenceKind, Task } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Icon } from '../icon/icon';
import { Recording } from '../recording/recording';
import { Scene } from '../scene/scene';
import { Sheet } from '../sheet/sheet';

/** 一个任务的全部证据，缺少的会明确列出 */
@Component({
  selector: 'q-evidence',
  imports: [Icon, Recording, Scene, Sheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  templateUrl: './evidence.html',
})
export class EvidenceView {
  readonly task = input.required<Task>();
  protected readonly z = zh;
  protected readonly wb = inject(Workbench);
  private readonly dialog = inject(Dialog);
  protected readonly missing = computed(() => this.wb.missingEvidence(this.task()));
  /** 左边放文字结论，右边放画面 */
  protected readonly sides = computed(() => {
    const media = (k: EvidenceKind) => k === 'shot' || k === 'video';
    const all = this.task().evidence;
    return [all.filter((e) => !media(e.kind)), all.filter((e) => media(e.kind))].filter(
      (s) => s.length,
    );
  });
  protected names(k: EvidenceKind[]) {
    return k.map((x) => zh.evidence[x]).join('、');
  }
  protected zoom(t: TemplateRef<unknown>) {
    this.dialog.open(t, {
      width: '70rem',
      maxWidth: '92vw',
      panelClass: 'sheet',
      backdropClass: 'scrim',
    });
  }
}
