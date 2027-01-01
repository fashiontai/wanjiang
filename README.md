# 群匠（Qunjiang）

让一群 AI Agent 像团队一样交付软件。

当前是第一阶段：高保真可交互原型。**全部是演示数据**，不调用任何真实引擎，不读写本机文件，刷新后重置。

## 运行

需要 Node 24.15 以上和 pnpm。

```bash
cd web
pnpm install
pnpm start
```

打开 http://localhost:4200 。

测试与构建：

```bash
pnpm ng test --watch=false
pnpm build
```

## 目录

| 位置 | 内容 |
|---|---|
| `web/src/app/core` | 领域模型、事件格式、状态归约、界面文案 |
| `web/src/app/demo` | 演示引擎和演示数据 |
| `web/src/app/ui` | 通用组件 |
| `web/src/app/pages` | 页面和业务弹窗 |

每个组件一个文件夹，逻辑、模板、样式分开放：`board.ts`、`board.html`、`board.css`（没有专属样式就不建 `.css`）。模板不写在 `.ts` 里。下拉、勾选、单选、数字框统一用 `ui/` 里的 `q-select`、`q-check`、`q-radios`、`q-number`，页面不直接写原生控件。

排版：

```bash
pnpm prettier --write "src/**/*.{ts,html,css}"
```

页面只依赖 `core/workbench.ts` 里的抽象类 `Workbench`。第二阶段新增一个连接本机服务的实现来替换 `DemoWorkbench`，页面不用改。
