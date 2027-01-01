import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { starterCrew } from '../../../../../shared/crew';
import { makeAgent } from '../../core/agents';
import { Intent } from '../../core/intents';
import { Workbench } from '../../core/workbench';
import { DemoWorkbench } from '../../demo/demo-workbench';
import { LiveWorkbench } from '../../live/live-workbench';
import { TaskDialog } from './task-dialog';

describe('从首页入口下达任务', () => {
  const sent: { name: string; body: any }[] = [];

  async function open(intent?: Intent) {
    sent.length = 0;
    vi.stubGlobal('EventSource', class {});
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (init?.body) sent.push({ name: url.split('/').at(-1)!, body: JSON.parse(`${init.body}`) });
      return new Promise(() => {});
    });
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        DemoWorkbench,
        LiveWorkbench,
        { provide: Workbench, useExisting: LiveWorkbench },
        { provide: DIALOG_DATA, useValue: { intent } },
        { provide: DialogRef, useValue: { close: vi.fn() } },
      ],
    });
    const s = TestBed.inject(DemoWorkbench).state();
    const groupId = 'default';
    const agents = starterCrew(
      [
        makeAgent({ id: 'lead', name: '主管', role: 'lead', groupId }),
        makeAgent({ id: 'dev-1', name: '开发 1', role: 'builder', groupId }),
      ],
      ['codex', 'agy'],
      { groupId, keep: new Set() },
    );
    TestBed.inject(LiveWorkbench).state.set({
      ...s,
      agents,
      tasks: [],
      projects: s.projects.slice(0, 1),
      engines: s.engines.map((e) => ({ ...e, status: 'ready' as const })),
      groups: [{ ...s.groups[0], id: groupId, leadId: 'lead', projectId: '', crossReview: true }],
    });
    const view = TestBed.createComponent(TaskDialog);
    await view.whenStable();
    const el: HTMLElement = view.nativeElement;
    const submit = async (title?: string) => {
      const input = el.querySelector<HTMLInputElement>('#d-title')!;
      if (title) {
        input.value = title;
        input.dispatchEvent(new Event('input'));
      }
      el.querySelector('form')!.dispatchEvent(new Event('submit'));
      await Promise.resolve();
      return sent.at(-1)!;
    };
    return { el, submit };
  }
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  it('看懂项目：不用填就能开始，交给只读的讲解', async () => {
    const { el, submit } = await open('learn');
    expect(el.textContent).toContain('只读代码');
    expect(el.textContent).not.toContain('验收标准');
    const { name, body } = await submit();
    expect(name).toBe('createTask');
    expect(body.task).toMatchObject({ agentId: 'guide', reviewerId: null, verify: '' });
  });

  it('修问题：交给开发，改完由另一家引擎评审', async () => {
    const { body } = await (await open('fix')).submit('点导出没反应');
    expect(body.task).toMatchObject({ agentId: 'dev-1', reviewerId: 'reviewer' });
  });

  it('加功能：先让主管拆解', async () => {
    const { name, body } = await (await open('feature')).submit('按日期筛选');
    expect(name).toBe('createPlan');
    expect(body.plan).toMatchObject({ goal: '按日期筛选', groupId: 'default' });
  });

  it('查疑难：只读，并写明要给出依据', async () => {
    const { body } = await (await open('dig')).submit('登录偶尔卡住');
    expect(body.task.agentId).toBe('guide');
    expect(body.task.description).toContain('不修改任何文件');
  });

  it('普通入口仍然显示全部设置', async () => {
    const { el } = await open();
    expect(el.textContent).toContain('怎么安排');
    expect(el.textContent).toContain('验收标准');
  });
});
