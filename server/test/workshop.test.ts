import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { answered } from '../../shared/answer.ts';
import type { Task, WorkEvent } from '../../shared/model.ts';
import type { EngineAdapter, RunHooks, RunInput, RunResult } from '../src/engines/engine.ts';
import { listProcs } from '../src/procs.ts';
import { git } from '../src/git.ts';
import { createApp } from '../src/http.ts';
import { replay } from '../src/seed.ts';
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
  const create = (title = '修一个问题', verify = '', reviewerId: string | null = null) =>
    w.createTask({
      title,
      description: '',
      acceptance: ['能用'],
      scope: '',
      agentId: 'dev-1',
      projectId,
      verify,
      reviewerId,
    }).id;
  const task = (id: string, from = w): Task => from.state.tasks.find((t) => t.id === id)!;
  return { w, open, home, root, repo, projectId, runs: engine.runs, create, task };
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

test('只回答问题、没有改动：看过后结束，不算交付；也可以接着问', async () => {
  const { w, runs, create, task } = await setup();
  const id = create('介绍一下这个项目');
  const first = await until(() => runs[0]);
  first.hooks.started();
  first.hooks.acked();
  assert.throws(() => w.acknowledge(id), /没有要你看的回答/, '还在运行时不能结束');
  first.hooks.say('这是一个示例项目', '这是一个示例项目');
  first.end();
  await until(() => task(id).state === 'waiting');
  assert.ok(answered(task(id)));

  await w.send(id, '再详细一点');
  const second = await until(() => runs[1]);
  second.hooks.started();
  second.hooks.acked();
  second.hooks.say('里面只有一个文件', '里面只有一个文件');
  second.end();
  await until(() => task(id).state === 'waiting');
  w.acknowledge(id);
  const t = task(id);
  assert.equal(t.state, 'finished');
  assert.equal(t.stage, 'done');
  assert.equal(t.deliveredAt, null, '没有改动，不能算进交付');
  assert.throws(() => w.acknowledge(id), /没有要你看的回答/);
  assert.equal(replay(w.state.events).tasks[0].state, 'finished', '重启后仍是结束');
  await w.shutdown();
});

test('仓库里留着以前的同名分支：换个名字接着做，旧分支不动', async () => {
  const { w, repo, runs, create, task } = await setup();
  await git(repo, ['branch', 'wanjiang/n-1']);
  await git(repo, ['branch', 'wanjiang/n-1-2']);
  const old = await git(repo, ['rev-parse', 'wanjiang/n-1']);
  const id = create();
  const run = await until(() => runs[0]);
  run.hooks.started();
  run.hooks.acked();
  writeFileSync(join(run.input.cwd, 'a.txt'), '改好了\n');
  run.end();
  await until(() => task(id).stage === 'review');
  assert.equal(w.state.worktrees[0].branch, 'wanjiang/n-1-3');
  assert.equal(await git(repo, ['rev-parse', 'wanjiang/n-1']), old);
  await w.shutdown();
});

