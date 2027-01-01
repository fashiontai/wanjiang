import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import type {
  Agent,
  EngineId,
  EnginePatch,
  GroupDraft,
  Plan,
  RetryMode,
  WorkEvent,
} from '../../shared/model.ts';
import { messageOf, UserError } from './errors.ts';
import type { NewPlan, NewTask, ProjectPatch, Workshop } from './workshop.ts';

const SNAPSHOT_EVENTS = 5000;
const COOKIE = 'wanjiang';
/** 心跳间隔。界面超过两次没收到就判定断线，不依赖连接自己报错 */
const BEAT_MS = 5000;

type Body = Record<string, unknown>;
const str = (b: Body, key: string) => {
  const v = b[key];
  if (typeof v !== 'string') throw new UserError(`参数 ${key} 应该是文字`);
  return v;
};
const obj = <T>(b: Body, key: string) => {
  const v = b[key];
  if (!v || typeof v !== 'object') throw new UserError(`缺少参数 ${key}`);
  return v as T;
};

/** 界面能下达的全部命令 */
const commands: Record<string, (w: Workshop, b: Body) => unknown> = {
  createTask: (w, b) => w.createTask(obj<NewTask>(b, 'task')),
  createPlan: (w, b) => w.createPlan(obj<NewPlan>(b, 'plan')),
  confirmPlan: (w, b) => w.confirmPlan(str(b, 'approvalId'), obj<Plan>(b, 'plan')),
  unblock: (w, b) => w.unblock(str(b, 'taskId')),
  looked: (w, b) => w.looked(str(b, 'taskId')),
  acknowledge: (w, b) => w.acknowledge(str(b, 'taskId')),
  allow: (w, b) => w.allow(str(b, 'taskId')),
  repair: (w, b) => w.repair(str(b, 'taskId'), ''),
  pause: (w, b) => w.pause(str(b, 'taskId')),
  resume: (w, b) => w.resume(str(b, 'taskId')),
  cancel: (w, b) => w.cancel(str(b, 'taskId')),
  retry: (w, b) =>
    w.retry(
      str(b, 'taskId'),
      str(b, 'mode') === 'fresh' ? 'fresh' : ('continue' satisfies RetryMode),
    ),
  send: (w, b) => w.send(str(b, 'taskId'), str(b, 'text')),
  approve: (w, b) => w.decide(str(b, 'id'), true),
  reject: (w, b) => w.decide(str(b, 'id'), false, str(b, 'reason')),
  addProject: (w, b) => w.addProject(str(b, 'path'), str(b, 'note')),
  setProject: (w, b) => w.setProject(str(b, 'id'), obj<ProjectPatch>(b, 'patch')),
  setVerify: (w, b) => w.setVerify(str(b, 'taskId'), str(b, 'command')),
  verify: (w, b) => w.verify(str(b, 'taskId')),
  setReviewer: (w, b) => w.setReviewer(str(b, 'taskId'), str(b, 'reviewerId') || null),
  dismiss: (w, b) => w.dismiss(str(b, 'taskId'), str(b, 'findingId'), str(b, 'reason')),
  pursue: (w, b) => w.pursue(str(b, 'taskId')),
  saveGroup: (w, b) => w.saveGroup(obj<GroupDraft>(b, 'draft')),
  saveAgent: (w, b) => w.saveAgent(obj<Agent>(b, 'agent')),
  removeWorktree: (w, b) => w.removeWorktree(str(b, 'id')),
  setEngine: (w, b) => w.setEngine(str(b, 'id') as EngineId, obj<EnginePatch>(b, 'patch')),
  checkEngine: (w, b) => w.checkEngine(str(b, 'id') as EngineId),
  setLimit: (w, b) => w.setLimit(Number(b['limit'])),
};

export interface HttpOptions {
  token: string;
  port: number;
  /** 构建好的界面目录，没有就只提供接口 */
  web: string;
}

export function createApp(w: Workshop, { token, port, web }: HttpOptions): Hono {
  const app = new Hono();
  const secret = Buffer.from(token);
  const same = (given: string | undefined) => {
    const g = Buffer.from(given ?? '');
    return g.length === secret.length && timingSafeEqual(g, secret);
  };
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  app.use(async (c, next) => {
    // 只认本机地址，防止恶意网页用域名重绑定绕进来
    if (!hosts.has(c.req.header('host') ?? '')) return c.text('不允许的访问地址', 403);
    const origin = c.req.header('origin');
    if (origin && !hosts.has(origin.replace(/^http:\/\//, ''))) return c.text('不允许的来源', 403);
    return next();
  });

  app.get('/auth', (c) => {
    if (!same(c.req.query('token')))
      return c.text('访问令牌不对，请使用启动时终端里显示的地址', 401);
    setCookie(c, COOKIE, token, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
    });
    return c.redirect('/');
  });

  app.use('/api/*', async (c, next) => {
    const bearer = c.req.header('authorization')?.replace(/^Bearer /, '');
    if (!same(bearer) && !same(getCookie(c, COOKIE)))
      return c.json({ error: '没有访问权限，请使用启动时终端里显示的地址打开' }, 401);
    return next();
  });

  app.get('/api/state', (c) =>
    c.json({ ...w.state, events: w.state.events.slice(-SNAPSHOT_EVENTS) }),
  );

  app.get('/api/events', (c) => {
    let last = Number(c.req.header('last-event-id') ?? c.req.query('after') ?? 0);
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      const queue: WorkEvent[] = [];
      let wake = () => {};
      const off = w.subscribe((e) => {
        queue.push(e);
        wake();
      });
      stream.onAbort(() => {
        off();
        wake();
      });
      // 先补断线期间的，再接实时的；两边可能重叠，按序号去重
      queue.unshift(...w.state.events.filter((e) => e.seq > last));
      await stream.writeSSE({ event: 'beat', data: '' });
      while (!stream.aborted) {
        for (let e = queue.shift(); e; e = queue.shift()) {
          if (e.seq <= last) continue;
          last = e.seq;
          await stream.writeSSE({ id: String(e.seq), data: JSON.stringify(e) });
        }
        const beat = await new Promise<boolean>((done) => {
          const timer = setTimeout(done, BEAT_MS, true);
          wake = () => {
            clearTimeout(timer);
            done(false);
          };
          if (queue.length || stream.aborted) wake();
        });
        if (beat) await stream.writeSSE({ event: 'beat', data: '' });
      }
    });
  });

  app.post('/api/commands/:name', async (c) => {
    const run = Object.hasOwn(commands, c.req.param('name'))
      ? commands[c.req.param('name')]
      : undefined;
    if (!run) return c.json({ error: '没有这个命令' }, 404);
    try {
      const body = await c.req.json<Body>();
      return c.json({ result: (await run(w, body)) ?? null });
    } catch (e) {
      if (e instanceof UserError) return c.json({ error: e.message }, 400);
      console.error(e);
      return c.json({ error: `操作没有完成：${messageOf(e)}` }, 500);
    }
  });
  app.all('/api/*', (c) => c.json({ error: '没有这个接口' }, 404));

  if (existsSync(web)) {
    app.use(serveStatic({ root: web }));
    app.get('*', serveStatic({ root: web, path: 'index.html' }));
  } else {
    app.get('*', (c) => c.text('界面还没有构建。请先在仓库根目录运行 pnpm build。', 404));
  }
  return app;
}
