import type { Agent, EngineId, Role, Shape } from './model.ts';

export const COLORS = [
  '#4b8dff',
  '#ff8a3d',
  '#35b779',
  '#f2b91d',
  '#a06bff',
  '#ff6fa5',
  '#22b8a6',
  '#ff6659',
  '#8ccf3f',
  '#b48a6c',
];

const MODELS: Record<EngineId, string> = { codex: '引擎默认', claude: '引擎默认', agy: '引擎默认' };
const MOTTO: Record<Role, string> = {
  lead: '派活，不写代码',
  explorer: '先读懂再动手',
  builder: '一次只做一件事',
  tester: '把每个按钮点一遍',
  reviewer: '专挑毛病',
  recorder: '留下操作录屏',
  triage: '听用户怎么说',
};
const LOOK: Record<Role, [Shape, number]> = {
  lead: ['plus', 2],
  explorer: ['diamond', 5],
  builder: ['hex', 3],
  tester: ['house', 1],
  reviewer: ['circle', 8],
  recorder: ['arch', 6],
  triage: ['square', 0],
};

export function makeAgent(p: Partial<Agent> & { id: string; name: string; role: Role }): Agent {
  const [shape, color] = LOOK[p.role];
  const engine = p.engine ?? 'codex';
  return {
    motto: MOTTO[p.role],
    groupId: null,
    engine,
    model: MODELS[engine],
    shape,
    color: COLORS[color],
    instructions: `${p.name ? `你负责「${p.name}」的工作。` : ''}先复述目标，再动手；只改任务范围内的文件。`,
    skills: p.role === 'reviewer' ? ['code-review'] : p.role === 'tester' ? ['test-runner'] : [],
    mcp: [],
    permission: p.role === 'builder' ? 'write' : 'read',
    ...p,
  };
}
