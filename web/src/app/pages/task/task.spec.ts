import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answered } from '../../../../../shared/answer';
import { Task } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { DemoWorkbench } from '../../demo/demo-workbench';
import { LiveWorkbench } from '../../live/live-workbench';
import { TaskPage } from './task';

describe('任务页：没有改动代码的任务', () => {
  let demo: DemoWorkbench;
  const fetched = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('EventSource', class {});
    fetched.mockReset().mockImplementation(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetched);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        DemoWorkbench,
        LiveWorkbench,
        { provide: Workbench, useExisting: LiveWorkbench },
      ],
    });
    demo = TestBed.inject(DemoWorkbench);
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  async function show(patch: Partial<Task>) {
    const s = demo.state();
    const task: Task = {
      ...s.tasks.find((t) => t.stage === 'review')!,
      commit: null,
      changes: [],
      evidence: [],
      requires: [],
      steps: [],
      acceptance: [],
      state: 'waiting',
      ...patch,
    };
    const base = { at: 0, taskId: task.id, agentId: null };
    const wb = TestBed.inject(LiveWorkbench);
    wb.state.set({
      ...s,
      approvals: [],
      tasks: [task],
      events: [
        { ...base, seq: 1, type: 'turn.input', text: '问题' },
        { ...base, seq: 2, type: 'chat', from: 'agent', text: '上一轮的回答' },
        { ...base, seq: 3, type: 'turn.input', text: '追问' },
        { ...base, seq: 4, type: 'chat', from: 'agent', text: '这是一个示例项目' },
      ],
    });
    const page = TestBed.createComponent(TaskPage);
    page.componentRef.setInput('id', task.id);
    await page.whenStable();
    return page.nativeElement as HTMLElement;
  }
  const button = (el: HTMLElement, name: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === name);

  it('显示回答和「知道了」，不说提交过，也不说待审批', async () => {
    const el = await show({});
    expect(el.textContent).toContain('已答复');
    expect(el.textContent).toContain('这是一个示例项目');
    expect(el.textContent).not.toContain('上一轮的回答');
    expect(el.textContent).not.toContain('改动已由平台提交');
    expect(el.textContent).not.toContain('待审批');
    button(el, '知道了')!.click();
    expect(fetched).toHaveBeenLastCalledWith('/api/commands/acknowledge', expect.anything());
  });

  it('看过之后回答还在，按钮不再出现，也不显示已交付', async () => {
    const el = await show({ stage: 'done', state: 'finished' });
    expect(el.textContent).toContain('这是一个示例项目');
    expect(el.textContent).not.toContain('已交付');
    expect(button(el, '知道了')).toBeUndefined();
  });

  it('有改动时照旧提示提交到了哪个分支', async () => {
    const el = await show({ commit: 'abc1234' });
    expect(el.textContent).toContain('待审批');
    expect(button(el, '知道了')).toBeUndefined();
  });

  it('方案里的任务没有改动时不能直接结束', async () => {
    const el = await show({ planId: 'N-1' });
    expect(el.textContent).toContain('这是一个示例项目');
    expect(button(el, '知道了')).toBeUndefined();
  });

  it('演示数据里没有这种任务', () => {
    expect(demo.state().tasks.filter(answered)).toEqual([]);
  });
});