test('有改动的任务不能用「知道了」跳过审批', async () => {
  const { w, runs, create, task } = await setup();
  const id = create();
  const run = await until(() => runs[0]);
  run.hooks.started();
  run.hooks.acked();
  writeFileSync(join(run.input.cwd, 'a.txt'), '改好了\n');
  run.end();
  await until(() => task(id).stage === 'review');
  assert.ok(!answered(task(id)));
  assert.throws(() => w.acknowledge(id), /没有要你看的回答/);
  assert.equal(task(id).state, 'waiting');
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

const logs = (w: Workshop, id: string) =>
  w.state.events.flatMap((e) => (e.type === 'log' && e.taskId === id ? [e.text] : []));

test('初始化命令：先在工作树里跑完，再启动引擎，续接时不重复运行', async () => {
  const { w, repo, projectId, runs, create, task } = await setup();
  w.setProject(projectId, { setup: ' pwd >> ran.log && echo 装好了 ' });
  const id = create();
  const run = await until(() => runs[0]);
  const ran = () => readFileSync(join(run.input.cwd, 'ran.log'), 'utf8').trim().split('\n');
  assert.deepEqual(ran(), [realpathSync(run.input.cwd)]);
  assert.equal(existsSync(join(repo, 'ran.log')), false);
  assert.ok(logs(w, id).some((l) => l === '装好了'));
  // 没被忽略的文件会混进 Agent 的改动，要提醒
  assert.ok(logs(w, id).some((l) => /ran\.log/.test(l) && /一起提交/.test(l)));
  run.hooks.started();
  run.hooks.acked();
  await w.pause(id);
  await until(() => task(id).state === 'paused');
  // Agent 已经动过工作树，改了命令也不能再跑
  w.setProject(projectId, { setup: 'echo 新命令 >> ran.log' });
  w.resume(id);
  await until(() => runs[1]);
  assert.equal(ran().length, 1);
  assert.ok(logs(w, id).some((l) => /从起点重来/.test(l)));
  await w.shutdown();
});

test('初始化命令失败：不启动引擎，说明原因，改好后可以重试', async () => {
  const { w, projectId, runs, create, task } = await setup();
  w.setProject(projectId, { setup: 'echo 连不上仓库 >&2; exit 3' });
  const id = create();
  await until(() => task(id).state === 'failed');
  assert.match(task(id).error!, /退出码 3[\s\S]*连不上仓库/);
  assert.equal(runs.length, 0);
  assert.equal(w.state.worktrees[0].setup, null);
  w.setProject(projectId, { setup: 'no-such-tool-here' });
  w.retry(id, 'continue');
  await until(() => task(id).state === 'failed' && /退出码 127/.test(task(id).error!));
  w.setProject(projectId, { setup: 'true' });
  w.retry(id, 'continue');
  await until(() => runs[0]);
  await w.shutdown();
});

test('初始化过程中可以暂停和取消，命令不残留', async () => {
  const { w, home, projectId, runs, create, task } = await setup();
  w.setProject(projectId, { setup: 'sleep 71 & sleep 72; true' });
  const left = async () =>
    (await listProcs()).filter((p) =>
      /^(sleep 7[12]$|\/bin\/sh -c eval .*sleep 7[12])/.test(p.command),
    ).length;
  const id = create();
  await until(() => task(id).state === 'running');
  await sleep(200);
  assert.ok((await left()) >= 2);
  await w.pause(id);
  await until(() => task(id).state === 'paused');
  assert.equal(await left(), 0);
  w.resume(id);
  await until(() => task(id).state === 'running');
  await w.cancel(id);
  await until(() => task(id).state === 'cancelled');
  assert.equal(await left(), 0);
  assert.equal(runs.length, 0);
  assert.equal(existsSync(join(home, 'worktrees')), true);
  await w.shutdown();
});

test('从起点重来：先清掉 Agent 留下的文件，包括被忽略的，再重新初始化', async () => {
  const { w, repo, projectId, runs, create, task } = await setup();
  writeFileSync(join(repo, '.gitignore'), 'deps/\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-q', '-m', 'ignore']);
  w.setProject(projectId, { setup: '[ ! -e deps ] && mkdir deps && echo 干净 > deps/a' });
  const id = create();
  const run = await until(() => runs[0]);
  assert.equal(
    logs(w, id).some((l) => /一起提交/.test(l)),
    false,
  );
  writeFileSync(join(run.input.cwd, 'deps', 'a'), '被 Agent 改过');
  mkdirSync(join(run.input.cwd, 'deps', 'nested'));
  await git(join(run.input.cwd, 'deps', 'nested'), ['init', '-q']);
  run.end({ status: 'failed', error: '停' });
  await until(() => task(id).state === 'failed');
  w.retry(id, 'fresh');
  const again = await until(() => runs[1]);
  assert.equal(readFileSync(join(again.input.cwd, 'deps', 'a'), 'utf8').trim(), '干净');
  await w.shutdown();
});

test('初始化中途服务被强制结束：重启时清掉残留命令，恢复后重新初始化', async () => {
  const { w, open, home, projectId, runs, create, task } = await setup();
  w.setProject(projectId, { setup: 'true' });
  const id = create();
  await until(() => runs[0]);
  await w.shutdown();
  const orphan = spawn('/bin/sh', ['-c', 'eval "$1"; exit $?', 'wanjiang-script', 'sleep 73'], {
    detached: true,
    stdio: 'ignore',
  });
  writeFileSync(join(home, 'pids', String(orphan.pid)), 'wanjiang-script');
  const again = await open();
  assert.equal(
    (await listProcs()).some((p) => /^(sleep 73$|\/bin\/sh -c eval .*sleep 73)/.test(p.command)),
    false,
  );
  assert.equal(task(id, again).state, 'interrupted');
  await again.shutdown();
});

test('初始化命令只接受一行', async () => {
  const { w, projectId } = await setup();
  assert.throws(() => w.setProject(projectId, { setup: 'a\nb' }), /一行/);
  assert.throws(() => w.setProject('p-none', { setup: 'a' }), /找不到/);
  await w.shutdown();
});

test('遇到不认识的事件时跳过，状态不丢', () => {
  const event = { type: 'from.future', seq: 9, at: 0, taskId: null, agentId: null };
  const s = replay([event as unknown as WorkEvent]);
  assert.equal(s.seq, 9);
  assert.ok(s.engines.length);
});

test('旧记录没有初始化字段：项目当作没填，工作树当作已经开工', () => {
  const at = { seq: 1, at: 0, taskId: null, agentId: null };
  const old = [
    { type: 'task.created', task: { id: 'N-1' }, ...at },
    {
      type: 'agent.saved',
      agent: { id: 'lead', motto: '自动拆任务在第三阶段开放' },
      ...at,
    },
    { type: 'project.saved', project: { id: 'p' }, ...at },
    { type: 'worktree.created', worktree: { id: 'w' }, ...at },
  ] as unknown as WorkEvent[];
  const s = replay(old);
  assert.equal(s.projects[0].setup, '');
  assert.equal(s.worktrees[0].setup, '');
  assert.equal(s.projects[0].fenced, true);
  assert.equal(s.tasks[0].verify, '');
  assert.equal(s.tasks[0].kind, 'build');
  assert.equal(s.agents.find((a) => a.id === 'lead')!.motto, '派活，不写代码');
});

/** 让引擎做完一轮，并在工作树里留下改动 */
async function finish(run: Awaited<ReturnType<typeof setup>>['runs'][number], text: string) {
  run.hooks.started();
  run.hooks.acked();
  writeFileSync(join(run.input.cwd, 'a.txt'), text);
  run.end();
}
const test1 = (k: Task) => k.evidence.find((e) => e.kind === 'test')!;

test('验证：先在原始代码上试跑，改完后由平台在另一个工作树里运行', async () => {
  const { w, repo, runs, create, task } = await setup();
  const id = create('改成好', 'pwd; cat a.txt; grep -q 好 a.txt');
  const run = await until(() => runs[0]);
  // 原本就不通过只记下来，不拦
  assert.equal(task(id).baseline!.code, 1);
  await finish(run, '好\n');
  await until(() => task(id).stage === 'review');
  const e = test1(task(id));
  assert.ok(e.ok);
  assert.equal(e.commit, task(id).commit);
  assert.match(e.run!.output, /n-1-check\n好/);
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), '一\n二\n');
  await w.shutdown();
});

