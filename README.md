# 群匠（Qunjiang）

让一群 AI Agent 像团队一样交付软件。

目前处于第二阶段：可以把任务直接交给某个 Agent，由本机的 Codex 或 agy 在独立的 Git 工作树里真实执行。Claude Code 尚未接入。

## 运行

需要 Node 24.15 以上、pnpm、Git，以及至少一个已经登录的引擎：Codex CLI 或 agy。

```bash
pnpm run setup
pnpm start
```

用终端里显示的地址打开，地址里带有访问令牌。数据默认放在 `~/.qunjiang`，可以用环境变量 `QUNJIANG_HOME` 和 `QUNJIANG_PORT` 修改位置和端口。

左上角可以切换两个工作区：

- **真实工作区**：任务由引擎真实执行，状态只来自引擎、Git 和你的操作。
- **演示工作区**：全部是示例数据，不调用引擎，刷新后重置。

## 它会对你的仓库做什么

- 每个任务新建一个分支 `qunjiang/n-编号` 和一个工作树，工作树放在数据目录里。
- Agent 只能写自己的工作树，不能提交和推送。一轮结束后由平台提交到上面的分支。
- 不修改你当前的分支和文件，不合并，不推送。
- 平台执行 Git 时不运行仓库钩子，因为钩子可能刚被 Agent 改过。
- 清理工作树只删除目录，分支保留。

两个引擎的保护程度不同：

| | Codex | agy |
|---|---|---|
| 只能写自己的工作树 | 引擎自带沙箱 | 群匠外加的系统沙箱，目前只支持 macOS |
| 命令联网 | 禁止，需要时来问你 | **没法在系统层面禁止**。常见的联网命令会先问你，但写在脚本里的拦不住 |
| 读取访问令牌和 `~/.ssh` 等凭证 | 能读，但不能联网发出去 | 禁止读取 |
| 读取钥匙串 | 未验证 | agy 登录要用系统的 `security` 命令，没有禁止；直接调用会先问你 |

在 macOS 以外，agy 没有沙箱，每条命令都会先问你。处理不信任的代码时，建议用 Codex，或把 Agent 的权限设为「每次改动都先问我」。

## 开发

两个终端分别运行：

```bash
node server/src/main.ts
```

```bash
pnpm -C web start
```

打开 http://localhost:4200 。开发代理会自动带上令牌。

```bash
pnpm test
```

| 位置 | 内容 |
|---|---|
| `shared` | 领域模型、事件格式、状态归约，界面和服务共用 |
| `server/src/workshop.ts` | 任务调度、审批、暂停恢复 |
| `server/src/engines` | 引擎接入：Codex、agy，以及外层系统沙箱 |
| `server/src/git.ts` | 工作树、提交和差异 |
| `web/src/app/live` | 连接本机服务 |
| `web/src/app/demo` | 演示引擎和演示数据 |
| `web/src/app/pages`、`ui` | 页面和通用组件 |

界面约定：

- 页面只依赖抽象类 `Workbench`，不关心数据来自哪里。
- 每个组件一个文件夹，逻辑、模板、样式分开放，模板不写在 `.ts` 里。
- 下拉、勾选、单选、数字框统一用 `q-select`、`q-check`、`q-radios`、`q-number`。
- 文案集中在 `web/src/app/core/zh.ts`。

排版：

```bash
pnpm -C web prettier --write "src/**/*.{ts,html,css}" "../{shared,server}/**/*.ts"
```
