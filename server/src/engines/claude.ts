import {
  query,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Capability, EngineModel } from '../../../shared/model.ts';
import { messageOf } from '../errors.ts';
import { killTree } from '../procs.ts';
import { redact, splitCommand, tail } from './command.ts';
import type {
  EngineAdapter,
  EngineReport,
  EngineRun,
  RunHooks,
  RunInput,
  RunResult,
} from './engine.ts';
import { canFence, fence, PRIVATE } from './sandbox.ts';

const exec = promisify(execFile);
/** 用到的接口从 2.1.327 开始才有 */
const OLDEST = 327;
const STATE = process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude');
/** 没有改过位置时，主配置文件在主目录下，不在 .claude 里 */
const MAIN = process.env['CLAUDE_CONFIG_DIR']
  ? join(STATE, '.claude.json')
  : join(homedir(), '.claude.json');
/** 会影响以后运行的部分，任务不能改 */
const LOCKED = [
  'settings.json',
  'settings.local.json',
  'CLAUDE.md',
  'skills',
  'agents',
  'commands',
  'hooks',
  'rules',
  'plugins',
].map((p) => join(STATE, p));

/** 只给做任务用得到的工具。派子 Agent、定时任务、切换工作树这些由万匠负责 */
const TOOLS = [
  'Bash',
  'Read',
  'Edit',
  'Write',
  'NotebookEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Skill',
  'ToolSearch',
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'TaskGet',
  'TaskList',
];
const EDITS = new Set(['Edit', 'Write', 'NotebookEdit']);
const FILES = new Set([...EDITS, 'Read', 'Glob', 'Grep']);
const BY_PLATFORM =
  /(^|[\s;&|(`])git\s+(-\S+\s+(\S+\s+)?)*(commit|push|merge|rebase|checkout|switch|worktree)\b/;
/** 有沙箱时仍然先问的命令。系统沙箱没法只禁止命令联网。这份名单是提醒，不是安全边界 */
const ASK_FIRST =
  /(^|[\s;&|(`])(security|curl|wget|ssh|scp|sftp|rsync|nc|ncat|telnet|ftp|docker|podman|kubectl|brew|sudo|gh|glab|git\s+(fetch|pull|clone|remote|submodule)|(npm|pnpm|yarn|bun)\s+(i|ci|install|add|publish|dlx|create)|npx|pnpx|bunx|pip3?\s+install|uvx|cargo\s+(install|publish)|go\s+(get|install))\b/;

/** 万匠自己可能是从 Claude Code 里启动的，那个会话的变量会让它以为自己是子会话 */
const inherited = () =>
  process.env['CLAUDECODE']
    ? Object.fromEntries(
        Object.entries(process.env).filter(
          ([k]) => !/^CLAUDE/.test(k) || /^CLAUDE_(CONFIG_DIR|CODE_(USE_|OAUTH_))/.test(k),
        ),
      )
    : process.env;

export const claude: EngineAdapter = {
  usageScope: 'turn',
  async check(command): Promise<EngineReport> {
    const none = { version: '', capabilities: [] };
    const [bin, ...args] = splitCommand(command);
    if (!args.length && !bin.includes('/')) {
      const custom = await shellOverride(bin);
      if (custom)
        return {
          ...none,
          status: 'custom-launch',
          detail: `你的终端里 ${bin} 是自定义命令，直接启动程序会绕过它（例如其中的代理设置）。要沿用它，请把启动命令改成：${custom}`,
        };
    }
    const ask = (...more: string[]) =>
      exec(bin, [...args, ...more], { timeout: 20_000, env: inherited() });
    let version: string;
    try {
      const { stdout } = await ask('--version');
      version = /(\d+\.\d+\.\d+\S*) \(Claude Code\)/.exec(stdout)?.[1] ?? '';
      if (!version) throw new Error('启动命令没有返回 Claude Code 的版本号');
    } catch (e) {
      const { code, stderr } = e as NodeJS.ErrnoException & { stderr?: string };
      // 使用者的启动脚本可能会拒绝启动，例如代理没开，它写的原因最有用
      const said = stderr?.trim().split('\n').at(-1);
      return {
        ...none,
        status: 'missing',
        detail: code === 'ENOENT' ? `找不到 ${bin} 命令，请先安装` : said || messageOf(e),
      };
    }
    const [, major, patch] = /^(\d+\.\d+)\.(\d+)/.exec(version)!;
    if (major === '2.1' && Number(patch) < OLDEST)
      return {
        version,
        capabilities: [],
        status: 'missing',
        detail: `版本太旧，至少要 2.1.${OLDEST}。请在终端运行 claude update`,
      };
    // 没登录时退出码不是 0，但仍然有输出。里面有邮箱，只取登录状态
    const auth = await ask('auth', 'status').then(
      (r) => r.stdout,
      (e) => String(e.stdout ?? ''),
    );
    if (!/"loggedIn":\s*true/.test(auth))
      return {
        version,
        capabilities: [],
        status: 'signed-out',
        detail: '请在终端运行 claude 登录，或设置 API Key，再重新检测',
      };
    const capabilities = await readCapabilities();
    const models = await readModels([bin, ...args]);
    if (major !== '2.1')
      return {
        version,
        capabilities,
        models,
        status: 'untested-version',
        detail: '接口可能有变化，还没有验证过这个版本',
      };
    return {
      version,
      capabilities,
      models,
      status: 'ready',
      detail: (await canFence([bin, ...args]))
        ? ''
        : '启动命令不能再套系统沙箱。只读命令和工作树里的简单文件操作会直接执行，其他命令都先问你',
    };
  },

  async run(input, hooks): Promise<EngineRun> {
    const command = splitCommand(input.command);
    const isolated = await canFence(command);
    if (input.signal.aborted) throw new Error('已停止');
    return begin(command, isolated, input, hooks);
  },
};

/** 只启动和握手，不发送任何消息，所以不消耗额度；也不加载使用者的钩子和插件 */
export async function readModels([bin, ...args]: string[]): Promise<EngineModel[]> {
  let child: ChildProcess | undefined;
  const silent = Promise.withResolvers<void>();
  const q = query({
    prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
      await silent.promise;
    })(),
    options: {
      cwd: tmpdir(),
      env: { ...inherited(), CLAUDE_AGENT_SDK_CLIENT_APP: 'wanjiang' },
      settingSources: [],
      persistSession: false,
      pathToClaudeCodeExecutable: bin,
      spawnClaudeCodeProcess: (o) => {
        const c = spawn(bin, [...args, ...o.args], {
          cwd: o.cwd,
          env: o.env,
          stdio: ['pipe', 'pipe', 'ignore'],
          detached: true,
        });
        child = c;
        c.stdin.on('error', () => {});
        return c;
      },
    },
  });
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new Error('超时')), 15_000);
  });
  try {
    const list = await Promise.race([q.supportedModels(), late]);
    return list
      .filter((m) => m.value !== 'default')
      .map((m) => ({ id: m.value, name: m.displayName, note: m.description }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    if (child?.pid && child.exitCode === null) await killTree(child.pid);
    silent.resolve();
    q.close();
  }
}

function begin(command: string[], isolated: boolean, input: RunInput, hooks: RunHooks): EngineRun {
  const ended = Promise.withResolvers<RunResult>();
  const stream = new Translator(input.cwd, hooks);
  const inbox = new Inbox();
  let child: ChildProcess | undefined;
  let stderr = '';
  let over = false;
  const finish = (r: RunResult) => {
    over = true;
    ended.resolve(r);
  };

  const [bin, ...args] = isolated
    ? fence(command, {
        cwd: input.cwd,
        writable: input.permission !== 'read',
        home: input.home,
        state: [
          STATE,
          join(homedir(), '.local/state/claude'),
          join(homedir(), 'Library/Caches/claude-cli-nodejs'),
        ],
        files: [MAIN],
        locked: LOCKED,
        // 登录凭证在系统钥匙串里
        needs: ['/usr/bin/security'],
      })
    : command;
  const gate = new Gate(input, isolated);

  const q: Query = query({
    prompt: inbox,
    options: {
      cwd: input.cwd,
      // 项目配置从主仓库读，Agent 在工作树里改配置不会生效
      projectConfigRoot: input.repo,
      ...(input.sessionId ? { resume: input.sessionId } : {}),
      ...(input.model ? { model: input.model } : {}),
      env: { ...inherited(), ...input.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'wanjiang' },
      systemPrompt: { type: 'preset', preset: 'claude_code', append: input.instructions },
      tools: TOOLS,
      permissionMode: input.permission === 'write' ? 'acceptEdits' : 'default',
      // 各处配置里的放行规则都不算数，否则命中的操作不会来问。只收紧，不写进使用者的配置
      managedSettings: {
        allowManagedPermissionRulesOnly: true,
        permissions: { disableBypassPermissionsMode: 'disable', disableAutoMode: 'disable' },
      },
      // 已经在万匠的沙箱里，不能再套一层
      ...(isolated ? { settings: { sandbox: { enabled: false } } } : {}),
      settingsDelivery: 'initialize',
      hooks: {
        PreToolUse: [
          {
            onFailure: 'block',
            hooks: [
              async (i) => {
                if (i.hook_event_name !== 'PreToolUse') return {};
                const [decision, reason] = gate.judge(i.tool_name, i.tool_input as Args);
                if (decision === 'pass') return {};
                if (decision === 'deny') stream.denied(i.tool_use_id, reason);
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: decision,
                    permissionDecisionReason: reason,
                  },
                };
              },
            ],
          },
        ],
      },
      canUseTool: async (tool, args, { toolUseID, blockedPath }) => {
        const ok = await hooks.approve({
          title: tool === 'Bash' ? '执行需要批准的命令' : EDITS.has(tool) ? '修改文件' : '使用工具',
          command: redact(stream.describe(tool, args)),
          reason: gate.about(blockedPath),
        });
        if (ok) return { behavior: 'allow', updatedInput: args };
        stream.denied(toolUseID, '没有获得批准');
        return { behavior: 'deny', message: '使用者没有批准这个操作。不要换别的方式绕过去。' };
      },
      pathToClaudeCodeExecutable: command[0],
      spawnClaudeCodeProcess: (o) => {
        const c = spawn(bin, [...args, ...o.args], {
          cwd: input.cwd,
          env: o.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        });
        child = c;
        // 启动脚本常会用 exec 换成真正的程序，只有参数一直都在
        if (c.pid) hooks.process(c.pid, 'stream-json');
        c.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
        c.stdin.on('error', () => {});
        return c;
      },
    },
  });

  const close = async () => {
    over = true;
    inbox.end();
    if (child?.pid && child.exitCode === null) await killTree(child.pid);
    q.close();
  };
  input.signal.addEventListener('abort', () => void close());

  /** 已经发出、引擎还没说处理到的消息 */
  const waiting = new Map<string, () => void>();
  const push = (text: string) => {
    const uuid = randomUUID();
    const heard = new Promise<void>((done) => waiting.set(uuid, done));
    inbox.push({
      type: 'user',
      uuid,
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      // 以斜杠开头的话会被当成命令，这里只当普通文字
      ...(text.startsWith('/') ? { client_composed: true } : {}),
    });
    return heard;
  };
  const receive = (m: SDKMessage) => {
    if (m.type === 'assistant' || m.type === 'result') {
      for (const id of m.user_message_uuids ?? []) {
        waiting.get(id)?.();
        waiting.delete(id);
      }
    }
    stream.receive(m);
    if (m.type !== 'result') return;
    // 这一轮里又追加过消息，引擎会接着处理，还不算结束
    if (stream.last.status === 'completed' && waiting.size) return;
    finish(stream.last);
  };

  void push(input.text);
  void (async () => {
    try {
      for await (const m of q) receive(m);
      throw new Error('进程已退出');
    } catch (e) {
      const said = stderr.trim().split('\n').at(-1);
      finish({
        status: 'failed',
        error: redact(`Claude Code ${messageOf(e)}${said ? `。${said}` : ''}`),
      });
    }
  })();

  const after = (ms: number) => new Promise<'later'>((r) => setTimeout(r, ms, 'later').unref());
  return {
    result: ended.promise,
    async send(text) {
      if (over) return false;
      const heard = push(text);
      await Promise.race([heard, ended.promise, after(1200)]);
      return !over;
    },
    async interrupt() {
      stream.stopping = true;
      q.interrupt().catch(() => {});
      return (await Promise.race([ended.promise, after(4000)])) !== 'later';
    },
    close,
  };
}

