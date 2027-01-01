// 开发时把接口转给本机服务，并带上访问令牌。令牌只在这里读取，不进浏览器。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const home = process.env.QUNJIANG_HOME ?? join(homedir(), '.qunjiang');
const port = process.env.QUNJIANG_PORT ?? 4310;

export default {
  '/api': {
    target: `http://127.0.0.1:${port}`,
    changeOrigin: true,
    configure: (proxy) => {
      proxy.on('proxyReq', (req) => {
        req.removeHeader('origin');
        try {
          req.setHeader(
            'authorization',
            `Bearer ${readFileSync(join(home, 'token'), 'utf8').trim()}`,
          );
        } catch {
          // 服务还没启动过，没有令牌；界面会显示连不上
        }
      });
    },
  },
};
