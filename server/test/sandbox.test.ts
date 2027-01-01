import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { busyPorts, fence, hasSandbox } from '../src/engines/sandbox.ts';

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

test(
  '断网沙箱：能访问自己启动的服务，连不上外面和已在监听的端口',
  {
    skip: !hasSandbox(),
  },
  async () => {
    const other = createServer((s) => s.on('error', () => {}).end('hi')).listen(0);
    await new Promise((r) => other.on('listening', r));
    const { port } = other.address() as AddressInfo;
    const blocked = await busyPorts();
    assert.ok(blocked.includes(port));
    const run = (script: string, ports = blocked) =>
      new Promise<string>((done) => {
        const [bin, ...args] = fence([process.execPath, '-e', script], {
          cwd,
          writable: true,
          home,
          state: [],
          locked: [],
          offline: { blocked: ports },
        });
        execFile(bin, args, { cwd, timeout: 8000 }, (_, out, err) => done((out || err).trim()));
      });
    const connect = (host: string, to: number) =>
      `require('net').connect(${to}, '${host}').on('connect', function () { console.log('通'); this.destroy() }).on('error', (e) => console.log(e.code))`;
    const [self, v4, v6, open, lookup, udp, tmp] = await Promise.all([
      run(
        `const s = require('net').createServer((c) => c.end()).listen(0, () => require('net').connect(s.address().port, 'localhost').on('connect', function () { console.log('通'); this.destroy(); s.close() }).on('error', (e) => { console.log(e.code); s.close() }))`,
      ),
      run(connect('127.0.0.1', port)),
      run(connect('::1', port)),
      run(connect('127.0.0.1', port), []),
      run(`require('dns').lookup('example.com', (e) => console.log(e ? '解析失败' : '解析成功'))`),
      run(
        `const d = require('dgram').createSocket('udp4'); d.on('error', (e) => console.log(e.code)); d.send('x', 53, '127.0.0.1', () => { console.log('通'); d.close() })`,
      ),
      run(
        `const f = require('os').tmpdir() + '/qj-' + process.pid; require('fs').writeFileSync(f, ''); require('fs').rmSync(f); console.log('可写')`,
      ),
    ]);
    other.close();
    assert.deepEqual(
      { self, v4, v6, open, lookup, udp, tmp },
      {
        self: '通',
        v4: 'EPERM',
        v6: 'EPERM',
        open: '通',
        lookup: '解析失败',
        udp: 'EPERM',
        tmp: '可写',
      },
    );
  },
);
