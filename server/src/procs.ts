import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

interface Proc {
  pid: number;
  parent: number;
  command: string;
}

export async function listProcs(): Promise<Proc[]> {
  const { stdout } = await exec('ps', ['-axo', 'pid=,ppid=,command='], {
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), command: m[3] }] : [];
  });
}

/** 一个进程和它的全部后代 */
export function treeOf(procs: Proc[], pid: number): number[] {
  const found = [pid];
  for (const p of found)
    for (const x of procs) if (x.parent === p && !found.includes(x.pid)) found.push(x.pid);
  return found;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name);
  } catch {
    // 已经退出
  }
};

/**
 * 结束进程和它启动的所有命令，等它们真正退出才返回。
 * 引擎的「打断」不一定会停掉正在跑的命令，所以不能只发打断。
 */
export async function killTree(pid: number, graceMs = 1500): Promise<void> {
  const pids = treeOf(await listProcs(), pid);
  pids.forEach((p) => signal(p, 'SIGTERM'));
  for (const until = Date.now() + graceMs; Date.now() < until; await sleep(50))
    if (!pids.some(alive)) return;
  pids.forEach((p) => signal(p, 'SIGKILL'));
  for (const until = Date.now() + graceMs; Date.now() < until; await sleep(50))
    if (!pids.some(alive)) return;
}
