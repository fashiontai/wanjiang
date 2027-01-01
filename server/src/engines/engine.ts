import type {
  Capability,
  EngineModel,
  EngineStatus,
  LogLevel,
  Permission,
  Step,
} from '../../../shared/model.ts';

export interface EngineReport {
  status: EngineStatus;
  version: string;
  detail: string;
  capabilities: Capability[];
  /** 读不到不影响使用，界面会改成手动填写 */
  models?: EngineModel[];
}

export interface RunInput {
  command: string;
  cwd: string;
  /** 主仓库，工作树从它分出来 */
  repo: string;
  text: string;
  /** 有值时续接原会话 */
  sessionId: string | null;
  /** null 表示用引擎默认模型 */
  model: string | null;
  permission: Permission;
  instructions: string;
  env: Record<string, string>;
  /** 万匠的数据目录，引擎不应该读到里面的令牌和数据库 */
  home: string;
  /** 启动过程中要停下时触发 */
  signal: AbortSignal;
}

export interface RunResult {
  status: 'completed' | 'interrupted' | 'failed';
  error: string;
}

/** 引擎在一次执行里报告的事情。界面上的状态只能来自这里。 */
export interface RunHooks {
  /** mark 是进程命令行里一定会有的文字，重启后靠它认出残留进程。不填就用启动命令的最后一段 */
  process(pid: number, mark?: string): void;
  session(id: string): void;
  /** 引擎确认这一轮已经开始 */
  started(): void;
  /** 引擎开始处理输入。在此之前被打断，输入可能丢失 */
  acked(): void;
  log(level: LogLevel, text: string): void;
  /** raw 是没有打码的原文，只用来解析结构化结果，不能保存或显示 */
  say(text: string, raw: string): void;
  steps(steps: Step[]): void;
  /** 用量。引擎按会话还是按轮次累计，由 usageScope 说明 */
  usage(tokens: number): void;
  approve(request: { title: string; command: string; reason: string }): Promise<boolean>;
}

export interface EngineRun {
  /** 这一轮结束时兑现，不会拒绝 */
  readonly result: Promise<RunResult>;
  /** 运行中追加消息，引擎没有接收时返回 false */
  send(text: string): Promise<boolean>;
  /** 请求打断。引擎在限定时间内确认时返回 true */
  interrupt(): Promise<boolean>;
  /** 结束引擎进程和它启动的全部命令 */
  close(): Promise<void>;
}

export interface EngineAdapter {
  usageScope: 'session' | 'turn';
  check(command: string, projectPaths: string[]): Promise<EngineReport>;
  run(input: RunInput, hooks: RunHooks): Promise<EngineRun>;
}
