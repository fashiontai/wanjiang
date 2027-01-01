import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { answered } from '../../../../../shared/answer';
import { STAGES, Task } from '../../core/model';
import { standing } from '../../core/standing';
import { Workbench } from '../../core/workbench';
import { zh } from '../../core/zh';
import { Face } from '../../ui/face/face';
import { Icon } from '../../ui/icon/icon';
import { LiveTile } from '../../ui/live-tile/live-tile';
import { StateBadge } from '../../ui/state-badge/state-badge';
import { Ui } from '../../ui/ui';

@Component({
  selector: 'q-board',
  imports: [RouterLink, Face, Icon, LiveTile, StateBadge],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './board.css',
  templateUrl: './board.html',
})
export class Board {
  readonly id = input.required<string>();
  protected readonly z = zh;
  protected readonly t = zh.board;
  protected readonly wb = inject(Workbench);
  protected readonly ui = inject(Ui);
  private readonly router = inject(Router);
  private readonly stageEl = viewChild<ElementRef<HTMLElement>>('stage');

  protected readonly group = computed(() => this.wb.group(this.id()));
  protected readonly members = computed(() =>
    this.wb
      .members(this.id())
      .sort((a, b) => Number(b.role === 'lead') - Number(a.role === 'lead')),
  );
  protected readonly tasks = computed(() =>
    this.wb
      .tasksOf(this.id())
      .filter((t) => t.state !== 'cancelled')
      // 确认后的方案由它的任务代表，要你批准或出了问题时才单独出现
      .filter(
        (t) => t.kind !== 'plan' || !(t.stage === 'done' || (t.stage === 'building' && !t.error)),
      ),
  );
  protected readonly running = computed(() =>
    this.tasks().filter((t) => t.state === 'running' || t.state === 'collecting'),
  );
  protected readonly waiting = computed(() => this.wb.pendingOf(this.id()));
  protected readonly deliveries = computed(() =>
    this.waiting().filter((a) => a.kind === 'delivery'),
  );
  protected readonly others = computed(() => this.waiting().filter((a) => a.kind !== 'delivery'));
  protected readonly columns = computed(() =>
    STAGES.map((stage) => {
      // 只给了回答的没有东西要审批，直接放到最后一列
      const tasks = this.tasks().filter((t) => (answered(t) ? 'done' : t.stage) === stage);
      const mixed = stage === 'done' && tasks.some(answered);
      return {
        stage,
        name: mixed ? zh.answer.column : zh.stage[stage],
        // 最后一列里，还没看过的回答排在最前面，其余新的在前
        tasks:
          stage === 'done'
            ? tasks
                .reverse()
                .sort(
                  (a, b) =>
                    Number(b.state === 'waiting') - Number(a.state === 'waiting') ||
                    (b.deliveredAt ?? 0) - (a.deliveredAt ?? 0),
                )
            : tasks,
      };
    }),
  );
  /** 现场优先放验证中的任务，再放开发中的 */
  protected readonly site = computed(() =>
    [...this.running()]
      .sort((a, b) => STAGES.indexOf(b.stage) - STAGES.indexOf(a.stage))
      .slice(0, 4),
  );
  protected readonly approved = signal(false);

  private readonly layout = computed(() =>
    this.columns()
      .map((c) => c.tasks.map((t) => t.id).join())
      .join('|'),
  );
  private before = new Map<string, DOMRect>();

  constructor() {
    effect(() => {
      if (!this.group()) this.router.navigateByUrl('/');
    });
    // 组件的 effect 在自己的模板更新之前执行，此时量到的是移动前的位置
    effect(() => {
      this.layout();
      this.before = this.measure();
    });
    afterRenderEffect(() => {
      this.layout();
      this.fly();
    });
  }

  private cards() {
    return [...(this.stageEl()?.nativeElement.querySelectorAll<HTMLElement>('[data-task]') ?? [])];
  }
  private measure() {
    return new Map(this.cards().map((el) => [el.dataset['task']!, el.getBoundingClientRect()]));
  }

  /** 卡片跨列时用副本飞过去，避免被列的滚动区域裁掉 */
  private fly() {
    if (!this.before.size || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const stage = this.stageEl()!.nativeElement;
    const origin = stage.getBoundingClientRect();
    for (const el of this.cards()) {
      const old = this.before.get(el.dataset['task']!);
      const now = el.getBoundingClientRect();
      if (!old) {
        el.animate([{ opacity: 0, transform: 'translateY(8px)' }, {}], {
          duration: 300,
          easing: 'ease-out',
        });
        continue;
      }
      const dx = old.left - now.left;
      const dy = old.top - now.top;
      if (Math.abs(dx) < 2) {
        if (Math.abs(dy) > 1)
          el.animate([{ transform: `translateY(${dy}px)` }, {}], {
            duration: 260,
            easing: 'ease-out',
          });
        continue;
      }
      const ghost = el.cloneNode(true) as HTMLElement;
      ghost.removeAttribute('data-task');
      ghost.setAttribute('aria-hidden', 'true');
      ghost.inert = true;
      ghost.style.cssText = `position:absolute;margin:0;z-index:20;pointer-events:none;list-style:none;border-radius:.75rem;left:${now.left - origin.left}px;top:${now.top - origin.top}px;width:${now.width}px`;
      stage.append(ghost);
      const timing = { duration: 380, easing: 'cubic-bezier(.35,.1,.25,1)' };
      el.animate([{ opacity: 0 }, { opacity: 0 }], timing);
      ghost
        .animate(
          [
            { transform: `translate(${dx}px,${dy}px)` },
            {
              transform: `translate(${dx * 0.45}px,${dy * 0.45 - 6}px) rotate(2deg)`,
              boxShadow: '0 1.2rem 2rem #000b',
            },
            { transform: 'none' },
          ],
          timing,
        )
        .finished.finally(() => ghost.remove());
    }
  }

  protected readonly answered = answered;
  protected stepNo(t: Task) {
    return Math.min(t.steps.filter((s) => s.done).length + 1, t.steps.length);
  }
  protected blockedBy(t: Task) {
    if (t.planId && this.wb.mode === 'live') return standing(t, this.wb.state().tasks).text;
    const dep = t.deps.find((d) => this.wb.task(d)?.stage !== 'done');
    return dep ? this.t.waitDep(dep) : this.t.next;
  }
  protected async approveAll() {
    const n = await this.ui.approveMany(this.deliveries().map((a) => a.id));
    if (!n) return;
    this.approved.set(true);
    setTimeout(() => this.approved.set(false), 2600);
  }
}
