import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { killTree } from './procs.ts';

/** 出现在进程命令行里，服务被强制结束后靠它认出残留的初始化进程 */
export const SETUP_MARK = 'qunjiang-setup';
const KEEP = 64 * 1024;
const TELL_MS = 2000;

export interface SetupInput {
  command: string;
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
  started(pid: number): void;
  /** 输出里最新的一行，最多每 2 秒报告一次 */
  progress(line: string): void;
}

export interface SetupResult {
  /** null 表示成功 */
  error: string | null;
  output: string;
}

/**
 * 在工作树里运行使用者填的初始化命令。
 * 它不在沙箱里运行，因为安装依赖要联网、要写全局缓存、可能要读私有源的凭证。
 * 所以只能在 Agent 动手之前、对仓库原有的代码运行，由调用方保证。
 */
export async function runSetup(input: SetupInput): Promise<SetupResult> {
  if (input.signal.aborted) return { error: '已停止', output: '' };
  // 群匠自己由 pnpm 启动时会带上 npm_ 开头的变量，传下去会让包管理器认错目录
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(GIT_|npm_|INIT_CWD$)/i.test(k)),
  );
  const child = spawn('/bin/sh', ['-c', 'eval "$1"; exit $?', SETUP_MARK, input.command], {
    cwd: input.cwd,
    env: { ...inherited, ...input.env },
    // 没有输入，命令想提问时会直接结束，而不是一直等
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

  let output = '';
  let told = 0;
  const read = (chunk: string) => {
    output = (output + chunk).slice(-KEEP);
    const line = clean(output).trimEnd().split('\n').at(-1)?.trim();
    if (!line || Date.now() - told < TELL_MS) return;
    told = Date.now();
    input.progress(line);
  };
  child.stdout.setEncoding('utf8').on('data', read);
  child.stderr.setEncoding('utf8').on('data', read);

  let killing: Promise<void> | undefined;
  const stop = () => (killing = child.pid ? killTree(child.pid) : undefined);
  input.signal.addEventListener('abort', stop, { once: true });
  const closed = once(child, 'close').catch(() => {});
  const exited = new Promise<string | null>((done) => {
    child.on('error', (e) => done(`初始化命令没能启动：${e.message}`));
    child.on('exit', (code, signal) => done(code === 0 ? null : why(code, signal)));
  });
  if (child.pid) input.started(child.pid);

  const error = await exited;
  // 命令可能留下后台服务并占着输出，不能一直等输出关闭
  await Promise.race([closed, sleep(300)]);
  child.stdout.destroy();
  child.stderr.destroy();
  input.signal.removeEventListener('abort', stop);
  await killing;
  return { error, output: clean(output) };
}

const clean = (text: string) => stripVTControlCharacters(text).replace(/\r+\n?/g, '\n');

const why = (code: number | null, signal: string | null) => {
  if (signal) return `初始化命令被结束了（${signal}）`;
  const hint =
    code === 127
      ? '，找不到要运行的程序。请确认启动群匠的终端里能运行它'
      : code === 126
        ? '，没有执行权限'
        : '';
  return `初始化命令失败（退出码 ${code}）${hint}`;
};