test('验证没通过：自动退回修改，改好后重新验证；两轮还不行就停下等使用者', async () => {
  const { w, runs, create, task } = await setup();
  const id = create('改成好', 'echo 看到了 $(cat a.txt); grep -q 好 a.txt');
  await finish(await until(() => runs[0]), '坏\n');
  const second = await until(() => runs[1]);
  assert.match(second.input.text, /没有通过[\s\S]*看到了 坏/);
  assert.equal(second.input.sessionId, 's-1');
  await finish(second, '好\n');
  await until(() => task(id).stage === 'review');
  assert.ok(test1(task(id)).ok);
  assert.equal(test1(task(id)).commit, task(id).commit);
  // 试跑只做一次
  assert.equal(w.state.events.filter((e) => e.type === 'baseline').length, 1);

  await w.send(id, '再改改');
  assert.equal(task(id).rounds, 0);
  for (const n of [2, 3, 4]) await finish(await until(() => runs[n]), `坏${n}\n`);
  await until(() => task(id).stage === 'review');
  assert.equal(runs.length, 5);
  assert.equal(task(id).rounds, 2);
  assert.equal(test1(task(id)).ok, false);
  await w.shutdown();
});

test('验证命令跑不起来：不开工，改好命令后可以重试', async () => {
  const { w, runs, create, task } = await setup();
  const id = create('x', 'no-such-tool-here');
  await until(() => task(id).state === 'failed');
  assert.match(task(id).error!, /退出码 127[\s\S]*没有开工/);
  assert.equal(runs.length, 0);
  w.setVerify(id, 'true');
  assert.equal(task(id).baseline, null);
  w.retry(id, 'continue');
  await finish(await until(() => runs[0]), '好');
  await until(() => task(id).stage === 'review');
  assert.ok(test1(task(id)).ok);
  assert.throws(() => w.setVerify(id, 'a\nb'), /一行/);
  await w.shutdown();
});

test('验证中暂停：命令停掉；恢复后只接着验证，不再启动引擎', async () => {
  const { w, runs, create, task } = await setup();
  const id = create('x', '[ "$(cat a.txt)" != 好 ] || sleep 74');
  await finish(await until(() => runs[0]), '好');
  const busy = async () => (await listProcs()).some((p) => /^sleep 74$/.test(p.command));
  await until(() => task(id).stage === 'verifying');
  for (let i = 0; i < 100 && !(await busy()); i++) await sleep(20);
  await w.pause(id);
  await until(() => task(id).state === 'paused');
  assert.equal(await busy(), false);
  assert.equal(task(id).evidence.length, 0);
  w.setVerify(id, 'grep -q 好 a.txt');
  w.resume(id);
  await until(() => task(id).stage === 'review');
  assert.ok(test1(task(id)).ok);
  assert.equal(runs.length, 1);
  await w.shutdown();
});

test('验证中服务停止：重启后标为已中断，恢复后接着验证', async () => {
  const { w, open, runs, create, task } = await setup();
  const id = create('x', '[ "$(cat a.txt)" != 好 ] || sleep 75');
  await finish(await until(() => runs[0]), '好');
  await until(() => task(id).stage === 'verifying');
  await sleep(200);
  await w.shutdown();
  const again = await open();
  assert.equal(task(id, again).state, 'interrupted');
  assert.equal(task(id, again).stage, 'verifying');
  again.setVerify(id, 'true');
  again.resume(id);
  await until(() => task(id, again).stage === 'review');
  assert.ok(test1(task(id, again)).ok);
  assert.equal(runs.length, 1);
  await again.shutdown();
});

