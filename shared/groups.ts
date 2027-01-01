import { COLORS, DEFAULT_MODEL, makeAgent } from './agents.ts';
import type { Agent, Group, GroupDraft, WorkState } from './model.ts';

/** 把小组配置草稿变成小组和成员。没有指定主管时自动安排一位。 */
export function groupFromDraft(
  state: WorkState,
  draft: GroupDraft,
  uid: () => string,
): { group: Group; agents: Agent[] } {
  const find = (id: string | null) => state.agents.find((a) => a.id === id);
  const old = state.groups.find((g) => g.id === draft.id);
  const id = old?.id ?? `g-${uid()}`;
  const lead =
    find(draft.leadId) ??
    makeAgent({
      id: `lead-${uid()}`,
      name: `${draft.name}主管`,
      role: 'lead',
      color: COLORS[state.groups.length % COLORS.length],
    });
  const members = draft.members.map((m) => {
    const existing = find(m.id);
    return existing
      ? {
          ...existing,
          name: m.name,
          engine: m.engine,
          // 模型名各家不通用
          model: m.engine === existing.engine ? existing.model : DEFAULT_MODEL,
        }
      : makeAgent({ ...m, id: `ag-${uid()}` });
  });
  const group: Group = {
    id,
    name: draft.name,
    goal: draft.goal,
    leadId: lead.id,
    projectId: draft.projectId,
    memory: old?.memory ?? draft.limits.map((text) => ({ text, fresh: false })),
    checks: draft.checks,
    limits: draft.limits,
    knowledge: draft.knowledge,
    crossReview: draft.crossReview,
    fresh: !old,
  };
  return { group, agents: [lead, ...members].map((a) => ({ ...a, groupId: id })) };
}
