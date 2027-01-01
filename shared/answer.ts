import type { Task } from './model.ts';

/**
 * 做完了但没有改动代码，也就是只给了回答，没有东西要审批。
 * 方案里的任务不算：没有改动就没法并入，要使用者决定怎么办。
 */
export const answered = (t: Task) =>
  t.kind === 'build' &&
  !t.planId &&
  !t.commit &&
  (t.stage === 'done' || (t.stage === 'review' && t.state === 'waiting'));
