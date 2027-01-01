import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { UserError } from './errors.ts';

export interface Home {
  dir: string;
  db: string;
  worktrees: string;
  token: string;
  release(): void;
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** 改名前的数据目录里记着工作树的绝对路径，搬走就没法恢复旧任务，所以有就接着用 */
export function defaultHome(base = homedir()): string {
  const now = join(base, '.wanjiang');
  const old = join(base, '.qunjiang');
  return !existsSync(now) && existsSync(old) ? old : now;
}

/** 打开数据目录并加单实例锁：内嵌数据库被两个进程同时打开时不会报错，必须由我们拦住 */
export function openHome(dir = process.env['WANJIANG_HOME'] ?? defaultHome()): Home {
  dir = resolve(dir);
  mkdirSync(join(dir, 'worktrees'), { recursive: true, mode: 0o700 });
  const lock = join(dir, 'server.lock');
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(lock, 'utf8'));
      if (attempt || (pid && pidAlive(pid)))
        throw new UserError(`万匠已经在运行（进程 ${pid}），数据目录：${dir}`);
      rmSync(lock, { force: true });
    }
  }
  const tokenFile = join(dir, 'token');
  let token: string;
  try {
    token = readFileSync(tokenFile, 'utf8').trim();
  } catch {
    token = randomBytes(32).toString('hex');
    writeFileSync(tokenFile, token, { mode: 0o600 });
  }
  return {
    dir,
    db: join(dir, 'db'),
    worktrees: join(dir, 'worktrees'),
    token,
    release: () => rmSync(lock, { force: true }),
  };
}
