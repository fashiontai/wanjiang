import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Agent, Engine, FileChange, Plan, PlanItem, Task } from '../../shared/model.ts';
import { holdOf, ordered, planProblems, strayed, turns } from '../../shared/plan.ts';
import { parsePlan } from '../src/plan.ts';

const agents = [
  { id: 'l', name: '主管', role: 'lead', groupId: 'g', engine: 'codex' },
  { id: 'd', name: '开发', role: 'builder', groupId: 'g', engine: 'codex' },
  { id: 'x', name: '离线', role: 'builder', groupId: 'g', engine: 'agy' },
  { id: 'r', name: '审查', role: 'reviewer', groupId: 'g', engine: 'codex' },
] as Agent[];
const engines = [
  { id: 'codex', name: 'Codex', status: 'ready' },
  { id: 'agy', name: 'agy', status: 'missing' },
] as Engine[];
const item = (id: string, more: Partial<PlanItem> = {}): PlanItem => ({
  id,
  title: id,
  description: '',
  assigneeId: 'd',
  deps: [],
  acceptance: ['a'],
  scope: [`src/${id}`],
  verify: 'npm test',
  manual: '',
  risk: 'low',
  ...more,
});
const plan = (...items: PlanItem[]): Plan => ({
  goal: 'g',
  summary: '',
  groupId: 'g',
  projectId: 'p',
  review: false,
  items,
});
const check = (level: string, ...items: PlanItem[]) =>
  planProblems(plan(...items), { agents, engines })
    .filter((p) => p.level === level)
    .map((p) => `${p.itemId} ${p.text}`);

test('方案检查：缺东西、派错人、互相等待都不能开工', () => {
  assert.deepEqual(check('error', item('a'), item('b', { deps: ['a'] })), []);
  assert.deepEqual(check('error', item('a', { verify: '', manual: '看一眼' })), []);
  const bad = (more: Partial<PlanItem>, want: RegExp) =>
    assert.match(check('error', item('a', more)).join(), want);
  bad({ acceptance: [' '] }, /验收标准/);
  bad({ verify: '' }, /怎么验证/);
  bad({ deps: ['z'] }, /z 不存在/);
  bad({ deps: ['a'] }, /互相等待/);
  bad({ scope: ['../x'] }, /相对路径/);
  for (const assigneeId of ['l', 'r', 'nobody']) bad({ assigneeId }, /做开发的成员/);
  bad({ assigneeId: 'x' }, /agy 现在不可用/);
  assert.match(check('error').join(), /没有任务/);
});

test('方案检查：没有先后又改同一处时提醒', () => {
  const near = { scope: ['./src/a/deep.js'] };
  assert.match(check('warn', item('a'), item('b', near)).join(), /一前一后/);
  assert.deepEqual(check('warn', item('a'), item('b', { ...near, deps: ['a'] })), []);
  assert.deepEqual(check('warn', item('a'), item('ab')), [
    'null 可以同时开工的任务都派给了同一个人，只能一个一个做',
  ]);
});

test('开工条件：等前面的并入；改同一处的不同时做；没写范围就当作会碰到', () => {
  const task = (id: string, more: Partial<Task> = {}) =>
    ({
      id,
      planId: 'P',
      stage: 'planned',
      state: 'queued',
      deps: [],
      scope: [`src/${id}`],
      merged: null,
      ...more,
    }) as Task;
  const a = task('a', { stage: 'building', state: 'running' });
  assert.equal(holdOf(task('b'), [a]), null);
  assert.deepEqual(holdOf(task('b', { deps: ['a'] }), [a]), { why: 'deps', ids: ['a'] });
  assert.equal(holdOf(task('b', { deps: ['a'] }), [{ ...a, merged: 'x' }]), null);
  assert.deepEqual(holdOf(task('b', { scope: ['src'] }), [a]), { why: 'scope', ids: ['a'] });
  assert.deepEqual(holdOf(task('b', { scope: [] }), [a]), { why: 'scope', ids: ['a'] });
  assert.equal(holdOf(task('b', { scope: ['src'] }), [{ ...a, state: 'cancelled' }]), null);
  const files = [{ path: 'src/a/x.js' }, { path: 'README.md' }] as FileChange[];
  assert.deepEqual(strayed(files, ['src/a']), ['README.md']);
  assert.deepEqual(strayed(files, []), []);
});

test('额度范围和先后顺序', () => {
  const p = plan(item('c', { deps: ['b'] }), item('b', { deps: ['a'] }), item('a'));
  assert.deepEqual(turns({ ...p, review: true }), [6, 18]);
  assert.deepEqual(turns(p), [3, 9]);
  assert.deepEqual(turns(plan(item('a', { verify: '', manual: 'x' }))), [1, 1]);
  assert.deepEqual(
    ordered(p.items).map((i) => i.id),
    ['a', 'b', 'c'],
  );
});

test('主管交回的方案：名字换成成员，验证方式二选一', () => {
  const task = { title: '目标', groupId: 'g', projectId: 'p' } as Task;
  const raw = (more: object) =>
    JSON.stringify({ tasks: [{ id: 'T1', title: 't', assignee: '开发', ...more }] });
  const got = parsePlan(raw({ verify: { command: 'npm test', manual: '看' } }), task, agents);
  assert.equal(got.items[0].assigneeId, 'd');
  assert.equal(got.items[0].manual, '');
  assert.throws(() => parsePlan(raw({ assignee: '谁' }), task, agents), /可以派的成员只有/);
  assert.throws(() => parsePlan(raw({ deps: 'T0' }), task, agents), /文字数组/);
  assert.throws(() => parsePlan('拆不了', task, agents), /没有找到/);
});
