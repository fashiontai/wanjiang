import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { killTree } from '../procs.ts';

type Json = any;
type Handler = (method: string, params: Json) => Promise<Json>;

export class RpcError extends Error {}

/** 和引擎进程按行收发 JSON 消息 */
export class Rpc {
  readonly child: ChildProcess;
  readonly exited: Promise<string>;
  onNotice: (method: string, params: Json) => void = () => {};
  onRequest: Handler = async () => {
    throw new RpcError('不支持的请求');
  };
  private nextId = 0;
  private readonly waits = new Map<number, { ok: (v: Json) => void; no: (e: Error) => void }>();
  private stderr = '';
  /** ACP 要求每条消息都带协议版本，Codex 不需要 */
  private readonly envelope: object;

  constructor(
    command: string[],
    options: { cwd?: string; env?: Record<string, string>; jsonrpc?: boolean },
  ) {
    this.envelope = options.jsonrpc ? { jsonrpc: '2.0' } : {};
    this.child = spawn(command[0], command.slice(1), {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    this.child.stderr!.on('data', (d) => (this.stderr = (this.stderr + d).slice(-2000)));
    this.child.stdin!.on('error', () => {});
    this.exited = new Promise((done) => {
      const end = (why: string) => {
        for (const w of this.waits.values()) w.no(new RpcError(why));
        this.waits.clear();
        done(why);
      };
      this.child.on('error', (e: NodeJS.ErrnoException) =>
        end(e.code === 'ENOENT' ? `找不到命令 ${command[0]}` : e.message),
      );
      this.child.on('exit', (code, signal) =>
        end(`进程已退出（${signal ?? code}）${this.stderr.trim().split('\n').at(-1) ?? ''}`),
      );
    });
    createInterface({ input: this.child.stdout! }).on('line', (line) => this.receive(line));
  }

  private async receive(line: string) {
    let m: Json;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.method && m.id !== undefined) {
      try {
        this.write({ id: m.id, result: await this.onRequest(m.method, m.params) });
      } catch (e) {
        this.write({
          id: m.id,
          error: { code: -32601, message: e instanceof Error ? e.message : String(e) },
        });
      }
    } else if (m.method) {
      this.onNotice(m.method, m.params);
    } else {
      const w = this.waits.get(m.id);
      this.waits.delete(m.id);
      if (m.error) w?.no(new RpcError(m.error.message ?? JSON.stringify(m.error)));
      else w?.ok(m.result);
    }
  }

  private write(message: object) {
    if (this.child.stdin!.writable)
      this.child.stdin!.write(JSON.stringify({ ...this.envelope, ...message }) + '\n');
  }

  /** timeoutMs 为 0 表示一直等 */
  call(method: string, params: Json = {}, timeoutMs = 30_000): Promise<Json> {
    const id = ++this.nextId;
    return new Promise((ok, no) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.waits.delete(id);
            no(new RpcError(`${method} 超过 ${timeoutMs / 1000} 秒没有回应`));
          }, timeoutMs)
        : undefined;
      this.waits.set(id, {
        ok: (v) => (clearTimeout(timer), ok(v)),
        no: (e) => (clearTimeout(timer), no(e)),
      });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: Json) {
    this.write({ method, params });
  }

  async close(): Promise<void> {
    if (this.child.pid && this.child.exitCode === null) await killTree(this.child.pid);
  }
}