/** 交给 SDK 的输入流，可以一直追加 */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private wake = () => {};
  private done = false;

  push(m: SDKUserMessage) {
    this.queue.push(m);
    this.wake();
  }
  end() {
    this.done = true;
    this.wake();
  }
  async *[Symbol.asyncIterator]() {
    while (!this.done) {
      for (let m = this.queue.shift(); m; m = this.queue.shift()) yield m;
      if (!this.done) await new Promise<void>((r) => (this.wake = r));
    }
  }
}

type Args = Record<string, unknown>;
type Verdict = ['allow' | 'ask' | 'deny', string] | ['pass', ''];

/** 每个工具执行前先过这里。pass 表示交给 Claude Code 按默认规则决定要不要问 */
export class Gate {
  private readonly input: Pick<RunInput, 'cwd' | 'home' | 'permission'>;
  private readonly isolated: boolean;
  private readonly cwd: string;
  private readonly hidden: string[];

  constructor(input: Pick<RunInput, 'cwd' | 'home' | 'permission'>, isolated: boolean) {
    this.input = input;
    this.isolated = isolated;
    this.cwd = real(input.cwd);
    this.hidden = [real(input.home), ...PRIVATE.map((p) => real(join(homedir(), p)))];
  }

  /** 说明为什么要问 */
  about(path: string | undefined): string {
    if (!path) return '';
    const at = real(resolve(this.cwd, path));
    return within(at, this.cwd)
      ? `会改动受保护的文件：${relative(this.cwd, at) || at}`
      : `会用到工作树以外的路径：${at}`;
  }