test('关掉沙箱后，运行 Agent 改过的代码前先问；不同意就是没有验证', async () => {
  const { w, projectId, runs, create, task } = await setup();
  w.setProject(projectId, { fenced: false });
  const id = create('x', 'echo 跑了');
  await finish(await until(() => runs[0]), '好');
  const ask = await until(() => w.state.approvals.find((a) => a.status === 'pending'));
  assert.equal(ask.command, 'echo 跑了');
  // 理由不会转给 Agent，不会让它白跑一轮
  w.decide(ask.id, false, '先不跑');
  await until(() => task(id).stage === 'review');
  assert.equal(runs.length, 1);
  assert.equal(task(id).evidence.length, 0);
  w.verify(id);
  w.decide((await until(() => w.state.approvals.find((a) => a.status === 'pending'))).id, true);
  await until(() => task(id).stage === 'review');
  assert.ok(test1(task(id)).ok);
  assert.equal(test1(task(id)).run!.fenced, false);
  await w.shutdown();
});

test('依赖清单变了：同意后才在 Agent 的代码上重新初始化', async () => {
  const { w, repo, projectId, runs, create, task } = await setup();
  writeFileSync(join(repo, '.gitignore'), 'deps\n');
  writeFileSync(join(repo, 'package.json'), '旧');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-q', '-m', 'deps']);
  w.setProject(projectId, { setup: 'cp package.json deps' });
  const id = create('x', 'cat deps');
  const run = await until(() => runs[0]);
  writeFileSync(join(run.input.cwd, 'package.json'), '新');
  // 在开发目录里改依赖，不影响验证用的那份
  writeFileSync(join(run.input.cwd, 'deps'), '偷偷改过');
  await finish(run, '好');
  const ask = await until(() => w.state.approvals.find((a) => a.status === 'pending'));
  assert.match(ask.detail, /package\.json/);
  w.decide(ask.id, false);
  await until(() => task(id).stage === 'review');
  assert.equal(test1(task(id)).run!.output, '旧');
  w.verify(id);
  w.decide((await until(() => w.state.approvals.find((a) => a.status === 'pending'))).id, true);
  await until(() => task(id).stage === 'review');
  assert.equal(test1(task(id)).run!.output, '新');
  // 已经按新清单装过，不再重复问
  w.verify(id);
  await until(() => task(id).stage === 'review' && test1(task(id)).run!.output === '新');
  assert.equal(w.state.approvals.length, 2);
  await w.shutdown();
});

/** 评审者交回结果。raw 是原文，只用来解析 */
async function answer(run: Awaited<ReturnType<typeof setup>>['runs'][number], findings: object[]) {
  const raw = '```json\n' + JSON.stringify({ checked: ['看了改动'], findings }) + '\n```';
  run.hooks.say(raw, raw);
  run.end();
}
const claim = (command: string, more: object = {}) => ({
  title: '文件里有坏',
  violates: '能用',
  files: [],
  command,
  expected: '没有坏',
  proof: '找到坏',
  ...more,
});
const BAD = '! grep -q 坏 a.txt || { echo 找到坏; exit 1; }';
const withReviewer = async () => {
  const all = await setup();
  const builder = all.w.state.agents.find((a) => a.id === 'dev-1')!;
  const { id } = all.w.saveAgent({ ...builder, id: '', name: '审查 1', role: 'reviewer' });
  return { ...all, reviewer: id };
};
const verdict = (k: Task) => k.evidence.find((e) => e.kind === 'review')!;

test('评审：证实的意见退回修改，同一条命令通过才算改好，再评审新改动', async () => {
  const { w, runs, create, task, reviewer } = await withReviewer();
  const id = create('改文件', '', reviewer);
  const build = await until(() => runs[0]);
  build.hooks.say('我觉得写得很好', '我觉得写得很好');
  await finish(build, '坏\n');
  const look = await until(() => runs[1]);
  assert.match(look.input.cwd, /n-1-check$/);
  assert.equal(look.input.sessionId, null);
  assert.doesNotMatch(look.input.text, /写得很好/);
  const repro = { path: 'repro/check.sh', content: BAD };
  await answer(look, [claim('sh repro/check.sh', { files: [repro] })]);
  const fix = await until(() => runs[2]);
  assert.equal(task(id).findings[0].verdict, 'confirmed');
  assert.equal(fix.input.sessionId, 's-1');
  assert.match(fix.input.text, /F-1[\s\S]*sh repro\/check\.sh/);
  const first = task(id).commit!;
  await finish(fix, '好\n');
  const again = await until(() => runs[3]);
  assert.equal(task(id).findings[0].status, 'fixed');
  assert.match(again.input.text, new RegExp(`git diff ${first} HEAD`));
  await answer(again, []);
  await until(() => task(id).stage === 'review');
  assert.ok(verdict(task(id)).ok);
  // 复现文件不会混进提交
  assert.deepEqual(
    task(id).changes.map((c) => c.path),
    ['a.txt'],
  );
  await w.shutdown();
});

test('评审：复现不了的意见不拦任务', async () => {
  const { w, runs, create, task, reviewer } = await withReviewer();
  const id = create('改文件', '', reviewer);
  await finish(await until(() => runs[0]), '好\n');
  await answer(await until(() => runs[1]), [
    claim(BAD),
    claim('echo 别的错; exit 1'),
    claim('no-such-tool-here'),
    claim('true', { files: [{ path: 'a.txt', content: '坏' }] }),
  ]);
  await until(() => task(id).stage === 'review');
  assert.deepEqual(
    task(id).findings.map((f) => f.verdict),
    ['unproven', 'unproven', 'blocked', 'blocked'],
  );
  assert.ok(verdict(task(id)).ok);
  assert.equal(runs.length, 2);
  await w.shutdown();
});

