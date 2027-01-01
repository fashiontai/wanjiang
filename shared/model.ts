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
/** human 是使用者亲自看过 */
export type EvidenceKind = 'test' | 'shot' | 'video' | 'review' | 'human';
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

/** 引擎自己报告的可选模型 */
export interface EngineModel {
  id: string;
  name: string;
  /** 厂商写的说明，原文照搬 */
  note: string;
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
  /** 没读到时为空，界面改成手动填写 */
  models: EngineModel[];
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
  /** 像是被沙箱拦下的，不一定是代码的问题 */
  suspect: boolean;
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

/** 复现文件。只能是仓库里没有的新文件 */
export interface ReproFile {
  path: string;
  content: string;
}
/** pending 等平台重跑；其余是重跑后的判定，只有 confirmed 会拦住任务 */
export type FindingVerdict = 'pending' | 'confirmed' | 'unproven' | 'flaky' | 'blocked';
/** open 等开发者改；disputed 开发者不认同，等使用者裁决 */
export type FindingStatus = 'open' | 'fixed' | 'disputed' | 'dismissed';

/** 一条评审意见 */
export interface Finding {
  id: string;
  title: string;
  /** 违反了哪条验收标准，或破坏了哪个原有行为 */
  violates: string;
  command: string;
  files: ReproFile[];
  expected: string;
  /** 问题存在时，命令输出里一定会出现的一段原文 */
  proof: string;
  verdict: FindingVerdict;
  /** 平台重跑得到的说明和输出 */
  note: string;
  output: string;
  status: FindingStatus;
  /** 异议或忽略的理由 */
  reason: string;
}

/** 一次评审。没交回合格的结果时 missing 写明原因，不能当作通过 */
export interface Review {
  id: string;
  commit: string;
  reviewerId: string;
  engine: EngineId;
  sameEngine: boolean;
  checked: string[];
  missing: string | null;
  tokens: number;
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
  /** 谁来评审，null 表示不评审 */
  reviewerId: string | null;
  reviews: Review[];
  findings: Finding[];
  /** 平台自动退回过几轮。使用者重新开口后从 0 算起 */
  rounds: number;
  /** plan 是主管在拆解，不改代码，也不算交付 */
  kind: 'build' | 'plan';
  /** 由哪次拆解产生，直接下达的为 null */
  planId: string | null;
  /** 需要使用者亲自看什么，空字符串表示不需要 */
  manual: string;
  /** 前面的任务没有并入，使用者仍然让它开工 */
  released: boolean;
  /** 并入集成分支后的提交。并入不等于交付 */
  merged: string | null;
  /** 高风险的任务要使用者放行才并入，只对这个提交有效 */
  allowed: string | null;
  /** 带入别人的改动时冲突的文件，等开发者解决 */
  conflict: string[];
}

export interface PlanItem {
  id: string;
  title: string;
  /** 执行的 Agent 看不到拆解过程，要单独拿出来也能看懂 */
  description: string;
  assigneeId: string;
  deps: string[];
  acceptance: string[];
  /** 仓库里的相对路径 */
  scope: string[];
  /** 怎么验证，二选一：一条命令，或者需要使用者看什么 */
  verify: string;
  manual: string;
  risk: Risk;
}

export interface Plan {
  goal: string;
  groupId: string;
  projectId: string;
  /** 主管对拆法的说明 */
  summary: string;
  /** 每个任务做完都评审 */
  review: boolean;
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
  /** 改动从这里算起。带入集成分支的新改动后会跟着移动 */
  base: string;
  /** 没有被 Agent 改过的原始提交，初始化命令只在这里直接运行 */
  origin: string;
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

export type EnginePatch = Partial<
  Pick<Engine, 'status' | 'command' | 'version' | 'detail' | 'models'>
>;

export type EventBody =
  | { type: 'task.created'; task: Task }
  | { type: 'task.stage'; stage: Stage; steps: Step[] }
  | { type: 'task.assigned'; assigneeId: string }
  | { type: 'run.started'; attempt: number; mode: RetryMode }
  | { type: 'run.state'; state: RunState; error?: string }
  | { type: 'step.done'; index: number }
  | { type: 'activity'; text: string }
  | { type: 'log'; level: LogLevel; text: string }
  | { type: 'chat'; from: 'you' | 'agent' | 'platform'; text: string; queued?: boolean }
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
  /** 默认小组已经补齐过，以后不再自动加人 */
  | { type: 'crew.ready' }
  | { type: 'memory.added'; groupId: string; text: string }
  | { type: 'worktree.created'; worktree: Worktree }
  | { type: 'worktree.setup'; id: string; command: string | null }
  | { type: 'worktree.check'; id: string; check: Worktree['check'] }
  | { type: 'worktree.removed'; id: string }
  /** 换了验证命令，之前的结果都作废 */
  | { type: 'task.verify'; command: string }
  | { type: 'baseline'; run: CheckRun }
  | { type: 'task.reviewer'; reviewerId: string | null }
  /** 一次评审结束，连同它提出的意见 */
  | { type: 'review'; review: Review; findings: Finding[] }
  | { type: 'finding'; id: string; patch: Partial<Finding> }
  | { type: 'round'; count: number }
  | { type: 'task.released' }
  | { type: 'task.merged'; commit: string }
  | { type: 'task.allowed'; commit: string }
  | { type: 'conflict'; files: string[] }
  /** 平台只是把别人的改动合了进来，原来的评审和查看结论继续有效 */
  | { type: 'carried'; from: string; to: string }
  /** 使用者批准了整个方案 */
  | { type: 'delivered' }
  /** 只给了回答的任务，使用者看过后结束。没有改动，不算交付 */
  | { type: 'task.closed' }
  | { type: 'worktree.base'; id: string; base: string }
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