  judge(tool: string, args: Args): Verdict {
    const { permission } = this.input;
    if (EDITS.has(tool) && permission === 'read') return ['deny', '这个角色只能读，不能改文件'];
    if (FILES.has(tool)) {
      const path = String(args['file_path'] ?? args['notebook_path'] ?? args['path'] ?? '');
      const at = real(resolve(this.cwd, path));
      const mine = within(at, this.cwd);
      if (EDITS.has(tool) && (!mine || at === join(this.cwd, '.git')))
        return ['deny', '只能修改当前工作树里的文件'];
      if (!mine && this.hidden.some((h) => within(at, h)))
        return ['deny', '这里存放凭证，不能读取'];
      return ['pass', ''];
    }
    if (tool === 'Bash') {
      const command = String(args['command'] ?? '');
      if (BY_PLATFORM.test(command))
        return ['deny', '提交、推送和切换分支由平台完成。直接改文件就行，不用提交'];
      if (permission === 'ask') return ['ask', '这个角色每条命令都先问'];
      if (!this.isolated) return ['pass', ''];
      return ASK_FIRST.test(command) ? ['ask', '命令会联网或改动环境'] : ['allow', ''];
    }
    return ['pass', ''];
  }
}

const within = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);
/** 解开软链接。文件还不存在时，从最近的上级目录算起 */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const up = dirname(path);
    return up === path ? path : join(real(up), basename(path));
  }
}

