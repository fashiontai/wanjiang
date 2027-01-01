/**
 * 领域模型与事件格式，界面和本机服务共用。
 * 服务端由 Node 直接运行，所以这里只用能被直接擦除的 TypeScript 语法，不写 enum 和 namespace。
 */

export const STAGES = ['planned', 'building', 'verifying', 'review', 'done'] as const;
export type Stage = (typeof STAGES)[number];

export type RunState =
  | 'queued'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'resuming'
  | 'cancelling'
  | 'cancelled'
  | 'failed'
  | 'interrupted'
  | 'waiting'
  | 'collecting'
  | 'finished';

export type EngineId = 'codex' | 'claude' | 'agy';
export type EngineStatus =
  | 'ready'
  | 'checking'
  | 'missing'
  | 'signed-out'
  | 'untested-version'
  | 'custom-launch'
  | 'unsupported';
export type Role = 'lead' | 'explorer' | 'builder' | 'tester' | 'reviewer' | 'recorder' | 'triage';
export type Shape = 'circle' | 'square' | 'hex' | 'arch' | 'shield' | 'diamond' | 'plus' | 'house';
export type Permission = 'read' | 'write' | 'ask';
export type Risk = 'low' | 'high';
export type EvidenceKind = 'test' | 'shot' | 'video' | 'review';
export type ApprovalKind = 'plan' | 'danger' | 'delivery';
export type RetryMode = 'continue' | 'fresh';
export type LogLevel = 'info' | 'cmd' | 'ok' | 'warn' | 'error';

export interface Project {
  id: string;
  name: string;
  branch: string;
  note: string;
  /** 仓库在本机的绝对路径，演示数据里为空 */
  path: string;
  /** 开工前在工作树里运行的命令，空字符串表示不需要 */
  setup: string;
  /** 验证命令在断网沙箱里运行。关掉后每次运行前先问使用者 */
  fenced: boolean;
  /** 断网时仍允许连接的本机端口，例如本机数据库 */
  ports: number[];
}

export interface Engine {
  id: EngineId;
  name: string;
  via: string;
  version: string;
  command: string;
  status: EngineStatus;
  /** 不可用时的具体原因 */
  detail: string;
}

export interface Agent {
  id: string;
  name: string;
  motto: string;
  role: Role;
  groupId: string | null;
  engine: EngineId;
  model: string;
  shape: Shape;
  color: string;
  instructions: string;
  skills: string[];
  mcp: string[];
  permission: Permission;
}

export interface Memory {
  text: string;
  fresh: boolean;
}

export interface Group {
  id: string;
  name: string;
  goal: string;
  leadId: string;
  projectId: string;
  memory: Memory[];
  checks: string[];
  limits: string[];
  knowledge: string[];
  crossReview: boolean;
  fresh: boolean;
}

export interface Step {
  label: string;
  done: boolean;
}

export interface FileChange {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  /** 统一差异格式，每行以 + / - / 空格 / @@ 开头 */
  patch: string;
}

/** 平台运行一次验证命令的结果 */
export interface CheckRun {
  command: string;
  /** 被结束或没能启动时为 null */
  code: number | null;
  ok: boolean;
  /** 一句话结果，例如「通过」「失败（退出码 1）」 */
  result: string;
  seconds: number;
  /** 最后若干行输出 */
  output: string;
  fenced: boolean;
}

export interface Evidence {
  id: string;
  kind: EvidenceKind;
  title: string;
  ok: boolean;
  commit: string;
  summary: string;
  cases?: { name: string; ok: boolean; ms: number }[];
  seconds?: number;
  /** 真实工作区里由平台运行得到的结果 */
  run?: CheckRun;
}

export interface Task {
  id: string;
  title: string;
  description: string;
  groupId: string;
  projectId: string;
  stage: Stage;
  state: RunState;
  assigneeId: string;
  risk: Risk;
  attempt: number;
  steps: Step[];
  activity: string;
  startedAt: number | null;
  workedMs: number;
  acceptance: string[];
  scope: string[];
  deps: string[];
  commit: string | null;
  changes: FileChange[];
  evidence: Evidence[];
  requires: EvidenceKind[];
  error: string | null;
  deliveredAt: number | null;
  /** 引擎的会话编号，用来在新进程里续接 */
  sessionId: string | null;
  tokens: number;
  /** 验证命令，由平台运行。空字符串表示不验证 */
  verify: string;
  /** 开工前在原始代码上试跑的结果 */
  baseline: CheckRun | null;
}

export interface PlanItem {
  id: string;
  title: string;
  assigneeId: string;
  deps: string[];
  acceptance: string;
  scope: string;
  risk: Risk;
}

