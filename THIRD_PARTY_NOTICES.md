# 第三方声明

群匠自己的代码使用 [Apache-2.0](LICENSE) 许可证。下面这些第三方组件各有各的许可证，不受群匠的许可证影响。

这个仓库只包含群匠的源码，不包含第三方组件的代码。组件在安装时从 npm 下载，许可证原文在各自的包里。

## 直接依赖

运行时用到的：

| 组件 | 用途 | 许可证 |
|---|---|---|
| [@anthropic-ai/claude-agent-sdk](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) | 和本机的 Claude Code 对话 | **不是开源许可证**，见下文 |
| [@electric-sql/pglite](https://github.com/electric-sql/pglite) | 内嵌数据库，包含 PostgreSQL | Apache-2.0 或 PostgreSQL License，其中的 PostgreSQL 源码是 PostgreSQL License |
| [hono](https://github.com/honojs/hono)、[@hono/node-server](https://github.com/honojs/node-server) | 本机服务 | MIT |
| [Angular](https://github.com/angular/angular)、[Angular CDK](https://github.com/angular/components) | 界面 | MIT |
| [RxJS](https://github.com/ReactiveX/rxjs) | 界面 | Apache-2.0 |
| [tslib](https://github.com/microsoft/tslib) | 界面 | 0BSD |

只在开发和构建时用到的：TypeScript、Angular CLI、Tailwind CSS、PostCSS、Vitest、jsdom、Prettier 和 `@types/node`，许可证以各自的包为准。

## 间接依赖

运行时的间接依赖使用 MIT、Apache-2.0、ISC、BSD-2-Clause、BSD-3-Clause 和 Unlicense 许可证。完整清单可以在安装后查看：

```bash
pnpm -C server licenses list --prod
pnpm -C web licenses list --prod
```

## Claude Agent SDK

`@anthropic-ai/claude-agent-sdk` 归 Anthropic PBC 所有，保留所有权利，使用时要遵守 [Anthropic 的法律条款](https://code.claude.com/docs/en/legal-and-compliance)。群匠的 Apache-2.0 许可证不包含对它的任何授权。

## 引擎

Codex CLI、agy 和 Claude Code 由你自己安装和登录，群匠不附带也不分发它们。通过群匠使用时，仍然要遵守各家的服务条款，并消耗你自己的额度。

Codex 是 OpenAI 的产品，agy 是 Google 的产品，Claude 和 Claude Code 是 Anthropic 的产品，相关名称和商标归各自所有者。群匠是独立项目，和这些公司没有从属、合作或背书关系。

## 参考

可复现评审和任务说明的思路参考了 [pstack](https://github.com/cursor/plugins/tree/main/pstack)（MIT），没有使用它的代码。