test('评审缺失不算通过：重交三次仍不合格就停下，可以再评审', async () => {
  const { w, runs, create, task, reviewer } = await withReviewer();
  const id = create('改文件', '', reviewer);
  await finish(await until(() => runs[0]), '好\n');
  for (const n of [1, 2, 3]) {
    const r = await until(() => runs[n]);
    if (n > 1) assert.match(r.input.text, /没法使用/);
    r.hooks.say('没问题', '没问题');
    r.end();
  }
  await until(() => task(id).stage === 'review');
  assert.equal(verdict(task(id)).ok, false);
  assert.match(verdict(task(id)).summary, /评审缺失/);
  w.verify(id);
  await answer(await until(() => runs[4]), []);
  await until(() => task(id).stage === 'review' && verdict(task(id)).ok);
  await w.shutdown();
});

test('开发者有异议就交给使用者：可以忽略，也可以坚持要改', async () => {
  const { w, runs, create, task, reviewer } = await withReviewer();
  const id = create('改文件', '', reviewer);
  await finish(await until(() => runs[0]), '坏\n');
  await answer(await until(() => runs[1]), [claim(BAD), claim(`echo 又; ${BAD}`)]);
  const fix = await until(() => runs[2]);
  const no = '{"disputes":[{"id":"F-1","reason":"本来就该有"},{"id":"F-2","reason":"同上"}]}';
  fix.hooks.started();
  fix.hooks.acked();
  fix.hooks.say(no, no);
  fix.end();
  await until(() => task(id).stage === 'review');
  assert.deepEqual(
    task(id).findings.map((f) => f.status),
    ['disputed', 'disputed'],
  );
  assert.equal(runs.length, 3);
  assert.equal(verdict(task(id)).ok, false);
  assert.throws(() => w.dismiss(id, 'F-1', ' '), /理由/);
  w.dismiss(id, 'F-1', '说得对');
  assert.equal(verdict(task(id)).ok, false);
  w.pursue(id);
  const more = await until(() => runs[3]);
  assert.match(more.input.text, /使用者看过了[\s\S]*F-2/);
  assert.doesNotMatch(more.input.text, /F-1】/);
  await finish(more, '好\n');
  await answer(await until(() => runs[4]), []);
  await until(() => task(id).stage === 'review');
  assert.ok(verdict(task(id)).ok);
  await w.shutdown();
});

test('评审期间使用者说的话留给开发者；重跑时服务停止，恢复后不用重新评审', async () => {
  const { w, open, runs, create, task, reviewer } = await withReviewer();
  const id = create('改文件', '', reviewer);
  await finish(await until(() => runs[0]), '坏\n');
  const look = await until(() => runs[1]);
  await answer(look, [claim(`[ "$QJ_FAST" ] || sleep 76; ${BAD}`)]);
  await until(() => task(id).findings.length);
  await sleep(200);
  await w.shutdown();
  const back = await open();
  assert.equal(task(id, back).state, 'interrupted');
  assert.equal(task(id, back).findings[0].verdict, 'pending');
  process.env['QJ_FAST'] = '1';
  back.resume(id);
  assert.match((await until(() => runs[2])).input.text, /评审发现/);
  assert.equal(task(id, back).reviews.length, 1);
  delete process.env['QJ_FAST'];
  await back.shutdown();

  const other = await withReviewer();
  const k = other.create('改文件', '', other.reviewer);
  await finish(await until(() => other.runs[0]), '好\n');
  const r = await until(() => other.runs[1]);
  await other.w.send(k, '顺便加一句');
  assert.deepEqual(r.sent, []);
  await answer(r, []);
  assert.match((await until(() => other.runs[2])).input.text, /顺便加一句/);
  await other.w.shutdown();
});

/** 引擎在工作树里写一个文件，然后做完 */
async function write(
  run: Awaited<ReturnType<typeof setup>>['runs'][number],
  path: string,
  text = `${path}\n`,
) {
  run.hooks.started();
  run.hooks.acked();
  mkdirSync(dirname(join(run.input.cwd, path)), { recursive: true });
  writeFileSync(join(run.input.cwd, path), text);
  run.end();
}
const planned = (items: object[]) =>
  '```json\n' + JSON.stringify({ summary: '这样拆', tasks: items }) + '\n```';
const part = (id: string, more: object = {}) => ({
  id,
  title: `做 ${id}`,
  description: '说明',
  assignee: '开发 1',
  deps: [],
  acceptance: ['能用'],
  scope: [`src/${id}`],
  verify: { command: 'true' },
  risk: 'low',
  ...more,
});
const planning = async (goal = '做个大功能') => {
  const all = await withReviewer();
  const plan = (from = all.w) =>
    from.state.approvals.find((a) => a.kind === 'plan' && a.status === 'pending');
  const { id } = all.w.createPlan({
    goal,
    description: '细节',
    groupId: 'default',
    projectId: all.projectId,
  });
  const deliver = (run: (typeof all.runs)[number], items: object[]) => {
    run.hooks.started();
    run.hooks.acked();
    const raw = planned(items);
    run.hooks.say(raw, raw);
    run.end();
  };
  return { ...all, id, plan, deliver };
};

