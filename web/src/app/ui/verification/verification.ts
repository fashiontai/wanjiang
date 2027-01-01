import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  untracked,
} from '@angular/core';
import { Task } from '../../core/model';
import { zh } from '../../core/zh';
import { LiveWorkbench } from '../../live/live-workbench';
import { Icon } from '../icon/icon';
import { Ui } from '../ui';

/** 真实工作区的验证：命令由平台运行，结果只来自退出码 */
@Component({
  selector: 'q-verification',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  templateUrl: './verification.html',
})
export class Verification {
  readonly task = input.required<Task>();
  protected readonly t = zh.verify;
  protected readonly z = zh;
  protected readonly wb = inject(LiveWorkbench);
  private readonly ui = inject(Ui);

  private readonly saved = computed(() => `${this.task().id}\n${this.task().verify}`);
  // 只跟着保存过的命令变，别的事件刷新任务时不冲掉正在填的内容
  protected readonly command = linkedSignal(() => {
    this.saved();
    return untracked(this.task).verify;
  });
  protected readonly evidence = computed(() =>
    this.task().evidence.find((e) => e.kind === 'test' && e.run),
  );
  /** 平台先后运行的两次：改完之后的在前，开工前的在后 */
  protected readonly runs = computed(() => {
    const { baseline } = this.task();
    const e = this.evidence();
    return [
      ...(e?.run ? [{ id: 'final', title: this.t.final, commit: e.commit, run: e.run }] : []),
      ...(baseline ? [{ id: 'baseline', title: this.t.baseline, commit: '', run: baseline }] : []),
    ];
  });
  protected readonly idle = computed(
    () =>
      ['waiting', 'failed', 'paused', 'interrupted', 'queued'].includes(this.task().state) &&
      !this.wb.pending().some((a) => a.taskId === this.task().id),
  );
  protected readonly done = computed(
    () => this.task().stage === 'review' && this.task().state === 'waiting',
  );
  protected readonly canRun = computed(
    () =>
      !!this.task().verify &&
      !!this.task().commit &&
      (this.done() || (this.task().stage === 'verifying' && this.task().state === 'failed')),
  );

  /** 整个方案的验证：命令由各个任务的拼起来，不能单独改 */
  protected readonly whole = computed(() => this.task().kind === 'plan');
  protected async repair() {
    if (await this.wb.repair(this.task().id)) this.ui.toast(zh.standing.repairing);
  }
  protected async save(e: Event) {
    e.preventDefault();
    if (await this.wb.setVerify(this.task().id, this.command().trim()))
      this.ui.toast(zh.common.saved);
  }
  /** 把失败结果原样交给负责的 Agent，让它接着改 */
  protected sendBack() {
    const { id, assigneeId } = this.task();
    const { command, result, output } = this.evidence()!.run!;
    this.wb.send({ taskId: id, agentId: assigneeId }, this.t.feedback(command, result, output));
    this.ui.toast(this.t.sent);
  }
}
