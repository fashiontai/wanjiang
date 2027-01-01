import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveWorkbench } from './live-workbench';

class FakeSource {
  static all: FakeSource[] = [];
  static readonly CLOSED = 2;
  readyState = 1;
  onopen = () => {};
  onerror = () => {};
  onmessage = (_: { data: string }) => {};
  private beat = () => {};
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSource.all.push(this);
  }
  addEventListener(_: string, fn: () => void) {
    this.beat = fn;
  }
  pulse() {
    this.beat();
  }
  push(seq: number) {
    const event = { type: 'limit.changed', limit: seq, seq, at: 0, taskId: null, agentId: null };
    this.onmessage({ data: JSON.stringify(event) });
  }
  close() {
    this.readyState = 2;
  }
}

const snapshot = (seq: number) => ({
  seq,
  limit: 3,
  projects: [],
  engines: [],
  groups: [],
  agents: [],
  tasks: [],
  approvals: [],
  worktrees: [],
  capabilities: [],
  history: [],
  events: [],
});

describe('真实工作区的连接', () => {
  let wb: LiveWorkbench;
  let reply: () => Promise<Response>;
  const settle = () => vi.advanceTimersByTimeAsync(10);
  const last = () => FakeSource.all.at(-1)!;

  beforeEach(async () => {
    vi.useFakeTimers();
    FakeSource.all = [];
    vi.stubGlobal('EventSource', FakeSource);
    reply = async () => Response.json(snapshot(10));
    vi.stubGlobal(
      'fetch',
      vi.fn(() => reply()),
    );
    TestBed.configureTestingModule({ providers: [LiveWorkbench] });
    wb = TestBed.inject(LiveWorkbench);
    await settle();
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('从快照之后接着收事件，重复的忽略', () => {
    expect(last().url).toBe('/api/events?after=10');
    last().onopen();
    expect(wb.link()).toBe('ready');
    last().push(10);
    expect(wb.state().limit).toBe(3);
    last().push(11);
    expect(wb.state()).toMatchObject({ seq: 11, limit: 11 });
  });

  it('中间缺了事件就重新取完整状态，不在错误的基础上继续', async () => {
    last().onopen();
    reply = async () => Response.json(snapshot(20));
    last().push(13);
    await settle();
    expect(wb.state().seq).toBe(20);
    expect(last().url).toBe('/api/events?after=20');
  });

  it('服务没有报错就消失时，靠心跳发现断线，恢复后自动连上', async () => {
    last().onopen();
    await vi.advanceTimersByTimeAsync(10_000);
    last().pulse();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wb.link()).toBe('ready');
    reply = () => Promise.reject(new TypeError('拒绝连接'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(wb.link()).toBe('offline');
    expect(wb.loaded()).toBe(true);
    reply = async () => Response.json(snapshot(30));
    await vi.advanceTimersByTimeAsync(2500);
    last().onopen();
    expect(wb.link()).toBe('ready');
    expect(wb.state().seq).toBe(30);
  });

  it('没有令牌时说明没有权限，不反复重试', async () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [LiveWorkbench] });
    reply = async () => new Response('', { status: 401 });
    wb = TestBed.inject(LiveWorkbench);
    await settle();
    expect(wb.link()).toBe('denied');
    expect(wb.loaded()).toBe(false);
  });
});