test('拆解：主管只读代码，确认前不建任务，确认后按依赖依次并入', async () => {
  const { w, runs, task, id, plan, deliver, projectId } = await planning();
  const lead = await until(() => runs[0]);
  assert.equal(lead.input.permission, 'read');
  assert.match(lead.input.text, /做个大功能[\s\S]*开发 1/);
  assert.doesNotMatch(lead.input.text, /审查 1/);
  deliver(lead, [
    part('B', { deps: ['A'] }),
    part('A'),
    part('C', { verify: { manual: '看文案' } }),
  ]);
  const a = await until(() => plan());
  assert.equal(task(id).stage, 'planned');
  assert.equal(w.state.tasks.length, 1);
  assert.throws(() => w.decide(a.id, true), /打开方案/);

  const edited = structuredClone(a.plan!);
  edited.items[0].title = '改过的标题';
  edited.review = false;
  await w.confirmPlan(a.id, edited);
  const [, first, second, third] = w.state.tasks;
  assert.deepEqual(
    [first, second, third].map((t) => t.title),
    ['做 A', '改过的标题', '做 C'],
  );
  assert.deepEqual(second.deps, [first.id]);
  assert.equal(first.planId, id);
  // 只读的工作树换成了集成分支
  assert.equal(task(id).stage, 'building');
  assert.deepEqual(
    w.state.worktrees.filter((x) => x.taskId === id).map((x) => x.branch),
    ['wanjiang/plan-1'],
  );
  await assert.rejects(w.confirmPlan(a.id, edited), /失效/);

  // 前面的并入后，等它的自动开工；同一个人一次只做一个
  await write(await until(() => runs[1]), 'src/A');
  await until(() => task(first.id).merged);
  assert.equal(task(first.id).stage, 'done');
  assert.equal(task(first.id).deliveredAt, null);
  for (const n of [2, 3]) await write(await until(() => runs[n]), `src/${n}`);
  await until(() => task(second.id).merged);
  // 需要人看的不自动并入
  await until(() => task(third.id).stage === 'review');
  assert.equal(task(third.id).merged, null);
  assert.equal(task(id).stage, 'building');
  w.looked(third.id);
  await until(() => task(id).stage === 'review');
  assert.ok(task(third.id).merged);
  assert.equal(projectId, task(second.id).projectId);
  await w.shutdown();
});

test('拆解：不合格的方案让主管重交，再不行仍给使用者改；交不出来就失败', async () => {
  const { w, runs, task, id, plan, deliver } = await planning();
  deliver(await until(() => runs[0]), [part('A', { assignee: '没这个人' })]);
  const second = await until(() => runs[1]);
  assert.match(second.input.text, /没这个人[\s\S]*开发 1/);
  assert.equal(second.input.sessionId, 's-1');
  deliver(second, [part('A', { deps: ['B'] }), part('B', { deps: ['A'] })]);
  const third = await until(() => runs[2]);
  assert.match(third.input.text, /互相等待/);
  deliver(third, [part('A', { verify: {} })]);
  const a = await until(() => plan());
  await assert.rejects(w.confirmPlan(a.id, a.plan!), /怎么验证/);
  assert.equal(w.state.tasks.length, 1);

  await w.send(id, '拆成一个就行');
  assert.equal(w.state.approvals.find((x) => x.id === a.id)!.status, 'expired');
  const again = await until(() => runs[3]);
  assert.match(again.input.text, /希望这样改[\s\S]*拆成一个就行/);
  deliver(again, [part('A')]);
  const b = await until(() => plan());
  w.decide(b.id, false);
  assert.equal(task(id).state, 'cancelled');
  await until(() => !w.state.worktrees.length);

  const next = w.createPlan({
    goal: 'x',
    description: '',
    groupId: 'default',
    projectId: task(id).projectId,
  });
  for (const n of [4, 5, 6]) {
    const r = await until(() => runs[n]);
    r.hooks.say('没法拆', '没法拆');
    r.end();
  }
  await until(() => task(next.id).state === 'failed');
  assert.match(task(next.id).error!, /没有交回/);
  await w.shutdown();
});

test('拆解：等确认时服务重启，方案还在；拆到一半重启可以恢复', async () => {
  const { w, open, runs, task, id, plan, deliver } = await planning();
  const lead = await until(() => runs[0]);
  lead.hooks.started();
  lead.hooks.acked();
  await w.shutdown();
  const back = await open();
  assert.equal(task(id, back).state, 'interrupted');
  back.resume(id);
  const more = await until(() => runs[1]);
  assert.equal(more.input.sessionId, 's-1');
  assert.match(more.input.text, /继续拆解/);
  deliver(more, [part('A')]);
  await until(() => plan(back));
  await back.shutdown();
  const last = await open();
  assert.equal(task(id, last).state, 'waiting');
  await last.confirmPlan(plan(last)!.id, { ...plan(last)!.plan!, review: true });
  // 每个任务都评审，自动选一位审查成员
  const chosen = last.state.tasks[1].reviewerId;
  assert.equal(last.state.agents.find((a) => a.id === chosen)?.role, 'reviewer');
  await last.shutdown();
});

