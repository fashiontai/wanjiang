import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { killTree } from './procs.ts';

/** 出现在进程命令行里，服务被强制结束后靠它认出残留的命令 */
export const SCRIPT_MARK = 'qunjiang-script';
const KEEP = 64 * 1024;
const TELL_MS = 2000;

export interface ScriptInput {
  command: string;
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
  started(pid: number): void;
  /** 输出里最新的一行，最多每 2 秒报告一次 */
  progress(line: string): void;
  /** 给整条命令套上沙箱 */
  wrap?(argv: string[]): string[];
  /** 不让命令看到的环境变量 */
  hide?: RegExp;
  timeoutMs?: number;
  /** 命令结束后，把它留在后台的进程也结束掉 */
  tidy?: boolean;
}

export interface ScriptResult {
  /** 退出码。被信号结束或没能启动时为 null */
  code: number | null;
  /** 没有正常结束的原因，正常退出时为空，不管退出码是多少 */
  problem: string;
  output: string;
}

/**
 * 运行使用者填的命令：项目的初始化命令，或任务的验证命令。
 * 默认没有沙箱。不带 wrap 运行时，调用方要保证代码是仓库原有的，或者使用者已经同意。
 */
export async function runScript(input: ScriptInput): Promise<ScriptResult> {
  if (input.signal.aborted) return { code: null, problem: '已停止', output: '' };
  // 群匠自己由 pnpm 启动时会带上 npm_ 开头的变量，传下去会让包管理器认错目录
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(GIT_|npm_|INIT_CWD$)/i.test(k) && !input.hide?.test(k),
    ),
  );
  const plain = ['/bin/sh', '-c', 'eval "$1"; exit $?', SCRIPT_MARK, input.command];
  const [bin, ...args] = input.wrap?.(plain) ?? plain;
  const child = spawn(bin, args, {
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
  let late = false;
  const stop = () => (killing ??= child.pid ? killTree(child.pid) : undefined);
  input.signal.addEventListener('abort', stop, { once: true });
  const timer = input.timeoutMs
    ? setTimeout(() => ((late = true), stop()), input.timeoutMs)
    : undefined;
  const closed = once(child, 'close').catch(() => {});
  const exited = new Promise<Pick<ScriptResult, 'code' | 'problem'>>((done) => {
    child.on('error', (e) => done({ code: null, problem: `没能启动：${e.message}` }));
    child.on('exit', (code, signal) =>
      done({ code, problem: signal ? `被结束了（${signal}）` : '' }),
    );
  });
  if (child.pid) input.started(child.pid);

  const result = await exited;
  clearTimeout(timer);
  if (input.tidy && child.pid) endGroup(child.pid);
  // 命令可能留下后台服务并占着输出，不能一直等输出关闭
  await Promise.race([closed, sleep(300)]);
  child.stdout.destroy();
  child.stderr.destroy();
  input.signal.removeEventListener('abort', stop);
  await killing;
  return {
    code: late ? null : result.code,
    problem: late ? `超过 ${input.timeoutMs! / 60_000} 分钟没有结束` : result.problem,
    output: clean(output),
  };
}

/** 命令是独立的进程组，它退出后组里剩下的都是它留下的 */
function endGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // 没有留下进程
  }
}

const clean = (text: string) => stripVTControlCharacters(text).replace(/\r+\n?/g, '\n');

/** 用一句话说明命令为什么没成功，成功时返回 null */
export function failure({ code, problem }: ScriptResult): string | null {
  if (problem) return problem;
  if (code === 0) return null;
  const hint =
    code === 127
      ? '，找不到要运行的程序。请确认启动群匠的终端里能运行它'
      : code === 126
        ? '，没有执行权限'
        : '';
  return `失败（退出码 ${code}）${hint}`;
}

/** 命令本身跑不起来，和「跑了但没通过」是两回事 */
export const unrunnable = ({ code, problem }: ScriptResult) =>
  !!problem || code === 126 || code === 127;
