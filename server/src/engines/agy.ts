import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { Capability, EngineModel } from '../../../shared/model.ts';
import { messageOf, UserError } from '../errors.ts';
import { redact, splitCommand, tail } from './command.ts';
import type {
  EngineAdapter,
  EngineReport,
  EngineRun,
  RunHooks,
  RunInput,
  RunResult,
} from './engine.ts';
import { Rpc, RpcError } from './rpc.ts';
import { fence, hasSandbox } from './sandbox.ts';

const exec = promisify(execFile);
const VERIFIED = /^1\.6\./;
const STATE = join(homedir(), '.gemini');
const CONFIG = join(STATE, 'config');
const SETTINGS = join(STATE, 'antigravity-cli/settings.json');
/** agy 目录里会影响以后运行的部分：配置、规则、Skills 和可执行文件，任务不能改 */
const LOCKED = [
  CONFIG,
  SETTINGS,
  ...[
    'skills',
    'bin',
    'GEMINI.md',
    'AGENTS.md',
    'antigravity-cli/bin',
    'antigravity-cli/plugin_cli_shims',
  ].map((p) => join(STATE, p)),
];
/** agy 启动后要过一会儿才拿到模型列表，实测最长等过二十多秒 */
const MODEL_WAIT_MS = 60_000;

/**
 * agy 自己要联网，系统沙箱没法只禁止命令联网，所以会联网或改环境的常见命令仍然先问使用者。
 * security 是 agy 登录时读钥匙串用的，不能禁掉，所以也放在这里。
 * 这份名单只是提醒，不是安全边界；真正的边界是外层沙箱。
 */