/** 把 SDK 的消息转成万匠的日志、对话和步骤 */
export class Translator {
  /** 最近一轮的结果 */
  last: RunResult = { status: 'completed', error: '' };
  /** 使用者要求停下之后，引擎报的出错不算失败 */
  stopping = false;
  private readonly cwd: string;
  private readonly hooks: RunHooks;
  private acked = false;
  private readonly calls = new Map<string, { tool: string; args: Args }>();
  private readonly refused = new Map<string, string>();
  private readonly tasks = new Map<string, { label: string; done: boolean }>();
  private spent = 0;
  private readonly turn = new Map<string, number>();

  constructor(cwd: string, hooks: RunHooks) {
    this.cwd = cwd;
    this.hooks = hooks;
  }

  denied(id: string, reason: string) {
    this.refused.set(id, reason);
  }

  describe(tool: string, args: Args): string {
    if (tool === 'Bash') return String(args['command'] ?? '');
    const path = args['file_path'] ?? args['notebook_path'];
    if (path) return relative(this.cwd, String(path)) || String(path);
    const detail = args['url'] ?? args['query'] ?? args['skill'];
    return [tool.replace(/^mcp__(.+?)__/, '$1 的 '), detail].filter(Boolean).join('：');
  }

  receive(m: SDKMessage) {
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          this.hooks.session(m.session_id);
          this.hooks.started();
        }
        if (m.subtype === 'api_retry')
          this.hooks.log('warn', `${reasons[m.error] ?? '请求失败'}，引擎正在重试`);
        return;
      case 'assistant':
        // 子任务的消息不进主线
        if (m.parent_tool_use_id) return;
        if (m.error) return;
        if (!this.acked) {
          this.acked = true;
          this.hooks.acked();
        }
        this.turn.set(m.message.id, count(m.message.usage));
        this.hooks.usage(this.spent + [...this.turn.values()].reduce((a, b) => a + b, 0));
        for (const c of m.message.content) {
          if (c.type === 'text' && c.text.trim()) this.hooks.say(redact(c.text.trim()), c.text);
          if (c.type === 'tool_use') this.call(c.id, c.name, (c.input ?? {}) as Args);
        }
        return;
      case 'user':
        if (m.parent_tool_use_id || typeof m.message.content === 'string') return;
        for (const c of m.message.content)
          if (c.type === 'tool_result')
            this.result(c.tool_use_id, !!c.is_error, textOf(c.content), m.tool_use_result);
        return;
      case 'result': {
        this.spent += count(m.usage);
        this.turn.clear();
        if (this.spent) this.hooks.usage(this.spent);
        const error = m.subtype === 'success' ? (m.is_error ? m.result : '') : m.errors.join('；');
        if (this.stopping) this.last = { status: 'interrupted', error: '' };
        else if (m.subtype === 'success' && !m.is_error)
          this.last = { status: 'completed', error: '' };
        else this.last = { status: 'failed', error: redact(error || '引擎停止了，没有给出原因') };
      }
    }
  }

  private call(id: string, tool: string, args: Args) {
    this.calls.set(id, { tool, args });
    if (tool === 'Bash') this.hooks.log('cmd', redact(this.describe(tool, args)));
    if (tool === 'TodoWrite' && Array.isArray(args['todos']))
      this.hooks.steps(
        args['todos'].map((t) => ({ label: t.content, done: t.status === 'completed' })),
      );
  }

  private result(id: string, failed: boolean, text: string, raw: unknown) {
    const call = this.calls.get(id);
    // 被打断的操作会带回一段英文说明，不是真正的输出
    if (!call || this.stopping) return;
    this.calls.delete(id);
    const { tool, args } = call;
    const what = redact(this.describe(tool, args));
    const refused = this.refused.get(id);
    if (refused !== undefined)
      return this.hooks.log(
        'warn',
        tool === 'Bash' ? `命令未执行：${refused}` : `${what} 未执行：${refused}`,
      );
    if (tool === 'Bash') {
      const shown = redact(
        tail(text.replace(/^Exit code \d+\n?|^\(Bash completed with no output\)$/, '')),
      );
      const code = /^Exit code (\d+)/.exec(text)?.[1];
      if (failed)
        this.hooks.log(
          'warn',
          [code ? `退出码 ${code}` : '没有执行成功', shown].filter(Boolean).join('\n'),
        );
      else if (shown) this.hooks.log('info', shown);
      return;
    }
    if (EDITS.has(tool))
      return this.hooks.log(failed ? 'warn' : 'ok', `${failed ? '未能修改' : '修改'} ${what}`);
    if (tool === 'TaskCreate' || tool === 'TaskUpdate') return this.step(tool, args, raw);
    if (FILES.has(tool) || ['TodoWrite', 'TaskGet', 'TaskList', 'ToolSearch'].includes(tool))
      return;
    this.hooks.log(failed ? 'warn' : 'info', `${failed ? '工具执行失败' : '使用工具'}：${what}`);
  }

  private step(tool: string, args: Args, raw: unknown) {
    if (tool === 'TaskCreate') {
      const task = (raw as { task?: { id: string; subject: string } } | undefined)?.task;
      if (!task) return;
      this.tasks.set(task.id, { label: task.subject, done: false });
    } else {
      const id = String(args['taskId']);
      const task = this.tasks.get(id);
      if (!task) return;
      if (args['status'] === 'deleted') this.tasks.delete(id);
      else
        this.tasks.set(id, {
          label: String(args['subject'] ?? task.label),
          done: args['status'] ? args['status'] === 'completed' : task.done,
        });
    }
    this.hooks.steps([...this.tasks.values()]);
  }
}

