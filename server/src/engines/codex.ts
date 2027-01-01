import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Capability, EngineModel, Permission } from '../../../shared/model.ts';
import { messageOf } from '../errors.ts';
import { redact, splitCommand, tail } from './command.ts';
import type {
  EngineAdapter,
  EngineReport,
  EngineRun,
  RunHooks,
  RunInput,
  RunResult,
} from './engine.ts';
import { Rpc } from './rpc.ts';

const exec = promisify(execFile);
/** 跑过接口验证的版本 */
const VERIFIED = /^0\.180\./;
const SCOPE: Record<string, string> = {
  user: '用户目录',
  repo: '项目目录',
  system: '引擎自带',
  admin: '管理员配置',
};

/** 只读角色不能写；「先问我」的角色对不在安全名单里的命令逐条请求审批 */
const policy = (permission: Permission) => ({
  approvalPolicy: permission === 'ask' ? 'untrusted' : 'on-request',
  sandboxPolicy:
    permission === 'read'
      ? { type: 'readOnly', networkAccess: false }
      : // 默认会放行系统临时目录，这里关掉，只允许写自己的工作树
        {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
});

/** 去掉引擎包在外面的 shell，只显示真正执行的命令 */
const plain = (command: string) => {
  const inner = /^\/bin\/(?:ba|z)?sh -l?c ([\s\S]*)$/.exec(command)?.[1] ?? command;
  return /^(['"])[\s\S]*\1$/.test(inner) ? inner.slice(1, -1) : inner;
};

async function connect(
  command: string,
  options: { cwd?: string; env?: Record<string, string> } = {},
) {
  const rpc = new Rpc(splitCommand(command), options);
  await rpc.call('initialize', {
    clientInfo: { name: 'wanjiang', title: '万匠', version: '0.0.0' },
    capabilities: null,
  });
  rpc.notify('initialized');
  return rpc;
}

export const codex: EngineAdapter = {
  usageScope: 'session',
  async check(command, projectPaths): Promise<EngineReport> {
    const none = { version: '', capabilities: [] };
    let version: string;
    try {
      const { stdout } = await exec(splitCommand(command)[0], ['--version'], { timeout: 10_000 });
      version = /\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? stdout.trim();
    } catch (e) {
      const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
      return {
        ...none,
        status: 'missing',
        detail: missing ? '找不到 codex 命令，请先安装' : messageOf(e),
      };
    }
    let rpc: Rpc | undefined;
    try {
      rpc = await connect(command);
      const { account, requiresOpenaiAuth } = await rpc.call('account/read', {});
      if (!account && requiresOpenaiAuth) {
        return {
          version,
          capabilities: [],
          status: 'signed-out',
          detail: '请在终端运行 codex login，再重新检测',
        };
      }
      const capabilities = await readCapabilities(rpc, projectPaths);
      const models = await readModels(rpc);
      return VERIFIED.test(version)
        ? { version, capabilities, models, status: 'ready', detail: '' }
        : {
            version,
            capabilities,
            models,
            status: 'untested-version',
            detail: '接口可能有变化，还没有验证过这个版本',
          };
    } catch (e) {
      return { version, capabilities: [], status: 'missing', detail: `启动失败：${messageOf(e)}` };
    } finally {
      await rpc?.close();
    }
  },

  async run(input, hooks): Promise<EngineRun> {
    const rpc = new Rpc(splitCommand(input.command), { cwd: input.cwd, env: input.env });
    if (rpc.child.pid) hooks.process(rpc.child.pid);
    input.signal.addEventListener('abort', () => void rpc.close());
    try {
      return await begin(rpc, input, hooks);
    } catch (e) {
      await rpc.close();
      throw e;
    }
  },
};

async function begin(rpc: Rpc, input: RunInput, hooks: RunHooks): Promise<EngineRun> {
  const { approvalPolicy, sandboxPolicy } = policy(input.permission);
  let threadId = '';
  let turnId = '';
  let acked = false;
  let lastError = '';
  /** 改文件的审批请求里没有路径，要从之前的事件里查 */
  const files = new Map<string, string>();
  const started = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<RunResult>();

  rpc.exited.then((why) => ended.resolve({ status: 'failed', error: `Codex ${why}` }));

  rpc.onNotice = (method, p) => {
    // 引擎可能自己开子会话，只认本任务的
    if (!threadId || p?.threadId !== threadId) return;
    switch (method) {
      case 'turn/started':
        turnId = p.turn.id;
        hooks.started();
        return started.resolve();
      case 'turn/plan/updated':
        return hooks.steps(
          p.plan.map((s: any) => ({ label: s.step, done: s.status === 'completed' })),
        );
      case 'thread/tokenUsage/updated':
        return hooks.usage(p.tokenUsage.total.totalTokens);
      case 'error':
        if (p.willRetry) hooks.log('warn', `${p.error.message}，引擎正在重试`);
        else lastError = p.error.message;
        return;
      case 'item/started':
        if (!acked && p.item.type !== 'userMessage') {
          acked = true;
          hooks.acked();
        }
        if (p.item.type === 'fileChange') files.set(p.item.id, paths(p.item));
        if (p.item.type === 'commandExecution') hooks.log('cmd', redact(plain(p.item.command)));
        return;
      case 'item/completed':
        return report(p.item, hooks);
      case 'turn/completed':
        return ended.resolve({
          status:
            p.turn.status === 'completed' || p.turn.status === 'interrupted'
              ? p.turn.status
              : 'failed',
          error: p.turn.error?.message ?? lastError,
        });
    }
  };

  rpc.onRequest = async (method, p) => {
    if (method === 'item/commandExecution/requestApproval') {
      const command = redact(plain(p.command ?? ''));
      const ok = await hooks.approve({
        title: p.networkApprovalContext ? '允许访问网络' : '执行需要批准的命令',
        command: command || (p.networkApprovalContext?.host ?? ''),
        reason: p.reason ?? '',
      });
      return { decision: ok ? 'accept' : 'decline' };
    }
    if (method === 'item/fileChange/requestApproval') {
      const ok = await hooks.approve({
        title: '修改文件',
        command: files.get(p.itemId) ?? p.grantRoot ?? '引擎没有说明是哪个文件',
        reason: p.reason ?? '',
      });
      return { decision: ok ? 'accept' : 'decline' };
    }
    hooks.log('warn', `引擎发来暂不支持的请求：${method}，已拒绝`);
    throw new Error('万匠暂不支持这个请求');
  };

  await rpc.call('initialize', {
    clientInfo: { name: 'wanjiang', title: '万匠', version: '0.0.0' },
    capabilities: null,
  });
  rpc.notify('initialized');
  // 不在这里传 sandbox：传了 Codex 会把仓库写进使用者配置的信任名单。沙箱改为每一轮指定
  const shared = {
    cwd: input.cwd,
    approvalPolicy,
    developerInstructions: input.instructions,
    ...(input.model ? { model: input.model } : {}),
  };
  const { thread } = input.sessionId
    ? await rpc.call('thread/resume', { threadId: input.sessionId, ...shared })
    : await rpc.call('thread/start', shared);
  threadId = thread.id;
  hooks.session(threadId);
  const { turn } = await rpc.call('turn/start', {
    threadId,
    cwd: input.cwd,
    approvalPolicy,
    sandboxPolicy,
    input: [{ type: 'text', text: input.text, text_elements: [] }],
  });
  turnId ||= turn.id;

  const within = <T>(p: Promise<T>, ms: number) =>
    Promise.race([
      p.then(() => true),
      new Promise<boolean>((r) => setTimeout(r, ms, false).unref()),
    ]);
  return {
    result: ended.promise,
    async send(text) {
      try {
        await started.promise;
        await rpc.call(
          'turn/steer',
          { threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }] },
          10_000,
        );
        return true;
      } catch {
        return false;
      }
    },
    async interrupt() {
      // 引擎确认开始之前发打断会报错
      if (!(await within(Promise.race([started.promise, ended.promise]), 5000))) return false;
      await rpc.call('turn/interrupt', { threadId, turnId }, 5000).catch(() => {});
      return within(ended.promise, 4000);
    },
    close: () => rpc.close(),
  };
}

const paths = (item: any): string => item.changes.map((c: any) => c.path).join('、');

function report(item: any, hooks: RunHooks) {
  switch (item.type) {
    case 'agentMessage':
      if (item.text?.trim()) hooks.say(redact(item.text.trim()), item.text);
      return;
    case 'commandExecution': {
      const out = redact(tail(item.aggregatedOutput ?? ''));
      if (item.status === 'declined') hooks.log('warn', '命令没有获得批准，未执行');
      else if (item.exitCode)
        hooks.log('warn', [`退出码 ${item.exitCode}`, out].filter(Boolean).join('\n'));
      else if (out) hooks.log('info', out);
      return;
    }
    case 'fileChange':
      hooks.log(
        item.status === 'completed' ? 'ok' : 'warn',
        `${item.status === 'completed' ? '修改' : '未能修改'} ${paths(item)}`,
      );
      return;
    case 'mcpToolCall':
      hooks.log(
        item.status === 'completed' ? 'info' : 'warn',
        `调用 ${item.server} 的 ${item.tool}`,
      );
      return;
    case 'webSearch':
      hooks.log('info', '搜索网页');
  }
}

/** 只读名称和来源。MCP 配置里可能有密钥，只取服务名。 */
async function readModels(rpc: Rpc): Promise<EngineModel[]> {
  try {
    const list: EngineModel[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await rpc.call('model/list', { cursor });
      for (const m of page.data)
        list.push({ id: m.id, name: m.displayName || m.id, note: m.description ?? '' });
      cursor = page.nextCursor ?? null;
    } while (cursor && list.length < 200);
    return list;
  } catch {
    return [];
  }
}

async function readCapabilities(rpc: Rpc, cwds: string[]): Promise<Capability[]> {
  const base = { engines: ['codex' as const] };
  const skills = await rpc.call('skills/list', { cwds: cwds.length ? cwds : [process.cwd()] });
  const list = new Map<string, Capability>();
  for (const s of skills.data.flatMap((d: any) => d.skills)) {
    list.set(`skill:${s.name}`, {
      ...base,
      name: s.name,
      kind: 'skill',
      source: SCOPE[s.scope] ?? s.scope,
      status: s.enabled ? 'ok' : 'offline',
      note: s.shortDescription || s.description,
    });
  }
  const { config } = await rpc.call('config/read', {});
  for (const name of Object.keys(config?.mcp_servers ?? {})) {
    list.set(`mcp:${name}`, {
      ...base,
      name,
      kind: 'mcp',
      source: '用户配置',
      status: 'configured',
      note: '',
    });
  }
  return [...list.values()];
}
