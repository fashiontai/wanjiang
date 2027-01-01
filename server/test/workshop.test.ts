import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Task } from '../../shared/model.ts';
import type { EngineAdapter, RunHooks, RunInput, RunResult } from '../src/engines/engine.ts';
import { listProcs } from '../src/procs.ts';
import { createApp } from '../src/http.ts';
import { EventStore } from '../src/store.ts';
import { Workshop } from '../src/workshop.ts';
import { makeRepo } from './helpers.ts';

/** 可以一步步操控的引擎替身。只用来测调度，不证明真实引擎的行为。 */
function fake() {
  const runs: {
    input: RunInput;
    hooks: RunHooks;
    end(r?: Partial<RunResult>): void;
    sent: string[];
    /** 运行中追加消息时，引擎接不接得住 */
    hears: boolean;
    closed: boolean;
  }[] = [];
  const adapter: EngineAdapter = {
    usageScope: 'session',
    check: async () => ({ status: 'ready', version: '1', detail: '', capabilities: [] }),
    run: async (input, hooks) => {
      const done = Promise.withResolvers<RunResult>();
      const run = {
        input,
        hooks,
        sent: [] as string[],
        hears: true,
        closed: false,
        end: (r = {}) => done.resolve({ status: 'completed', error: '', ...r }),
      };
      runs.push(run);
      hooks.session(input.sessionId ?? `s-${runs.length}`);
      return {
        result: done.promise,
        send: async (t) => (run.sent.push(t), run.hears),
        interrupt: async () => (done.resolve({ status: 'interrupted', error: '' }), true),
        close: async () => {
          run.closed = true;
          done.resolve({ status: 'failed', error: '进程已退出' });
        },
      };
    },
  };
  return { adapter, runs };
}

async function until<T>(f: () => T | undefined | false | null): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const v = f();
    if (v) return v;
    await sleep(10);
  }
  throw new Error('等了 4 秒也没等到');
}

async function setup() {
  const { repo, root } = await makeRepo();
  const home = mkdtempSync(join(tmpdir(), 'qj-home-'));
  const engine = fake();
  const open = async () => {
    const w = await Workshop.open(await EventStore.open(join(home, 'db')), home, {
      codex: engine.adapter,
    });
    await w.start();
    return w;
  };
  const w = await open();
  const { id: projectId } = await w.addProject(repo, '');
  const create = (title = '修一个问题') =>
    w.createTask({
      title,
      description: '',
      acceptance: ['能用'],
      scope: '',
      agentId: 'dev-1',
      projectId,
    }).id;
  const task = (id: string, from = w): Task => from.state.tasks.find((t) => t.id === id)!;
  return { w, open, home, root, repo, runs: engine.runs, create, task };
}

test('完整一轮：引擎确认后才算运行，结束后由平台提交改动', async () => {
  const { w, runs, create, task } = await setup();
  const id = create();
  const run = await until(() => runs[0]);
  assert.equal(task(id).state, 'queued', '引擎确认前不能显示运行中');
  run.hooks.started();
  run.hooks.acked();
  assert.equal(task(id).state, 'running');
  assert.match(run.input.text, /验收标准：\n- 能用/);
  writeFileSync(join(run.input.cwd, 'a.txt'), '改好了\n');
  run.end();
  await until(() => task(id).stage === 'review');
  assert.equal(task(id).state, 'waiting');
  assert.deepEqual(
    task(id).changes.map((c) => c.path),
    ['a.txt'],
  );
  assert.ok(run.closed);
  await w.shutdown();
});

test('暂停后恢复：续接原会话，期间的消息一并送达', async () => {
  const { w, runs, create, task } = await setup();
  const id = create();
  (await until(() => runs[0])).hooks.started();
  runs[0].hooks.acked();
  await w.pause(id);
  await until(() => task(id).state === 'paused');
  assert.ok(runs[0].closed);
  await w.send(id, '顺便改标题');
  w.resume(id);
  const second = await until(() => runs[1]);
  assert.equal(second.input.sessionId, 's-1');
  assert.match(second.input.text, /顺便改标题/);
  await w.shutdown();
});

test('引擎受理前就被打断：重新发完整任务，不续接空会话', async () => {
  const { w, runs, create, task } = await setup();
  const id = create('很特别的标题');
  (await until(() => runs[0])).hooks.started();
  await w.pause(id);
  await until(() => task(id).state === 'paused');
  w.resume(id);
  const second = await until(() => runs[1]);
  assert.equal(second.input.sessionId, null);
  assert.match(second.input.text, /很特别的标题/);
  await w.shutdown();
});

test('后续消息没被受理就打断：恢复时补发原文', async () => {
  const { w, runs, create, task } = await setup();
  const id = create();
  (await until(() => runs[0])).hooks.started();
  runs[0].hooks.acked();
  runs[0].end();
  await until(() => task(id).stage === 'review');
  await w.send(id, '再加一个测试');
  (await until(() => runs[1])).hooks.started();
  await w.pause(id);
  await until(() => task(id).state === 'paused');
  w.resume(id);
  const third = await until(() => runs[2]);
  assert.equal(third.input.sessionId, 's-1');
  assert.match(third.input.text, /再加一个测试/);
  await w.shutdown();
});

