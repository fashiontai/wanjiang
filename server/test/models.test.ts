import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_MODEL, makeAgent } from '../../shared/agents.ts';
import { groupFromDraft } from '../../shared/groups.ts';
import { parseModels } from '../src/engines/agy.ts';
import { replay } from '../src/seed.ts';

test('agy 的模型列表：只认「编号 制表符 名字」，提示文字不算', () => {
  const out = 'Fetching available models...\ngemini-4-neon-low\tGemini Neon (Low)\n\n';
  assert.deepEqual(parseModels(out), [
    { id: 'gemini-4-neon-low', name: 'Gemini Neon (Low)', note: '' },
  ]);
  assert.deepEqual(parseModels('请先登录\n'), []);
});

test('在小组里给成员换引擎：模型回到默认；没换就保留', () => {
  const state = replay([]);
  const dev = { ...makeAgent({ id: 'd', name: '甲', role: 'builder' }), model: 'gpt-x' };
  const draft = (engine: 'codex' | 'agy') => ({
    id: null,
    name: '组',
    goal: '目标',
    projectId: '',
    leadId: null,
    members: [{ ...dev, engine }],
    crossReview: false,
    checks: [],
    limits: [],
    knowledge: [],
  });
  const model = (engine: 'codex' | 'agy') =>
    groupFromDraft({ ...state, agents: [dev] }, draft(engine), () => 'u').agents.at(-1)!.model;
  assert.equal(model('codex'), 'gpt-x');
  assert.equal(model('agy'), DEFAULT_MODEL);
});
