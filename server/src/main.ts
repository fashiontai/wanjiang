import { relative, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { agy } from './engines/agy.ts';
import { claude } from './engines/claude.ts';
import { codex } from './engines/codex.ts';
import { messageOf, UserError } from './errors.ts';
import { openHome } from './home.ts';
import { createApp } from './http.ts';
import { EventStore } from './store.ts';
import { Workshop } from './workshop.ts';

const port = Number(process.env['WANJIANG_PORT'] ?? 4310);

async function main() {
  const home = openHome();
  const store = await EventStore.open(home.db);
  const workshop = await Workshop.open(store, home.dir, { codex, agy, claude });
  const web =
    relative(process.cwd(), resolve(import.meta.dirname, '../../web/dist/web/browser')) || '.';
  const app = createApp(workshop, { token: home.token, port, web });

  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, () => {
    console.log(`万匠已启动。数据目录：${home.dir}`);
    console.log(`打开：http://127.0.0.1:${port}/auth?token=${home.token}`);
  });
  server.on('error', async (e: NodeJS.ErrnoException) => {
    console.error(
      e.code === 'EADDRINUSE' ? `端口 ${port} 被占用，可以用 WANJIANG_PORT 换一个` : e.message,
    );
    await store.close();
    home.release();
    process.exit(1);
  });

  let stopping = false;
  const stop = async (code: number) => {
    if (stopping) return;
    stopping = true;
    console.log('正在停止，先结束运行中的引擎…');
    server.close();
    await workshop.shutdown().catch((e) => console.error(messageOf(e)));
    home.release();
    process.exit(code);
  };
  workshop.onFatal = (e) => {
    console.error(`事件写入失败，停止运行：${messageOf(e)}`);
    void stop(1);
  };
  process.on('SIGINT', () => void stop(0));
  process.on('SIGTERM', () => void stop(0));

  await workshop.start();
}

main().catch((e) => {
  console.error(e instanceof UserError ? e.message : e);
  process.exit(1);
});
