import { makeAgent } from '../../shared/agents.ts';
import type { Engine, Group, WorkEvent, WorkState } from '../../shared/model.ts';
import { applyEvent } from '../../shared/reducer.ts';

const engines: Engine[] = [
  {
    id: 'codex',
    name: 'Codex',
    via: 'app-server',
    version: '',
    command: 'codex app-server',
    status: 'checking',
    detail: '',
    models: [],
  },
  {
    id: 'agy',
    name: 'agy',
    via: 'ACP',
    version: '',
    command: 'agy acp --process-per-session',
    status: 'checking',
    detail: '',
    models: [],
  },
  {
    id: 'claude',
    name: 'Claude Code',
    via: 'Agent SDK',
    version: '',
    command: 'claude',
    status: 'checking',
    detail: '',
    models: [],
  },
];

const group: Group = {
  id: 'default',
  name: '开发小组',
  goal: '把任务做对，一次只做一件事',
  leadId: 'lead',
  projectId: '',
  memory: [],
  checks: [],
  limits: ['推送和合并只由平台执行'],
  knowledge: ['仓库 AGENTS.md'],
  crossReview: false,
  fresh: false,
};

/** 空白的真实工作区：没有项目和任务，只有一个可以改的默认小组 */
const blank = (): WorkState => ({
  seq: 0,
  limit: 3,
  projects: [],
  engines,
  groups: [group],
  agents: [
    makeAgent({
      id: 'lead',
      name: '统筹',
      role: 'lead',
      groupId: 'default',
    }),
    makeAgent({ id: 'dev-1', name: '开发 1', role: 'builder', groupId: 'default' }),
  ],
  tasks: [],
  approvals: [],
  worktrees: [],
  capabilities: [],
  history: [],
  events: [],
});

/** 从事件日志算出当前状态。事件列表最后再挂上，避免每一步都复制一遍。 */
export function replay(events: WorkEvent[]): WorkState {
  const state = events.reduce((s, e) => ({ ...applyEvent(s, e), events: [] }), blank());
  // 拆解开放之前存下的介绍，已经不对了
  const agents = state.agents.map((x) =>
    x.motto === '自动拆任务在第三阶段开放' ? { ...x, motto: '派活，不写代码' } : x,
  );
  return { ...state, agents, events };
}
