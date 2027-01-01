import { DEFAULT_MODEL, makeAgent } from './agents.ts';
import type { Agent, EngineId } from './model.ts';

/** 干活优先用谁：审批打扰少的在前 */
const WORK: EngineId[] = ['codex', 'claude', 'agy'];
/** 评审优先用谁，实际会避开「开发 1」用的那家 */
const REVIEW: EngineId[] = ['agy', 'codex', 'claude'];

export const GUIDE = 'guide';

/**
 * 把默认小组补齐成 5 个人：主管、两个开发、审查、讲解。
 * 已经有的角色不再加；keep 里的成员是使用者改过的，原样保留。
 * 只按「装了哪些引擎」分配，不指定模型：各家模型名几周一换，能用哪些还和套餐有关。
 */
export function starterCrew(
  members: Agent[],
  ready: EngineId[],
  { groupId, keep }: { groupId: string; keep: Set<string> },
): Agent[] {
  const main = WORK.find((e) => ready.includes(e));
  if (!main) return members;
  const team = members.map((a) =>
    keep.has(a.id) || ready.includes(a.engine) ? a : { ...a, engine: main, model: DEFAULT_MODEL },
  );
  const devs = team.filter((a) => a.role === 'builder');
  const used = devs[0]?.engine ?? main;
  const check = REVIEW.find((e) => ready.includes(e) && e !== used) ?? main;
  const second = WORK.find((e) => ready.includes(e) && e !== used && e !== check) ?? used;
  const add = (p: Parameters<typeof makeAgent>[0]) => team.push(makeAgent({ ...p, groupId }));
  const have = (role: Agent['role']) => team.some((a) => a.role === role);

  if (!devs.length) add({ id: 'dev-1', name: '开发 1', role: 'builder', engine: main });
  if (devs.length < 2) add({ id: 'dev-2', name: '开发 2', role: 'builder', engine: second });
  if (!have('reviewer')) add({ id: 'reviewer', name: '审查', role: 'reviewer', engine: check });
  if (!have('explorer'))
    add({
      id: GUIDE,
      name: '讲解',
      role: 'explorer',
      engine: ready.includes(used) ? used : main,
      motto: '只读代码，回答问题',
      instructions:
        '你负责回答关于这个项目的问题，读者可能不会写代码。先看代码再回答，用大白话，先说结论；看到的和猜的要分开说。不修改任何文件。',
    });
  return team;
}
