import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Translator } from '../src/engines/agy.ts';
import type { RunHooks } from '../src/engines/engine.ts';

/** 消息取自 agy 1.6.7 的真实记录，只删减了无关字段 */
function play(updates: object[]) {
  const out: string[] = [];
  const push =
    (kind: string) =>
    (...a: unknown[]) =>
      void out.push(
        [kind, ...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))].join(' '),
      );
  const hooks = {
    started: push('started'),
    acked: push('acked'),
    log: push('log'),
    say: (text: string) => push('say')(text),
    steps: push('steps'),
    usage: push('usage'),
  } as unknown as RunHooks;
  const t = new Translator('/wt', hooks);
  updates.forEach((u) => t.receive(u));
  t.flush();
  return out;
}
const say = (messageId: string, text: string) => ({
  sessionUpdate: 'agent_message_chunk',
  messageId,
  content: { type: 'text', text },
});
const run = (id: string, status: string, output?: string) => ({
  sessionUpdate:
    status === 'in_progress' || status === 'pending' ? 'tool_call' : 'tool_call_update',
  toolCallId: id,
  name: 'run_command',
  kind: 'execute',
  title: 'npm test',
  status,
  rawInput: { CommandLine: 'npm test' },
  ...(output === undefined ? {} : { rawOutput: { output } }),
});

test('agy：启动阶段的消息不算开始，出现思考或动作才算', () => {
  assert.deepEqual(
    play([
      { sessionUpdate: 'available_commands_update' },
      { sessionUpdate: 'usage_update', used: 0 },
    ]),
    [],
  );
  assert.deepEqual(
    play([
      { sessionUpdate: 'agent_thought_chunk', content: {} },
      { sessionUpdate: 'agent_thought_chunk', content: {} },
    ]),
    ['started', 'acked'],
  );
});

test('agy：分段发来的话合成一段，遇到动作或换段就交出去', () => {
  const out = play([say('1', '先看'), say('1', '代码。'), say('2', '\n\n改好了。')]);
  assert.deepEqual(out.slice(2), ['say 先看代码。', 'say 改好了。']);
});

test('agy：命令只记一次，输出去掉包装，失败带退出码', () => {
  const ok = play([
    run('a', 'in_progress'),
    run('a', 'completed', 'Command exited with code 0.\n\nCommand output:\n\r\n✔ add\r\n'),
  ]);
  assert.deepEqual(ok.slice(2), ['log cmd npm test', 'log info ✔ add']);
  const bad = play([
    run('b', 'in_progress'),
    run('b', 'completed', 'Command exited with code 1.\n\nCommand output:\n没有这个文件\n'),
  ]);
  assert.deepEqual(bad.slice(2), ['log cmd npm test', 'log warn 退出码 1\n没有这个文件']);
});

test('agy：被驳回的命令写明没有执行', () => {
  const out = play([
    run('c', 'pending'),
    run(
      'c',
      'failed',
      'permission check failed for command "npm test": user denied permission to run command',
    ),
  ]);
  assert.deepEqual(out.slice(2), ['log cmd npm test', 'log warn 命令没有获得批准，未执行']);
});

test('agy：步骤、改文件和用量', () => {
  const steps = {
    steps: [
      { status: 'done', title: '读代码' },
      { status: 'in_progress', title: '修改' },
    ],
  };
  const edit = {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'e',
    name: 'edit_file',
    kind: 'edit',
    title: 'File src/a.js',
    locations: [{ path: '/wt/src/a.js' }],
  };
  const out = play([
    {
      sessionUpdate: 'tool_call',
      toolCallId: 's',
      name: 'update_steps',
      kind: 'other',
      status: 'in_progress',
      rawInput: steps,
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 's',
      name: 'update_steps',
      kind: 'other',
      status: 'completed',
      rawInput: steps,
    },
    { ...edit, status: 'in_progress' },
    { ...edit, status: 'completed' },
    { ...edit, toolCallId: 'f', status: 'failed' },
    { sessionUpdate: 'usage_update', _meta: { antigravity: { turnUsage: { totalTokens: 321 } } } },
  ]);
  assert.deepEqual(out.slice(2), [
    'steps [{"label":"读代码","done":true},{"label":"修改","done":false}]',
    'log ok 修改 src/a.js',
    'log warn 未能修改 src/a.js',
    'usage 321',
  ]);
});
