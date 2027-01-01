import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { openHome } from '../src/home.ts';
import { killTree, listProcs } from '../src/procs.ts';
import { EventStore } from '../src/store.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'qj-base-'));

test('同一数据目录只能启动一个，残留的锁会自动清掉', () => {
  const dir = temp();
  const home = openHome(dir);
  assert.throws(() => openHome(dir), /已经在运行/);
  home.release();
  writeFileSync(join(dir, 'server.lock'), '999999');
  const again = openHome(dir);
  assert.equal(again.token, home.token);
  assert.equal(statSync(join(dir, 'token')).mode & 0o777, 0o600);
  again.release();
});

test('事件按顺序保存，重新打开后一条不少', async () => {
  const dir = join(temp(), 'db');
  let store = await EventStore.open(dir);
  const events = Array.from({ length: 50 }, (_, i) => ({
    seq: i + 1,
    at: 1000 + i,
    taskId: i % 2 ? 'N-1' : null,
    agentId: null,
    type: 'log' as const,
    level: 'info' as const,
    text: `第 ${i} 条`,
  }));
  await Promise.all(events.map((e) => store.append(e)));
  await store.close();
  store = await EventStore.open(dir);
  assert.deepEqual(await store.load(), events);
  await store.close();
});

test('结束进程时连同它启动的命令，包括不理会 SIGTERM 的', async () => {
  const p = spawn(
    '/bin/sh',
    ['-c', 'sh -c \'trap "" TERM; sleep 61 & wait; sleep 62\' & sleep 63'],
    { detached: true, stdio: 'ignore' },
  );
  await sleep(300);
  const mine = async () =>
    (await listProcs()).filter((x) => /^sleep 6[123]$/.test(x.command)).length;
  assert.ok((await mine()) >= 2);
  await killTree(p.pid!, 400);
  assert.equal(await mine(), 0);
});
