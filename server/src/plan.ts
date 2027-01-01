import type { Agent, Engine, Plan, PlanItem, Task } from '../../shared/model.ts';
import { MAX_ITEMS } from '../../shared/plan.ts';
import { AnswerError, lastJson } from './review.ts';

const SHAPE = `\`\`\`json
{
  "summary": "一两句话说明为什么这样拆",
  "tasks": [
    {
      "id": "T1",
      "title": "一句话说清要做什么",
      "description": "背景、要做的事、不能动的地方。执行的人看不到这次讨论，也看不到别的任务",
      "assignee": "成员的名字",
      "deps": [],
      "acceptance": ["可以判断对错的标准，逐条写"],
      "scope": ["src/export"],
      "verify": { "command": "npm test" },
      "risk": "low"
    }
  ]
}
\`\`\``;

const RULES = [
  '- 能一个任务做完就只给一个任务，不要为了拆而拆。一般 2 到 5 个，每个都能单独验证。',
  '- deps 写要等哪些任务先完成。没有依赖的任务不要改同一批文件。',
  '- scope 写仓库里的相对路径，文件或目录都行，包括要新建的。',
  '- verify 二选一：{"command": "一行命令"}，退出码是 0 才算通过，不能上网；没法用命令验证的写 {"manual": "需要人看什么"}。命令要用仓库里真实存在的脚本，先看过再写，不要猜。命令要能覆盖这个任务，任务里要新写测试时，命令可以指向新的测试文件。',
  '- risk 写 low 或 high。会删数据、改表结构、动权限或对外接口的写 high。',
].join('\n');

export function planBrief(t: Task, crew: Agent[], engines: Engine[]): string {
  const who = crew
    .map((a) => {
      const e = engines.find((x) => x.id === a.engine)!;
      return `- ${a.name}：${a.motto || a.role}，用 ${e.name}${e.status === 'ready' ? '' : '（现在不可用，不要派给他）'}`;
    })
    .join('\n');
  return [
    '你是主管，只负责拆任务，不写代码，也不要修改任何文件。先读懂仓库里相关的代码、测试和说明，再把下面的需求拆成任务。',
    `需求：${t.title}`,
    t.description,
    `可以派的成员：\n${who}`,
    `拆解规则：\n${RULES}`,
    `最后一条消息只写一个 JSON 代码块，格式如下：\n${SHAPE}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export const planCorrection = (why: string) =>
  `你交回的方案不能用：\n${why}\n\n请改好后重新交一次完整的方案。最后一条消息只写一个 JSON 代码块，格式如下：\n${SHAPE}\n\n${RULES}`;

/** 使用者看过方案后要改。改完仍然要交回完整方案 */
export const planRevision = (text: string) =>
  `使用者看了方案，希望这样改：\n${text}\n\n请重新交一份完整的方案，最后一条消息只写一个 JSON 代码块，格式和之前一样。`;

/** 只管格式。派给谁、能不能开工，由方案检查判断 */
export function parsePlan(text: string, t: Task, crew: Agent[]): Plan {
  const v = lastJson(text, 'tasks');
  if (!v) throw new AnswerError('没有找到带 tasks 的 JSON，或者 JSON 写错了');
  const list = v['tasks'];
  if (!Array.isArray(list) || !list.length) throw new AnswerError('tasks 应该是数组，至少一个任务');
  if (list.length > MAX_ITEMS) throw new AnswerError(`最多 ${MAX_ITEMS} 个任务`);
  return {
    goal: t.title,
    summary: typeof v['summary'] === 'string' ? v['summary'].trim() : '',
    groupId: t.groupId,
    projectId: t.projectId,
    review: false,
    items: list.map((x, i) => item(x, `第 ${i + 1} 个任务`, crew)),
  };
}

function item(raw: unknown, where: string, crew: Agent[]): PlanItem {
  const o = (raw ?? {}) as Record<string, unknown>;
  const str = (k: string, needed = false) => {
    const s = typeof o[k] === 'string' ? (o[k] as string).trim() : '';
    if (needed && !s) throw new AnswerError(`${where}缺少 ${k}`);
    return s;
  };
  const strs = (k: string) => {
    const a = o[k] ?? [];
    if (!Array.isArray(a) || !a.every((s) => typeof s === 'string'))
      throw new AnswerError(`${where}的 ${k} 应该是文字数组`);
    return a.map((s: string) => s.trim()).filter(Boolean);
  };
  const how = (o['verify'] ?? {}) as Record<string, unknown>;
  const command = typeof how['command'] === 'string' ? how['command'].trim() : '';
  const manual = typeof how['manual'] === 'string' ? how['manual'].trim() : '';
  const name = str('assignee', true);
  const who = crew.find((a) => a.name === name);
  if (!who)
    throw new AnswerError(
      `${where}派给了「${name}」，可以派的成员只有：${crew.map((a) => a.name).join('、')}`,
    );
  return {
    id: str('id', true),
    title: str('title', true),
    description: str('description'),
    assigneeId: who.id,
    deps: strs('deps'),
    acceptance: strs('acceptance'),
    scope: strs('scope'),
    verify: command,
    manual: command ? '' : manual,
    risk: o['risk'] === 'high' ? 'high' : 'low',
  };
}

/** 平台合并时有冲突，请开发者解决。平台自己不猜 */
export const conflictBrief = (files: string[], others: Task[]) =>
  [
    `平台把其他任务已经完成的改动合到了你的工作目录，这些文件有冲突：${files.join('、')}`,
    `那些任务是：\n${others.map((t) => `- ${t.title}`).join('\n')}`,
    '请打开这些文件，看懂两边各自要做什么，保留两边都需要的行为，并去掉全部冲突标记（<<<<<<<、=======、>>>>>>>）。不要丢掉别人的改动，也不要回退自己的任务。',
    '解决后运行相关测试。不用提交，平台会接着验证和并入。',
  ].join('\n\n');
