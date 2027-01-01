import { WorkEvent } from './model';
import { Workbench } from './workbench';
import { zh } from './zh';

export function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h} 小时 ${m} 分`;
  return m ? `${m} 分 ${String(s % 60).padStart(2, '0')} 秒` : `${s} 秒`;
}

export const clock = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });

export type Tone = 'info' | 'cmd' | 'ok' | 'warn' | 'error' | 'mark';

/** 把事件翻译成一行日志；返回 null 表示不在日志里显示 */
export function describe(e: WorkEvent, wb: Workbench): { tone: Tone; text: string } | null {
  const t = zh.event;
  switch (e.type) {
    case 'log':
      return { tone: e.level, text: e.text };
    case 'run.started':
      return { tone: 'mark', text: t.started(e.attempt) };
    case 'run.state':
      return e.state === 'failed' || e.state === 'interrupted'
        ? { tone: 'error', text: e.error ?? t.state(zh.state[e.state]) }
        : { tone: 'info', text: t.state(zh.state[e.state]) };
    case 'task.created':
      return { tone: 'mark', text: t.created };
    case 'task.stage':
      return { tone: 'mark', text: t.stage(zh.stage[e.stage]) };
    case 'task.closed':
      return { tone: 'mark', text: zh.answer.closed };
    case 'task.assigned':
      return { tone: 'info', text: t.assigned(wb.agent(e.assigneeId)?.name ?? '') };
    case 'step.done':
      return { tone: 'ok', text: t.step(e.index + 1) };
    case 'changes':
      return { tone: 'ok', text: t.changes(e.commit, e.files.length) };
    case 'evidence':
      if (e.evidence.run)
        return { tone: e.evidence.ok ? 'ok' : 'warn', text: t.verified(e.evidence.summary) };
      return { tone: 'ok', text: t.evidence(zh.evidence[e.evidence.kind]) };
    case 'approval.requested':
      return { tone: 'warn', text: t.requested(zh.approvalKind[e.approval.kind]) };
    case 'approval.resolved':
      return { tone: 'info', text: t.resolved(zh.approvalStatus[e.status]) };
    case 'worktree.created':
      return { tone: 'info', text: t.worktree(e.worktree.branch, e.worktree.port) };
    default:
      return null;
  }
}