export interface Plan {
  goal: string;
  groupId: string;
  projectId: string;
  items: PlanItem[];
}

export interface Approval {
  id: string;
  kind: ApprovalKind;
  title: string;
  groupId: string;
  taskId: string | null;
  risk: Risk;
  /** 交付审批只对这个提交有效 */
  commit: string | null;
  command: string | null;
  detail: string;
  /** 平台自己要运行命令，不是 Agent 提出的。不同意时不用告诉 Agent */
  byPlatform?: boolean;
  plan: Plan | null;
  requestedAt: number;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  resolvedAt: number | null;
  reason: string;
}

export interface Worktree {
  id: string;
  taskId: string;
  projectId: string;
  branch: string;
  base: string;
  port: number;
  merged: boolean;
  path: string;
  /** 这个工作树开工时用的初始化命令。null 表示还没初始化，Agent 也还没动过它 */
  setup: string | null;
  /** 平台验证专用的另一个工作树。at 是装依赖时所在的提交 */
  check: { path: string; at: string } | null;
}

export interface GroupDraft {
  id: string | null;
  name: string;
  goal: string;
  projectId: string;
  leadId: string | null;
  members: {
    id: string | null;
    name: string;
    role: Role;
    engine: EngineId;
    shape: Shape;
    color: string;
  }[];
  crossReview: boolean;
  checks: string[];
  limits: string[];
  knowledge: string[];
}
export const DRAFT_SECTIONS = ['goal', 'roles', 'flow', 'checks', 'limits', 'knowledge'] as const;
export type DraftSection = (typeof DRAFT_SECTIONS)[number];

export interface Capability {
  name: string;
  kind: 'skill' | 'mcp' | 'rules';
  engines: EngineId[];
  source: string;
  status: 'ok' | 'configured' | 'offline' | 'ignored';
  note: string;
}

export type EnginePatch = Partial<Pick<Engine, 'status' | 'command' | 'version' | 'detail'>>;

export type EventBody =
  | { type: 'task.created'; task: Task }
  | { type: 'task.stage'; stage: Stage; steps: Step[] }
  | { type: 'task.assigned'; assigneeId: string }
  | { type: 'run.started'; attempt: number; mode: RetryMode }
  | { type: 'run.state'; state: RunState; error?: string }
  | { type: 'step.done'; index: number }
  | { type: 'activity'; text: string }
  | { type: 'log'; level: LogLevel; text: string }
  | { type: 'chat'; from: 'you' | 'agent'; text: string; queued?: boolean }
  | { type: 'changes'; commit: string; files: FileChange[] }
  | { type: 'evidence'; evidence: Evidence }
  | { type: 'approval.requested'; approval: Approval }
  | {
      type: 'approval.resolved';
      approvalId: string;
      status: 'approved' | 'rejected' | 'expired';
      reason: string;
    }
  | { type: 'group.saved'; group: Group; agents: Agent[] }
  | { type: 'agent.saved'; agent: Agent }
  | { type: 'memory.added'; groupId: string; text: string }
  | { type: 'worktree.created'; worktree: Worktree }
  | { type: 'worktree.setup'; id: string; command: string | null }
  | { type: 'worktree.check'; id: string; check: Worktree['check'] }
  | { type: 'worktree.removed'; id: string }
  /** 换了验证命令，之前的结果都作废 */
  | { type: 'task.verify'; command: string }
  | { type: 'baseline'; run: CheckRun }
  | { type: 'engine.changed'; id: EngineId; patch: EnginePatch }
  | { type: 'limit.changed'; limit: number }
  | { type: 'project.saved'; project: Project }
  | { type: 'capabilities'; list: Capability[] }
  /** 引擎报告的计划，没有就不产生这个事件 */
  | { type: 'steps'; steps: Step[] }
  | { type: 'session'; sessionId: string }
  | { type: 'usage'; tokens: number }
  /** 平台发给引擎的一轮输入，以及引擎确认开始处理。没有确认的输入在恢复时要补发 */
  | { type: 'turn.input'; text: string }
  | { type: 'turn.acked' };

export type WorkEvent = EventBody & {
  seq: number;
  at: number;
  taskId: string | null;
  agentId: string | null;
};

export interface WorkState {
  seq: number;
  limit: number;
  projects: Project[];
  engines: Engine[];
  groups: Group[];
  agents: Agent[];
  tasks: Task[];
  approvals: Approval[];
  worktrees: Worktree[];
  capabilities: Capability[];
  /** 今天之前每天的交付数量，最后一项是昨天 */
  history: number[];
  events: WorkEvent[];
}
