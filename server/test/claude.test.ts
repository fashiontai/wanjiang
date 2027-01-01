import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Permission } from '../../shared/model.ts';
import { Gate, Translator } from '../src/engines/claude.ts';
import type { RunHooks } from '../src/engines/engine.ts';

const home = mkdtempSync(join(tmpdir(), 'qj-claude-'));
const cwd = join(home, 'worktrees/n-1');
mkdirSync(cwd, { recursive: true });
writeFileSync(join(home, 'token'), 'x');
symlinkSync(home, join(cwd, 'up'));
const gate = (isolated: boolean, permission: Permission = 'write') => {
  const g = new Gate({ cwd, home, permission }, isolated);
  return (tool: string, args: Record<string, unknown>) => g.judge(tool, args)[0];
};

test('Claude：只能改自己的工作树，绕路也不行', () => {
  const judge = gate(false);
  assert.equal(judge('Edit', { file_path: join(cwd, 'src/new.js') }), 'pass');
  for (const file_path of ['/etc/x', join(cwd, '../n-2/a'), join(cwd, 'up/a'), join(cwd, '.git')])
    assert.equal(judge('Write', { file_path }), 'deny', file_path);
  assert.equal(gate(true, 'read')('Edit', { file_path: join(cwd, 'a') }), 'deny');
});

test('Claude：读不到访问令牌和凭证，包括通过软链接', () => {
  const judge = gate(false);
  for (const file_path of [join(home, 'token'), join(cwd, 'up/token'), join(homedir(), '.ssh/id')])
    assert.equal(judge('Read', { file_path }), 'deny', file_path);
  assert.equal(judge('Grep', { path: home }), 'deny');
  assert.equal(judge('Grep', {}), 'pass');
});

test('Claude：提交和推送一律不许，没有沙箱时不自动放行命令', () => {
  for (const command of ['git commit -am x', 'cd a && git push', 'git -C . -c a=b push origin'])
    assert.equal(gate(true)('Bash', { command }), 'deny', command);
  assert.equal(gate(true)('Bash', { command: 'git status && git log' }), 'allow');
  assert.equal(gate(true)('Bash', { command: 'npm install ms' }), 'ask');
  assert.equal(gate(false)('Bash', { command: 'npm test' }), 'pass');
  assert.equal(gate(true, 'ask')('Bash', { command: 'npm test' }), 'ask');
});

/** 消息形状取自 Claude Code 2.1.358 的真实输出，只保留用到的字段 */
function play(messages: object[], before = (_: Translator) => {}) {
  const out: string[] = [];
  const push =
    (kind: string) =>
    (...a: unknown[]) =>
      void out.push(
        [kind, ...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))].join(' '),
      );
  const names = ['session', 'started', 'acked', 'log', 'say', 'steps', 'usage'];
  const hooks = Object.fromEntries(
    names.map((n) => [n, n === 'say' ? (t: string) => push(n)(t) : push(n)]),
  ) as unknown as RunHooks;
  const t = new Translator('/wt', hooks);
  before(t);
  messages.forEach((m) => t.receive({ parent_tool_use_id: null, ...m } as unknown as SDKMessage));
  return { out, last: t.last };
}
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 };
const says = (content: object, id = 'm1', more = {}) => ({
  type: 'assistant',
  message: { id, usage, content: [content] },
  ...more,
});
const call = (id: string, name: string, input: object) =>
  says({ type: 'tool_use', id, name, input });
const reply = (id: string, content: string, is_error = false, raw?: object) => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] },
  tool_use_result: raw,
});
const logs = (out: string[]) => out.filter((l) => /^(log|steps|say)/.test(l));

test('Claude：会话、开始、受理各报一次，用量不重复累加', () => {
  const { out, last } = play([
    { type: 'system', subtype: 'init', session_id: 's' },
    says({ type: 'text', text: '先看代码' }),
    says({ type: 'text', text: '改好了' }),
    { type: 'result', subtype: 'success', is_error: false, result: '', usage },
  ]);
  assert.deepEqual(out, [
    'session s',
    'started',
    'acked',
    'usage 115',
    'say 先看代码',
    'usage 115',
    'say 改好了',
    'usage 115',
  ]);
  assert.equal(last.status, 'completed');
});

test('Claude：命令、改文件、被拒绝的操作', () => {
  const { out } = play(
    [
      call('a', 'Bash', { command: 'npm test' }),
      reply('a', 'Exit code 1\n少了依赖', true),
      call('b', 'Bash', { command: 'mkdir d' }),
      reply('b', '(Bash completed with no output)'),
      call('c', 'Bash', { command: 'curl x' }),
      reply('c', '使用者没有批准', true),
      call('d', 'Edit', { file_path: '/wt/src/a.js' }),
      reply('d', 'ok'),
      call('e', 'Read', { file_path: '/wt/src/a.js' }),
      reply('e', '内容'),
    ],
    (t) => t.denied('c', '没有获得批准'),
  );
  assert.deepEqual(logs(out), [
    'log cmd npm test',
    'log warn 退出码 1\n少了依赖',
    'log cmd mkdir d',
    'log cmd curl x',
    'log warn 命令未执行：没有获得批准',
    'log ok 修改 src/a.js',
  ]);
});

test('Claude：步骤来自它自己维护的任务清单，子任务的消息不混进来', () => {
  const { out } = play([
    call('a', 'TaskCreate', { subject: '改代码' }),
    reply('a', 'ok', false, { task: { id: '1', subject: '改代码' } }),
    call('b', 'TaskUpdate', { taskId: '1', status: 'completed' }),
    reply('b', 'ok'),
    says({ type: 'text', text: '子任务的话' }, 'm2', { parent_tool_use_id: 'x' }),
  ]);
  assert.deepEqual(logs(out), [
    'steps [{"label":"改代码","done":false}]',
    'steps [{"label":"改代码","done":true}]',
  ]);
});

test('Claude：出错时给出原因，主动停下不算失败', () => {
  const broken = { type: 'result', subtype: 'success', is_error: true, result: '额度用完', usage };
  assert.deepEqual(play([broken]).last, { status: 'failed', error: '额度用完' });
  const stopped = { type: 'result', subtype: 'error_during_execution', errors: ['x'], usage };
  assert.equal(play([stopped], (t) => (t.stopping = true)).last.status, 'interrupted');
});