test('引擎没接住的话，这一轮结束后自动接着做，不停在待查看', async () => {
  const { w, runs, create, task } = await setup();
  const id = create();
  (await until(() => runs[0])).hooks.started();
  runs[0].hooks.acked();
  runs[0].hears = false;
  await w.send(id, '改成写说明');
  runs[0].end();
  const second = await until(() => runs[1]);
  assert.match(second.input.text, /改成写说明/);
  assert.equal(task(id).stage, 'building');
  second.hooks.started();
  second.hooks.acked();
  second.end();
  await until(() => task(id).stage === 'review');
  assert.equal(runs.length, 2);
  await w.shutdown();
});

test('危险操作：批准前引擎一直等，暂停时审批自动失效', async () => {
  const { w, runs, create, task } = await setup();
  const id = create();
  (await until(() => runs[0])).hooks.started();
  const first = runs[0].hooks.approve({ title: '执行命令', command: 'rm x', reason: '' });
  assert.equal(task(id).state, 'waiting');
  w.decide(w.state.approvals[0].id, true);
  assert.equal(await first, true);
  assert.equal(task(id).state, 'running');
  const second = runs[0].hooks.approve({ title: '执行命令', command: 'rm y', reason: '' });
  await w.pause(id);
  assert.equal(await second, false);
  assert.equal(w.state.approvals[1].status, 'expired');
  assert.throws(() => w.decide(w.state.approvals[1].id, true), /已经失效/);
  await w.shutdown();
});

test('服务重启：运行中的任务变成已中断，可以恢复，记录不丢', async () => {
  const { w, open, runs, create, task } = await setup();
  const id = create();
  (await until(() => runs[0])).hooks.started();
  runs[0].hooks.acked();
  runs[0].hooks.log('info', '做到一半');
  await w.shutdown();
  const again = await open();
  assert.equal(task(id, again).state, 'interrupted');
  assert.ok(again.state.events.some((e) => e.type === 'log' && e.text === '做到一半'));
  again.resume(id);
  assert.equal((await until(() => runs[1])).input.sessionId, 's-1');
  await again.shutdown();
});

test('服务被强制结束：重启时清掉残留的引擎进程', async () => {
  const { w, open, home, runs, create } = await setup();
  create();
  const orphan = spawn('/bin/sh', ['-c', 'sleep 64; : app-server'], {
    detached: true,
    stdio: 'ignore',
  });
  (await until(() => runs[0])).hooks.process(orphan.pid!);
  assert.equal(readFileSync(join(home, 'pids', String(orphan.pid)), 'utf8'), 'app-server');
  await w.shutdown();
  writeFileSync(join(home, 'pids', String(orphan.pid)), 'app-server');
  // 进程号被别的程序占用时不能误杀
  const stranger = spawn('sleep', ['65'], { detached: true, stdio: 'ignore' });
  writeFileSync(join(home, 'pids', String(stranger.pid)), 'app-server');
  const again = await open();
  await sleep(50);
  assert.equal(stranger.exitCode, null);
  stranger.kill();
  assert.equal(
    (await listProcs()).some((p) => p.pid === orphan.pid && !/defunct/.test(p.command)),
    false,
  );
  await again.shutdown();
});

test('同一个 Agent 一次只做一个任务，其余排队', async () => {
  const { w, runs, create, task } = await setup();
  const a = create('甲');
  const b = create('乙');
  (await until(() => runs[0])).hooks.started();
  await sleep(50);
  assert.equal(runs.length, 1);
  assert.equal(task(b).stage, 'planned');
  runs[0].end();
  await until(() => task(a).stage === 'review');
  await until(() => runs[1]);
  await w.shutdown();
});

test('引擎出错时任务失败并给出原因', async () => {
  const { w, runs, create, task } = await setup();
  const id = create();
  (await until(() => runs[0])).end({ status: 'failed', error: '额度用完' });
  await until(() => task(id).state === 'failed');
  assert.equal(task(id).error, '额度用完');
  await w.shutdown();
});

test('接口：令牌、来源和访问地址都要对，断线后按序号补发', async () => {
  const { w, create } = await setup();
  const app = createApp(w, { token: 't'.repeat(64), port: 4310, web: '/nowhere' });
  const call = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { host: '127.0.0.1:4310', ...headers } });
  const auth = { authorization: `Bearer ${'t'.repeat(64)}` };
  assert.equal((await call('/api/state')).status, 401);
  assert.equal((await call('/api/state', { ...auth, host: 'evil.test:4310' })).status, 403);
  assert.equal((await call('/api/state', { ...auth, origin: 'http://evil.test' })).status, 403);
  assert.equal((await call('/api/state', auth)).status, 200);
  const post = (name: string, body: object) =>
    call(
      `/api/commands/${name}`,
      { ...auth, 'content-type': 'application/json' },
      { method: 'POST', body: JSON.stringify(body) },
    );
  assert.equal((await post('constructor', {})).status, 404);
  const bad = await post('pause', { taskId: 'N-9' });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /找不到任务/);

  create();
  await sleep(100);
  const after = w.state.seq - 3;
  const res = await call('/api/events', { ...auth, 'last-event-id': String(after) });
  const reader = res.body!.getReader();
  let text = '';
  while ((text.match(/^id:/gm) ?? []).length < 3)
    text += new TextDecoder().decode((await reader.read()).value);
  assert.deepEqual([...text.matchAll(/^id: ?(\d+)/gm)].map((m) => Number(m[1])).slice(0, 3), [
    after + 1,
    after + 2,
    after + 3,
  ]);
  await reader.cancel();
  await w.shutdown();
});