/** 两个开发成员，直接走到方案确认之后 */
const building = async (items: object[], review = false) => {
  const all = await planning();
  const dev = all.w.state.agents.find((a) => a.id === 'dev-1')!;
  all.w.saveAgent({ ...dev, id: 'dev-2', name: '开发 2' });
  all.deliver(await until(() => all.runs[0]), items);
  const a = await until(() => all.plan());
  const { ids } = await all.w.confirmPlan(a.id, { ...a.plan!, review });
  const of = (id: string) =>
    until(() => all.runs.find((r) => r.input.cwd.endsWith(`/${id.toLowerCase()}`)));
  const last = (id: string) =>
    all.runs.filter((r) => r.input.cwd.endsWith(`/${id.toLowerCase()}`)).at(-1)!;
  const show = (ref: string, path: string) => git(all.repo, ['show', `${ref}:${path}`]);
  const delivery = () =>
    all.w.state.approvals.find((x) => x.kind === 'delivery' && x.status === 'pending');
  return { ...all, ids, of, last, show, delivery };
};
const second = { assignee: '开发 2' };

test('并行：互不冲突的同时做，带着前面的代码接着做，整体验证后才交付', async () => {
  const t = await building([
    part('A', { verify: { command: 'test -f src/A' } }),
    part('B', { ...second, verify: { command: 'test -f src/B' } }),
    part('C', { deps: ['A', 'B'], verify: { command: 'test -f src/A && test -f src/B' } }),
  ]);
  const { w, repo, task, ids, of, id } = t;
  const before = await git(repo, ['rev-parse', 'HEAD']);
  const [a, b] = [await of(ids[0]), await of(ids[1])];
  a.hooks.started();
  b.hooks.started();
  assert.deepEqual([task(ids[0]).state, task(ids[1]).state], ['running', 'running']);
  await Promise.all([write(a, 'src/A'), write(b, 'src/B')]);
  const c = await of(ids[2]);
  // 后面的任务一开始就有前面两个的代码，改动只算自己的
  assert.ok(existsSync(join(c.input.cwd, 'src/A')) && existsSync(join(c.input.cwd, 'src/B')));
  await write(c, 'src/C');
  const ask = await until(() => t.delivery());
  assert.deepEqual(
    task(ids[2]).changes.map((x) => x.path),
    ['src/C'],
  );
  assert.deepEqual(
    task(id).changes.map((x) => x.path),
    ['src/A', 'src/B', 'src/C'],
  );
  assert.ok(test1(task(id)).ok);
  assert.match(task(id).verify, /\( test -f src\/A \) && /);
  assert.equal(task(ids[0]).deliveredAt, null);
  await w.decide(ask.id, true);
  assert.ok(task(ids[0]).deliveredAt);
  assert.equal(task(id).stage, 'done');
  // 成果在集成分支，使用者的分支和文件没动
  assert.equal(await t.show('wanjiang/plan-1', 'src/C'), 'src/C\n');
  assert.equal(await git(repo, ['rev-parse', 'HEAD']), before);
  assert.equal(await git(repo, ['status', '--porcelain']), '');
  await w.shutdown();
});

test('冲突：退回给开发者，标记没清干净再退一次，解决后才并入；没冲突的不重新评审', async () => {
  const t = await building([part('A'), part('B', second), part('C', { deps: ['B'] })], true);
  const { w, runs, task, ids, of, last, show, id } = t;
  const [a, b] = [await of(ids[0]), await of(ids[1])];
  const reviews = (k: string) =>
    runs.filter((r) => r.input.cwd.endsWith(`/${k.toLowerCase()}-check`));
  await write(a, 'a.txt', '一\n甲\n');
  await answer(await until(() => reviews(ids[0])[0]), []);
  await until(() => task(ids[0]).merged);
  await write(b, 'a.txt', '一\n乙\n');
  await answer(await until(() => reviews(ids[1])[0]), []);
  const fix = await until(() => (last(ids[1]) !== b ? last(ids[1]) : null));
  assert.match(fix.input.text, /a\.txt[\s\S]*做 A/);
  assert.match(readFileSync(join(fix.input.cwd, 'a.txt'), 'utf8'), /<<<<<<< /);
  assert.equal(task(ids[1]).merged, null);
  fix.hooks.started();
  fix.hooks.acked();
  fix.end();
  const more = await until(() => (last(ids[1]) !== fix ? last(ids[1]) : null));
  assert.match(more.input.text, /还有冲突标记/);
  await write(more, 'a.txt', '一\n甲和乙\n');
  // 开发者写了新代码，要重新评审
  await answer(await until(() => reviews(ids[1])[1]), []);
  await until(() => task(ids[1]).merged);
  assert.equal(await show('wanjiang/plan-1', 'a.txt'), '一\n甲和乙\n');
  assert.deepEqual(
    task(ids[1]).changes.map((x) => x.path),
    ['a.txt'],
  );
  await write(await of(ids[2]), 'src/C');
  await answer(await until(() => reviews(ids[2])[0]), []);
  await until(() => t.delivery());
  assert.equal(task(id).stage, 'review');
  await w.shutdown();
});