const reasons: Record<string, string> = {
  rate_limit: '请求太频繁或额度用完',
  overloaded: '服务繁忙',
  server_error: '服务出错',
  authentication_failed: '登录失效',
};

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
      : '';

interface Usage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}
const count = (u: Usage) =>
  (u.input_tokens ?? 0) +
  (u.output_tokens ?? 0) +
  (u.cache_creation_input_tokens ?? 0) +
  (u.cache_read_input_tokens ?? 0);

/** 使用者在终端里给命令套了函数或别名时，返回能沿用它的启动命令 */
async function shellOverride(name: string): Promise<string | null> {
  const shell = process.env['SHELL'] ?? '';
  if (!/\/(zsh|bash)$/.test(shell)) return null;
  const out = await exec(shell, ['-ic', `type ${name}`], {
    timeout: 20_000,
    env: { ...process.env, LC_ALL: 'C' },
  }).then(
    (r) => r.stdout,
    (e) => String(e.stdout ?? ''),
  );
  const custom = new RegExp(`^${name} is (a shell function|a function|an alias|aliased)`, 'm');
  return custom.test(out) ? `${basename(shell)} -ic '${name} "$@"' ${name}` : null;
}

async function readCapabilities(): Promise<Capability[]> {
  const base = { engines: ['claude' as const] };
  const skills: Capability[] = [];
  const dir = join(STATE, 'skills');
  for (const name of await readdir(dir).catch(() => [])) {
    const text = await readFile(join(dir, name, 'SKILL.md'), 'utf8').catch(() => null);
    if (text === null) continue;
    const about =
      /^description:\s*(?:[>|][+-]?\s*\n\s+)?(.+)$/m.exec(text)?.[1].replace(/^["']|["']$/g, '') ??
      '';
    skills.push({ ...base, name, kind: 'skill', source: '用户目录', status: 'ok', note: about });
  }
  // 配置里可能有密钥，只取服务名
  const main = await readFile(MAIN, 'utf8').then(JSON.parse, () => ({}));
  const servers = Object.keys(main.mcpServers ?? {}).map((name): Capability => ({
    ...base,
    name,
    kind: 'mcp',
    source: '用户配置',
    status: 'configured',
    note: '',
  }));
  return [...skills, ...servers];
}
