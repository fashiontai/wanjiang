import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeAgent } from '../../shared/agents.ts';
import { starterCrew } from '../../shared/crew.ts';
import type { EngineId, EngineStatus } from '../../shared/model.ts';
import { builders } from '../../shared/plan.ts';
import type { EngineAdapter } from '../src/engines/engine.ts';
import { EventStore } from '../src/store.ts';
import { Workshop } from '../src/workshop.ts';

const groupId = 'default';
const lead = makeAgent({ id: 'lead', name: '统筹', role: 'lead', groupId });
const dev = makeAgent({ id: 'dev-1', name: '开发 1', role: 'builder', groupId });
const crew = (ready: EngineId[], members = [lead, dev], keep = new Set<string>()) =>
  Object.fromEntries(starterCrew(members, ready, { groupId, keep }).map((a) => [a.name, a.engine]));

test('分配引擎：三家都有就一家一个，审查总是尽量和开发不同', () => {
  assert.deepEqual(crew(['codex', 'claude', 'agy']), {
    统筹: 'codex',
    '开发 1': 'codex',
    '开发 2': 'claude',
    审查: 'agy',
    讲解: 'codex',
  });
  const two = crew(['claude', 'agy']);
  assert.deepEqual([two['开发 1'], two['开发 2'], two['审查']], ['claude', 'claude', 'agy']);
  assert.deepEqual(new Set(Object.values(crew(['agy']))), new Set(['agy']));
});

test('补齐时不动使用者改过的成员，已有的角色不重复加', () => {
  const mine = { ...dev, engine: 'agy' as const };
  const kept = crew(['codex'], [lead, mine], new Set(['dev-1']));
  assert.equal(kept['开发 1'], 'agy');
  const judge = makeAgent({ id: 'x', name: '老王', role: 'reviewer', groupId });
  const names = Object.keys(crew(['codex'], [lead, dev, judge]));
  assert.deepEqual(names, ['统筹', '开发 1', '老王', '开发 2', '讲解']);
});

test('讲解和审查都不会被主管派去写代码', () => {
  const team = starterCrew([lead, dev], ['codex'], { groupId, keep: new Set() });
  assert.deepEqual(
    builders(team, groupId).map((a) => a.name),
    ['开发 1', '开发 2'],
  );
});

test('启动时等引擎都检测完再补齐，只补一次，重启后不再加人', async () => {
  const home = mkdtempSync(join(tmpdir(), 'qj-crew-'));
  const status: Record<string, EngineStatus> = { codex: 'missing', claude: 'missing' };
  const adapter = (id: string): EngineAdapter => ({
    usageScope: 'session',
    check: async () => {
      if (id === 'claude') await new Promise((r) => setTimeout(r, 30));
      return { status: status[id], version: '1', detail: '', capabilities: [] };
    },
    run: () => Promise.reject(new Error('用不到')),
  });
  const open = async () => {
    const w = await Workshop.open(await EventStore.open(join(home, 'db')), home, {
      codex: adapter('codex'),
      claude: adapter('claude'),
    });
    await w.start();
    return w;
  };
  const w = await open();
  assert.equal(w.state.agents.length, 2, '一家都没有时先不分配');
  status['codex'] = status['claude'] = 'ready';
  await Promise.all([w.checkEngine('codex'), w.checkEngine('claude')]);
  const engine = (name: string) => w.state.agents.find((a) => a.name === name)?.engine;
  assert.equal(w.state.agents.length, 5);
  assert.deepEqual([engine('开发 1'), engine('审查')], ['codex', 'claude']);
  assert.equal(w.state.groups[0].crossReview, true);

  w.saveGroup({
    id: 'default',
    name: '开发小组',
    goal: '只留一个',
    projectId: '',
    leadId: 'lead',
    members: [w.state.agents.find((a) => a.id === 'dev-1')!],
    crossReview: false,
    checks: [],
    limits: [],
    knowledge: [],
  });
  await w.shutdown();
  const again = await open();
  const left = again.state.agents.filter((a) => a.groupId === 'default');
  assert.equal(left.length, 2, '使用者移走的人不会自己回来');
  assert.equal(again.state.groups[0].crossReview, false);
  await again.shutdown();
});
