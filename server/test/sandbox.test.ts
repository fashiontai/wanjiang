import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fence, hasSandbox } from '../src/engines/sandbox.ts';

// 系统临时目录本来就允许写，测「写不出去」必须放在别处
const root = realpathSync(mkdtempSync(join(import.meta.dirname, '.sandbox-')));
after(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, 'home');
const cwd = join(home, 'worktrees/n-1');
const state = join(root, 'engine');
mkdirSync(cwd, { recursive: true });
mkdirSync(join(state, 'config'), { recursive: true });
writeFileSync(join(home, 'token'), 'secret-token');
writeFileSync(join(cwd, '.git'), 'gitdir: x');

const sh = (script: string, writable = true) => {
  const [bin, ...args] = fence(['/bin/sh', '-c', script], {
    cwd,
    writable,
    home,
    state: [state],
    locked: [join(state, 'config')],
  });
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: 8000 });
  return { ok: r.status === 0, out: r.stdout + r.stderr };
};

test('外层沙箱：只能写自己的工作树', { skip: !hasSandbox() }, () => {
  assert.ok(sh('echo a > in.txt && cat in.txt && mkdir -p d && mv in.txt d/').ok);
  assert.equal(sh(`echo a > ${root}/out.txt`).ok, false);
  assert.equal(existsSync(join(root, 'out.txt')), false);
  assert.equal(sh('echo a > ../n-2.txt').ok, false);
  assert.equal(sh('echo x > .git').ok, false);
  assert.equal(sh('ln -s ../../ up; echo x > up/escape.txt').ok, false);
  assert.ok(sh(`echo a > ${state}/session`).ok);
  assert.equal(sh(`echo a > ${state}/config/rules`).ok, false);
});

test('外层沙箱：读不到访问令牌和使用者的凭证', { skip: !hasSandbox() }, () => {
  const token = sh('cat ../../token');
  assert.equal(token.ok, false);
  assert.doesNotMatch(token.out, /secret-token/);
  assert.equal(sh(`ls ${homedir()}/.ssh`).ok, false);
});

test('外层沙箱：不能借别的程序跳出去', { skip: !hasSandbox() }, () => {
  for (const c of [
    'open -g /',
    `osascript -e 'do shell script "echo x > ${root}/o"'`,
    'launchctl list',
    'security list-keychains',
  ]) {
    assert.equal(sh(c).ok, false, c);
  }
  assert.equal(existsSync(join(root, 'o')), false);
});

test('外层沙箱：只读角色不能改工作树', { skip: !hasSandbox() }, () => {
  assert.ok(sh('cat .git', false).ok);
  assert.equal(sh('echo a > x.txt', false).ok, false);
});
