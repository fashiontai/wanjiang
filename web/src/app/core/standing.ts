import { barrier, holdOf } from '../../../../shared/plan';
import { Task } from './model';
import { zh } from './zh';

/** 等的任务里有被取消的，要使用者决定还做不做 */
export const orphaned = (t: Task, tasks: Task[]): string[] => {
  const hold = holdOf(t, tasks);
  if (hold?.why !== 'deps') return [];
  const gone = hold.ids.filter((id) => tasks.find((x) => x.id === id)?.state === 'cancelled');
  return gone.length === hold.ids.length ? gone : [];
};

/** 方案里的任务现在走到哪了，用一句话说 */
export function standing(
  t: Task,
  tasks: Task[],
): { text: string; tone: 'ok' | 'you' | 'bad' | 'dim' } {
  const z = zh.standing;
  if (t.merged) return { text: t.deliveredAt ? z.delivered : z.merged, tone: 'ok' };
  if (t.state === 'cancelled') return { text: zh.state.cancelled, tone: 'dim' };
  if (t.state === 'failed' || t.state === 'interrupted')
    return { text: zh.state[t.state], tone: 'bad' };
  const gone = orphaned(t, tasks);
  if (gone.length) return { text: z.orphaned(gone.join('、')), tone: 'you' };
  const hold = holdOf(t, tasks);
  if (hold) return { text: z.hold[hold.why](hold.ids.join('、')), tone: 'dim' };
  if (t.stage === 'review' && t.state === 'waiting') {
    const why = barrier(t);
    if (why) return { text: z.barrier[why], tone: 'you' };
  }
  const busy = t.state === 'running' && t.activity;
  return { text: busy || zh.state[t.state], tone: t.state === 'waiting' ? 'you' : 'dim' };
}
