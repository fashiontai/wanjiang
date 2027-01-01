import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Sheet } from '../sheet/sheet';
import { ConfirmData } from '../ui';

@Component({
  selector: 'q-confirm',
  imports: [Sheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './confirm-dialog.html',
})
export class ConfirmDialog {
  protected readonly d = inject<ConfirmData>(DIALOG_DATA);
  protected readonly ref = inject(DialogRef);
}
