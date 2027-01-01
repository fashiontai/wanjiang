import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyEvent } from '../core/reducer';
import { DemoWorkbench } from './demo-workbench';

describe('演示引擎', () => {
  let wb: DemoWorkbench;
  const run = (seconds: number) => vi.advanceTimersByTime(seconds * 1000);
  const approvalOf = (taskId: string) => wb.pending().find((a) => a.taskId === taskId)!;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T15:00:00'));
    TestBed.configureTestingModule({ providers: [DemoWorkbench] });
    wb = TestBed.inject(DemoWorkbench);
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  it('没有人批准时，任务跑完也只会停在待审批', () => {
    const before = wb.state().tasks.filter((t) => t.stage === 'done').length;
    run(600);
    expect(wb.state().tasks.filter((t) => t.stage === 'done')).toHaveLength(before);
    expect(wb.task('N-127')).toMatchObject({ stage: 'review', state: 'waiting' });
    expect(wb.missingEvidence(wb.task('N-127')!)).toEqual([]);
  });

  it('证据不全时不能批准，补采后可以', () => {
    const id = approvalOf('N-124').id;
    wb.approve([id]);
    expect(wb.task('N-124')!.stage).toBe('review');
    wb.collectEvidence('N-124');
    expect(wb.task('N-124')!.state).toBe('collecting');
    run(3);
    wb.approve([id]);
    expect(wb.task('N-124')).toMatchObject({ stage: 'done', state: 'finished' });
  });

  it('批量批准排除高风险、证据不全、方案和危险操作', () => {
    const blocked = Object.fromEntries(
      wb.pending().map((a) => [a.taskId ?? 'plan', wb.batchBlocker(a)]),
    );
    expect(blocked).toEqual({
      'N-121': null,
      'N-122': 'risk',
      'N-124': 'evidence',
      'N-163': 'danger',
      plan: 'plan',
    });
  });

  it('代码变化后，旧提交的证据和待审批都失效', () => {
    const a = approvalOf('N-121');
    const s = applyEvent(wb.state(), {
      type: 'changes',
      commit: 'newsha1',
      files: [],
      seq: 999,
      at: 1,
      taskId: 'N-121',
      agentId: null,
    });
    expect(s.approvals.find((x) => x.id === a.id)!.status).toBe('expired');
    expect(s.tasks.find((t) => t.id === 'N-121')!.evidence).toEqual([]);
  });

  it('驳回后带着原因回到开发，并算作新的一次执行', () => {
    wb.reject(approvalOf('N-121').id, '小屏幕上看不全');
    expect(wb.task('N-121')).toMatchObject({ stage: 'building', state: 'running', attempt: 2 });
    expect(wb.eventsOf('N-121').some((e) => e.type === 'chat' && e.text === '小屏幕上看不全')).toBe(
      true,
    );
    run(120);
    expect(wb.task('N-121')!.stage).toBe('review');
    expect(approvalOf('N-121').commit).toBe(wb.task('N-121')!.commit);
  });

  it('暂停先进入过渡状态，确认后才算暂停，恢复后步骤不丢', () => {
    wb.pause('N-128');
    expect(wb.task('N-128')!.state).toBe('pausing');
    run(1);
    expect(wb.task('N-128')!.state).toBe('paused');
    const steps = wb.task('N-128')!.steps;
    const worked = wb.elapsed(wb.task('N-128')!);
    run(60);
    expect(wb.task('N-128')!.steps).toEqual(steps);
    expect(wb.elapsed(wb.task('N-128')!)).toBe(worked);
    wb.resume('N-128');
    run(1);
    expect(wb.task('N-128')!.state).toBe('running');
  });

  it('引擎不可用时直接失败并说明原因，登录后重试可以跑起来', () => {
    wb.retry('N-142', 'continue');
    expect(wb.task('N-142')).toMatchObject({ state: 'failed' });
    expect(wb.task('N-142')!.error).toContain('未登录');
    wb.setEngine('agy', { status: 'ready' });
    wb.retry('N-142', 'continue');
    expect(wb.task('N-142')).toMatchObject({ state: 'running', error: null });
  });

  it('取消后审批失效，工作树保留', () => {
    const id = approvalOf('N-121').id;
    wb.cancel('N-121');
    run(1);
    expect(wb.task('N-121')!.state).toBe('cancelled');
    expect(wb.state().approvals.find((a) => a.id === id)!.status).toBe('expired');
    expect(wb.state().worktrees.some((w) => w.taskId === 'N-121')).toBe(true);
  });

  it('确认方案后才创建任务，有依赖的任务等前一个交付', async () => {
    const count = wb.state().tasks.length;
    const drafting = wb.draftPlan('导出更快', 'clean', 'api');
    await vi.advanceTimersByTimeAsync(1700);
    const plan = await drafting;
    expect(wb.state().tasks).toHaveLength(count);
    wb.submitPlan(plan);
    const added = wb.state().tasks.slice(count);
    expect(added).toHaveLength(3);
    expect(added[1].deps).toEqual([added[0].id]);
    run(300);
    expect(wb.task(added[0].id)!.stage).toBe('review');
    expect(wb.task(added[1].id)!.stage).toBe('planned');
    wb.approve([approvalOf(added[0].id).id]);
    run(2);
    expect(wb.task(added[1].id)!.stage).toBe('building');
  });

  it('驳回危险操作后，命令不会出现在执行日志里', () => {
    const a = approvalOf('N-163');
    wb.reject(a.id, '先别清库');
    run(120);
    expect(wb.eventsOf('N-163').some((e) => e.type === 'log' && e.text === a.command)).toBe(false);
  });
});