const ASK_FIRST =
  /(^|[\s;&|(`])(security|curl|wget|ssh|scp|sftp|rsync|nc|ncat|telnet|ftp|docker|podman|kubectl|brew|sudo|gh|glab|git\s+(push|fetch|pull|clone|remote|submodule)|(npm|pnpm|yarn|bun)\s+(i|ci|install|add|publish|dlx|create)|npx|pnpx|bunx|pip3?\s+install|uvx|cargo\s+(install|publish)|go\s+(get|install))\b/;

/** agy models 的每一行是「编号 制表符 名字」，没有说明 */
export const parseModels = (out: string): EngineModel[] =>
  [...out.matchAll(/^(\S+)\t+(.+)$/gm)].map(([, id, name]) => ({
    id,
    name: name.trim(),
    note: '',
  }));

export const agy: EngineAdapter = {
  usageScope: 'turn',
  async check(command): Promise<EngineReport> {
    const bin = splitCommand(command)[0];
    let version: string;
    try {
      const { stdout } = await exec(bin, ['--version'], { timeout: 10_000 });
      version = /\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? stdout.trim();
    } catch (e) {
      const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
      return {
        version: '',
        capabilities: [],
        status: 'missing',
        detail: missing ? '找不到 agy 命令，请先安装' : messageOf(e),
      };
    }
    // 列模型需要登录，又不会在使用者的会话列表里留下空会话
    const models = await exec(bin, ['models'], { timeout: 30_000 }).then(
      (r) => r.stdout,
      () => '',
    );
    if (!/^\S+\t/m.test(models)) {
      return {
        version,
        capabilities: [],
        status: 'signed-out',
        detail: '拿不到模型列表。请在终端运行 agy login 登录，再重新检测',
      };
    }
    const capabilities = await readCapabilities();
    const list = parseModels(models);
    if (!VERIFIED.test(version)) {
      return {
        version,
        capabilities,
        models: list,
        status: 'untested-version',
        detail: '接口可能有变化，还没有验证过这个版本',
      };
    }
    return { version, capabilities, models: list, status: 'ready', detail: await cautions() };
  },

  async run(input, hooks): Promise<EngineRun> {
    const command = splitCommand(input.command);
    const isolated = hasSandbox();
    const rpc = new Rpc(
      isolated
        ? fence(command, {
            cwd: input.cwd,
            writable: input.permission !== 'read',
            home: input.home,
            state: [STATE],
            locked: LOCKED,
            needs: ['/usr/bin/security'],
          })
        : command,
      { cwd: input.cwd, env: input.env, jsonrpc: true },
    );
    if (rpc.child.pid) hooks.process(rpc.child.pid);
    input.signal.addEventListener('abort', () => void rpc.close());
    try {
      return await begin(rpc, input, hooks, isolated);
    } catch (e) {
      await rpc.close();
      throw e;
    }
  },
};

async function begin(
  rpc: Rpc,
  input: RunInput,
  hooks: RunHooks,
  isolated: boolean,
): Promise<EngineRun> {
  const ended = Promise.withResolvers<RunResult>();
  rpc.exited.then((why) => ended.resolve({ status: 'failed', error: `agy ${why}` }));
  const stream = new Translator(input.cwd, hooks);

  let sessionId = '';
  let prompted = false;
  rpc.onNotice = (method, p) => {
    if (prompted && method === 'session/update' && p.sessionId === sessionId)
      stream.receive(p.update);
  };
  rpc.onRequest = async (method, p) => {
    if (method !== 'session/request_permission') {
      hooks.log('warn', `引擎发来暂不支持的请求：${method}，已拒绝`);
      throw new RpcError('万匠暂不支持这个请求');
    }
    const call = p.toolCall ?? {};
    const command: string = call.rawInput?.CommandLine ?? '';
    const runs = call.kind === 'execute' && !!command;
    // 有外层沙箱兜底时，普通命令不必逐条打扰使用者；「先问我」的角色除外
    const quiet = runs && isolated && input.permission !== 'ask' && !ASK_FIRST.test(command);
    const ok =
      quiet ||
      (await hooks.approve({
        title: runs ? '执行需要批准的命令' : call.kind === 'edit' ? '修改文件' : '使用工具',
        command: redact(runs ? command : stream.describe(call)),
        reason: runs && !isolated ? '当前系统没有可用的沙箱，命令会直接在本机执行' : '',
      }));
    const option = p.options.find((o: any) => o.kind === (ok ? 'allow_once' : 'reject_once'));
    return {
      outcome: option
        ? { outcome: 'selected', optionId: option.optionId }
        : { outcome: 'cancelled' },
    };
  };

  await rpc.call('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'wanjiang', title: '万匠', version: '0.0.0' },
  });
  const where = { cwd: input.cwd, mcpServers: [] };
  if (input.sessionId) {
    await rpc.call('session/resume', { sessionId: input.sessionId, ...where }, 60_000);
    sessionId = input.sessionId;
  } else {
    ({ sessionId } = await rpc.call('session/new', where, 60_000));
  }
  hooks.session(sessionId);
  if (input.model) await chooseModel(rpc, sessionId, input.model);
  // 不用自动模式：它会自己决定跳出沙箱而不来询问
  await rpc.call('session/set_mode', {
    sessionId,
    modeId: input.permission === 'ask' ? 'default' : 'accept-edits',
  });

  let open = 0;
  let last: RunResult = { status: 'completed', error: '' };
  /** 运行中再发一次就是追加消息，所有输入都处理完才算这一轮结束 */
  const prompt = (text: string) => {
    open++;
    prompted = true;
    const reply = rpc.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, 0);
    void reply
      .then(
        (r) => {
          if (r.usage?.totalTokens) hooks.usage(r.usage.totalTokens);
          last = outcome(r.stopReason);
        },
        (e) => (last = { status: 'failed', error: messageOf(e) }),
      )
      .then(() => {
        if (--open) return;
        stream.flush();
        ended.resolve(last);
      });
    return reply;
  };
  void prompt(input.sessionId ? input.text : `${input.instructions}\n\n${input.text}`).catch(
    () => {},
  );

  const after = (ms: number) => new Promise<'later'>((r) => setTimeout(r, ms, 'later').unref());
  return {
    result: ended.promise,
    async send(text) {
      if (!open) return false;
      // 接收成功要等处理完才有回应，短时间内没有报错就算已送达
      return Promise.race([prompt(text), after(1200)]).then(
        () => true,
        () => false,
      );
    },
    async interrupt() {
      rpc.notify('session/cancel', { sessionId });
      return (await Promise.race([ended.promise, after(4000)])) !== 'later';
    },
    close: () => rpc.close(),
  };
}

async function chooseModel(rpc: Rpc, sessionId: string, modelId: string) {
  for (const until = Date.now() + MODEL_WAIT_MS; ;) {
    try {
      return await rpc.call('session/set_model', { sessionId, modelId });
    } catch (e) {
      const unknown = e instanceof RpcError && /Unknown model/i.test(e.message);
      if (!unknown) throw e;
      if (Date.now() > until)
        throw new UserError(`agy 没有模型「${modelId}」。可以在终端运行 agy models 查看可用的名字`);
      await new Promise((r) => setTimeout(r, 700));
    }
  }
}

function outcome(reason: string): RunResult {
  switch (reason) {
    case 'end_turn':
      return { status: 'completed', error: '' };
    case 'cancelled':
      return { status: 'interrupted', error: '' };
    case 'max_tokens':
      return { status: 'failed', error: '输出达到长度上限，任务没有做完' };
    case 'max_turn_requests':
      return { status: 'failed', error: '请求次数达到上限，任务没有做完' };
    case 'refusal':
      return { status: 'failed', error: '模型拒绝执行这个任务' };
    default:
      return { status: 'failed', error: `引擎停止了，原因：${reason}` };
  }
}

/** 把 ACP 的流式消息转成万匠的日志、对话和步骤 */
export class Translator {
  private readonly cwd: string;
  private readonly hooks: RunHooks;
  private begun = false;
  private speaking: string | null = null;
  private words = '';
  private readonly shown = new Set<string>();
  private readonly denied = new Set<string>();

  constructor(cwd: string, hooks: RunHooks) {
    this.cwd = cwd;
    this.hooks = hooks;
  }

  receive(u: any) {
    const kind: string = u.sessionUpdate;
    if (
      !this.begun &&
      ['agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'plan'].includes(kind)
    ) {
      this.begun = true;
      this.hooks.started();
      this.hooks.acked();
    }
    switch (kind) {
      case 'agent_message_chunk':
        if (this.speaking !== (u.messageId ?? '')) this.flush();
        this.speaking = u.messageId ?? '';
        this.words += u.content?.text ?? '';
        return;
      case 'plan':
        return this.hooks.steps(
          u.entries.map((e: any) => ({ label: e.content, done: e.status === 'completed' })),
        );
      case 'usage_update': {
        const total = u._meta?.antigravity?.turnUsage?.totalTokens;
        if (total) this.hooks.usage(total);
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.flush();
        return this.tool(u);
    }
  }

  /** 一段话是分多次发来的，说完再整段交出去 */
  flush() {
    const text = this.words.trim();
    this.words = '';
    this.speaking = null;
    if (text) this.hooks.say(redact(text), text);
  }

  describe(u: any): string {
    const paths = (u.locations ?? []).map((l: any) => relative(this.cwd, l.path) || l.path);
    return paths.length ? paths.join('、') : (u.title ?? u.name ?? '');
  }

  private tool(u: any) {
    const id: string = u.toolCallId;
    const finished = u.status === 'completed' || u.status === 'failed';
    if (u.name === 'update_steps') {
      if (u.sessionUpdate === 'tool_call') {
        this.hooks.steps(
          (u.rawInput?.steps ?? []).map((s: any) => ({
            label: s.title,
            done: s.status === 'done',
          })),
        );
      }
      return;
    }
    if (u.kind === 'execute') {
      if (!this.shown.has(id)) {
        this.shown.add(id);
        this.hooks.log('cmd', redact(u.rawInput?.CommandLine ?? u.title ?? ''));
      }
      if (finished && !this.denied.has(id)) this.output(id, u);
      return;
    }
    if (!finished || u.kind === 'read' || u.kind === 'search') return;
    const ok = u.status === 'completed';
    if (u.kind === 'edit')
      this.hooks.log(ok ? 'ok' : 'warn', `${ok ? '修改' : '未能修改'} ${this.describe(u)}`);
    else
      this.hooks.log(
        ok ? 'info' : 'warn',
        `${ok ? '使用工具' : '工具执行失败'}：${this.describe(u)}`,
      );
  }

  private output(id: string, u: any) {
    const raw =
      typeof u.rawOutput === 'string'
        ? u.rawOutput
        : (u.rawOutput?.output ?? u.rawOutput?.error ?? '');
    const text = String(raw).replace(/\r/g, '');
    if (/permission check failed|user denied permission/.test(text)) {
      this.denied.add(id);
      return this.hooks.log('warn', '命令没有获得批准，未执行');
    }
    const code = Number(
      /^Command exited with code (-?\d+)/.exec(text)?.[1] ?? (u.status === 'failed' ? 1 : 0),
    );
    const at = text.indexOf('Command output:\n');
    const plain = /^Command exited with code/.test(text)
      ? at < 0
        ? ''
        : text.slice(at + 16)
      : text;
    const shown = redact(tail(plain));
    if (code) this.hooks.log('warn', [`退出码 ${code}`, shown].filter(Boolean).join('\n'));
    else if (shown) this.hooks.log('info', shown);
  }
}

/** 使用者自己放行过的命令，agy 不会再来询问，要提醒 */
async function cautions(): Promise<string> {
  const notes: string[] = [];
  const settings = await readFile(SETTINGS, 'utf8').then(JSON.parse, () => ({}));
  const allow = settings.permissions?.allow?.length ?? 0;
  if (allow) notes.push(`你在 agy 里放行过 ${allow} 条规则，命中的操作不会再经过万匠审批`);
  if (!hasSandbox()) notes.push('当前系统没有可用的沙箱，每条命令都会先问你');
  return notes.join('。');
}

async function readCapabilities(): Promise<Capability[]> {
  const base = { engines: ['agy' as const] };
  const list = new Map<string, Capability>();
  for (const dir of [join(STATE, 'skills'), join(CONFIG, 'skills')]) {
    for (const name of await readdir(dir).catch(() => [])) {
      const text = await readFile(join(dir, name, 'SKILL.md'), 'utf8').catch(() => null);
      if (text === null) continue;
      const about =
        /^description:\s*(?:[>|][+-]?\s*\n\s+)?(.+)$/m
          .exec(text)?.[1]
          .replace(/^["']|["']$/g, '') ?? '';
      list.set(name, {
        ...base,
        name,
        kind: 'skill',
        source: '用户目录',
        status: 'ok',
        note: about,
      });
    }
  }
  // 配置里可能有密钥，只取服务名
  const mcp = await readFile(join(CONFIG, 'mcp_config.json'), 'utf8').then(JSON.parse, () => ({}));
  const servers = Object.keys(mcp.mcpServers ?? {}).map((name): Capability => ({
    ...base,
    name,
    kind: 'mcp',
    source: '用户配置',
    status: 'configured',
    note: '',
  }));
  return [...list.values(), ...servers];
}
