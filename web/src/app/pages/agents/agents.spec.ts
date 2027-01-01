import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EngineModel } from '../../core/model';
import { Workbench } from '../../core/workbench';
import { DemoWorkbench } from '../../demo/demo-workbench';
import { LiveWorkbench } from '../../live/live-workbench';
import { AgentsPage } from './agents';

describe('给 Agent 选模型', () => {
  const sent: any[] = [];

  async function open(model: string, models: EngineModel[]) {
    sent.length = 0;
    vi.stubGlobal('EventSource', class {});
    vi.stubGlobal('fetch', (_: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(`${init.body}`));
      return new Promise(() => {});
    });
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        DemoWorkbench,
        LiveWorkbench,
        { provide: Workbench, useExisting: LiveWorkbench },
      ],
    });
    const s = TestBed.inject(DemoWorkbench).state();
    const agent = {
      ...s.agents.find((a) => a.role === 'builder')!,
      engine: 'codex' as const,
      model,
    };
    TestBed.inject(LiveWorkbench).state.set({
      ...s,
      agents: [agent],
      engines: s.engines.map((e) => ({ ...e, models: e.id === 'codex' ? models : [] })),
    });
    const view = TestBed.createComponent(AgentsPage);
    view.componentRef.setInput('id', agent.id);
    await view.whenStable();
    const el: HTMLElement = view.nativeElement;
    const choose = async (id: string, label: string) => {
      el.querySelector<HTMLButtonElement>(`#${id}`)!.click();
      await view.whenStable();
      const all = [...document.querySelectorAll<HTMLElement>('[role=option]')];
      all.find((o) => o.textContent!.includes(label))!.click();
      await view.whenStable();
    };
    const save = async () => {
      [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === '保存')!.click();
      await Promise.resolve();
      return sent.at(-1).agent;
    };
    return { el, view, choose, save, field: () => el.querySelector<HTMLElement>('#a-model')! };
  }
  const SOL = { id: 'gpt-sol', name: 'GPT-Sol', note: 'Everyday work' };
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  it('从引擎给的列表里选，保存的是模型编号', async () => {
    const { choose, save, field } = await open('引擎默认', [SOL]);
    expect(field().textContent).toContain('引擎默认');
    await choose('a-model', 'GPT-Sol');
    expect(await save()).toMatchObject({ engine: 'codex', model: 'gpt-sol' });
  });

  it('以前填的名字不在列表里时照实显示', async () => {
    const { field } = await open('gpt-old', [SOL]);
    expect(field().textContent).toContain('gpt-old（列表里没有）');
  });

  it('换引擎后模型回到默认，读不到列表时可以手填', async () => {
    const { choose, save, field } = await open('gpt-sol', [SOL]);
    await choose('a-engine', 'agy');
    expect(field().tagName).toBe('INPUT');
    expect(await save()).toMatchObject({ engine: 'agy', model: '引擎默认' });
  });

  it('可以改成手动填写，清空就是默认', async () => {
    const { choose, save, field, view } = await open('gpt-sol', [SOL]);
    await choose('a-model', '手动填写');
    const input = field() as HTMLInputElement;
    input.value = ' ';
    input.dispatchEvent(new Event('input'));
    await view.whenStable();
    expect(await save()).toMatchObject({ model: '引擎默认' });
  });
});