test('并入：别人先并入了就带进来再验证，评审结论继续有效；高风险的等放行', async () => {
  const t = await building(
    [
      part('A', { verify: { command: '! test -f src/B || test -f ok' } }),
      part('B', { ...second, risk: 'high' }),
    ],
    true,
  );
  const { w, runs, task, ids, of, last } = t;
  const [a, b] = [await of(ids[0]), await of(ids[1])];
  const reviews = (k: string) =>
    runs.filter((r) => r.input.cwd.endsWith(`/${k.toLowerCase()}-check`));
  await write(b, 'src/B');
  await answer(await until(() => reviews(ids[1])[0]), []);
  await until(() => task(ids[1]).stage === 'review');
  assert.equal(task(ids[1]).merged, null);
  w.allow(ids[1]);
  await until(() => task(ids[1]).merged);
  // 单独看是好的，和 B 合在一起就不对
  await write(a, 'src/A');
  await answer(await until(() => reviews(ids[0])[0]), []);
  const fix = await until(() => (last(ids[0]) !== a ? last(ids[0]) : null));
  assert.match(fix.input.text, /验证命令，没有通过/);
  await write(fix, 'ok');
  await answer(await until(() => reviews(ids[0])[1]), []);
  await until(() => t.delivery());
  assert.equal(reviews(ids[1]).length, 1);
  await w.shutdown();
});

test('取消前面的任务后，由使用者决定后面的要不要做；驳回交付会接着改', async () => {
  const t = await building([part('A'), part('B', { deps: ['A'] })]);
  const { w, task, ids, of, id } = t;
  (await of(ids[0])).hooks.started();
  await w.cancel(ids[0]);
  await until(() => task(ids[0]).state === 'cancelled');
  await sleep(50);
  assert.equal(task(ids[1]).state, 'queued');
  w.unblock(ids[1]);
  await write(await of(ids[1]), 'src/B');
  const ask = await until(() => t.delivery());
  assert.throws(() => w.decide(ask.id, false), /哪里要改/);
  w.decide(ask.id, false, '名字不好听');
  const extra = w.state.tasks.at(-1)!;
  assert.match(extra.description, /名字不好听/);
  assert.equal(extra.planId, id);
  await write(await of(extra.id), 'src/B', '好听\n');
  const again = await until(() => t.delivery());
  assert.notEqual(again.commit, ask.commit);
  await w.cancel(id);
  assert.equal(task(id).state, 'cancelled');
  assert.equal(await t.show('wanjiang/plan-1', 'src/B'), '好听\n');
  await w.shutdown();
});

test('整体验证没通过不能交付，可以加一个任务修好', async () => {
  const t = await building([
    part('A', { verify: { command: '! test -f src/B' } }),
    part('B', { ...second, verify: { command: 'true' } }),
  ]);
  const { w, task, ids, of, id } = t;
  const [a, b] = [await of(ids[0]), await of(ids[1])];
  await write(a, 'src/A');
  await until(() => task(ids[0]).merged);
  await write(b, 'src/B');
  await until(() => task(id).stage === 'review');
  assert.equal(test1(task(id)).ok, false);
  assert.equal(t.delivery(), undefined);
  w.repair(id, '');
  const extra = await of(w.state.tasks.at(-1)!.id);
  assert.match(extra.input.text, /合在一起之后验证没有通过/);
  rmSync(join(extra.input.cwd, 'src/B'));
  extra.hooks.started();
  extra.hooks.acked();
  extra.end();
  await until(() => t.delivery());
  await w.shutdown();
});

test('并入中途服务停止：恢复后不会重复并入', async () => {
  const t = await building([part('A', { verify: { command: '[ "$QJ_FAST" ] || sleep 77' } })]);
  const { w, open, repo, task, ids, id } = t;
  // 试跑也会等，先放行
  process.env['QJ_FAST'] = '1';
  const a = await t.of(ids[0]);
  delete process.env['QJ_FAST'];
  await write(a, 'src/A');
  await until(() => task(ids[0]).stage === 'verifying');
  await sleep(200);
  await w.shutdown();
  // 合并已经落到分支上，但事件还没记下来就断了
  const back = await open();
  const tree = back.state.worktrees.find((x) => x.taskId === id)!.path;
  await git(tree, ['merge', '-q', '--no-ff', '-m', '并入', 'wanjiang/n-2']);
  const count = () => git(repo, ['rev-list', '--count', 'wanjiang/plan-1']);
  const before = await count();
  assert.equal(task(ids[0], back).state, 'interrupted');
  assert.equal(task(id, back).state, 'queued');
  process.env['QJ_FAST'] = '1';
  back.resume(ids[0]);
  await until(() => back.state.approvals.some((x) => x.kind === 'delivery'));
  delete process.env['QJ_FAST'];
  assert.equal(await count(), before);
  assert.ok(task(ids[0], back).merged);
  await back.shutdown();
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
