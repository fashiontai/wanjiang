import { lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Finding, ReproFile, Task } from '../../shared/model.ts';

const MAX_FINDINGS = 10;
const MAX_FILES = 8;
const MAX_FILE = 64 * 1024;

export type Draft = Pick<
  Finding,
  'title' | 'violates' | 'command' | 'files' | 'expected' | 'proof'
>;
export interface ReviewAnswer {
  checked: string[];
  findings: Draft[];
}

/** 交回的格式不对。message 会原样发给引擎，让它改好重交 */
export class AnswerError extends Error {}

const SHAPE = `\`\`\`json
{
  "checked": ["做过的检查和结果，例如：运行 npm test，通过"],
  "findings": [
    {
      "title": "一句话说清问题",
      "violates": "违反了哪条验收标准，照抄原文；或者破坏了哪个原有行为",
      "files": [{ "path": "repro/empty-input.mjs", "content": "复现需要的新文件，不需要就给空数组" }],
      "command": "node repro/empty-input.mjs",
      "expected": "正确的结果应该是什么",
      "proof": "问题存在时，命令输出里一定会出现的一小段原文"
    }
  ]
}
\`\`\``;

const RULES = [
  '- command 在仓库根目录用 /bin/sh 运行，只有一行，不能上网。问题存在时必须以非 0 退出码结束，修好之后必须是 0。',
  '- 复现文件只能是仓库里没有的新文件。平台会在干净的代码上放入这些文件并重跑两次，重跑不出来的意见不算数。',
  '- 交回之前，自己先把 command 跑一遍，proof 从真实输出里照抄。',
  '- 没有发现问题是正常结果，findings 给空数组。不要为了凑数写没跑过的猜测。',
].join('\n');

/** 评审者只看到需求和改动，看不到开发者的解释 */
export function reviewBrief(
  t: Task,
  from: string,
  notes: { checks: string[]; strayed: string[] },
  again: boolean,
): string {
  return [
    `你是代码评审者。另一个人完成了下面的任务，当前目录就是改完的代码。请找出改动里真正的错误。`,
    `任务：${t.title}`,
    t.description,
    t.acceptance.length ? `验收标准：\n${t.acceptance.map((a) => `- ${a}`).join('\n')}` : '',
    t.scope.length ? `改动范围：${t.scope.join('、')}` : '',
    `用 git diff ${from} HEAD 查看${again ? '上次评审之后的新改动，只评审这一部分' : '全部改动'}。`,
    t.verify ? `平台已经运行过验证命令：${t.verify}` : '',
    notes.checks.length
      ? `这些已有的测试或验证脚本被改动了，请重点看是不是为了通过而放松了要求：${notes.checks.join('、')}`
      : '',
    notes.strayed.length
      ? `这些改动超出了说好的范围，请看有没有必要、有没有弄坏别处：${notes.strayed.join('、')}`
      : '',
    `只报告能用命令证明的错误：不符合验收标准，或者破坏了原有行为。不要报告代码风格、命名、结构，也不要报告「以后可能」的风险。不要修改已有文件，可以新建文件做试验，平台会全部丢掉。`,
    `最后一条消息只写一个 JSON 代码块，格式如下：\n${SHAPE}`,
    RULES,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export const correction = (why: string) =>
  `你交回的结果平台没法使用：${why}\n\n请改好后重新交一次。最后一条消息只写一个 JSON 代码块，格式如下：\n${SHAPE}\n\n${RULES}`;

/** 从引擎说的话里取出最后一段带有指定字段的 JSON */
export function lastJson(text: string, key: string): Record<string, unknown> | null {
  const blocks = [...text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)\n[ \t]*```/g)].map((m) => m[1]);
  // 内容里可能有代码块标记，再从大括号开始试一次
  const at = text.lastIndexOf(`"${key}"`);
  const open = at < 0 ? -1 : text.lastIndexOf('{', at);
  if (open >= 0) blocks.unshift(text.slice(open, text.lastIndexOf('}') + 1));
  for (const b of blocks.reverse()) {
    try {
      const v = JSON.parse(b);
      if (v && typeof v === 'object' && key in v) return v;
    } catch {
      // 不是完整的 JSON，试下一段
    }
  }
  return null;
}

export function parseReview(text: string): ReviewAnswer {
  const v = lastJson(text, 'findings');
  if (!v) throw new AnswerError('没有找到带 findings 的 JSON，或者 JSON 写错了');
  const list = (x: unknown, name: string): unknown[] => {
    if (!Array.isArray(x)) throw new AnswerError(`${name} 应该是数组`);
    return x;
  };
  const findings = list(v['findings'], 'findings');
  if (findings.length > MAX_FINDINGS)
    throw new AnswerError(`最多 ${MAX_FINDINGS} 条意见，只留最重要的`);
  const checked = list(v['checked'] ?? [], 'checked')
    .map(String)
    .filter(Boolean)
    .slice(0, 20);
  if (!checked.length) throw new AnswerError('checked 是空的，要写明做过哪些检查');
  return { checked, findings: findings.map((f, i) => finding(f, `第 ${i + 1} 条`)) };
}

function finding(raw: unknown, where: string): Draft {
  const o = (raw ?? {}) as Record<string, unknown>;
  const str = (k: string) => {
    const s = o[k];
    if (typeof s !== 'string' || !s.trim()) throw new AnswerError(`${where}缺少 ${k}`);
    return s.trim();
  };
  const command = str('command');
  if (/[\r\n]/.test(command)) throw new AnswerError(`${where}的 command 只能写一行`);
  const files = o['files'] ?? [];
  if (!Array.isArray(files) || files.length > MAX_FILES)
    throw new AnswerError(`${where}的 files 应该是数组，最多 ${MAX_FILES} 个`);
  return {
    title: str('title'),
    violates: str('violates'),
    command,
    expected: str('expected'),
    proof: str('proof'),
    files: files.map((f): ReproFile => {
      const { path, content } = (f ?? {}) as Partial<ReproFile>;
      if (typeof path !== 'string' || typeof content !== 'string')
        throw new AnswerError(`${where}的 files 里每个文件都要有 path 和 content`);
      const clean = path.replace(/^\.\//, '');
      if (!clean || /^[/~]|\\|(^|\/)(\.\.?|\.git)(\/|$)/.test(clean))
        throw new AnswerError(`${where}的文件路径「${path}」要写成仓库里的相对路径`);
      if (content.length > MAX_FILE) throw new AnswerError(`${where}的文件 ${path} 太大`);
      return { path: clean, content };
    }),
  };
}

/** 比较时不计较空白和换行 */
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
export const shows = (output: string, proof: string) => flat(output).includes(flat(proof));

/** 把复现文件放进干净的工作树。路径里的软链接可能是 Agent 建的，不能跟着写到外面 */
export async function placeFiles(
  root: string,
  files: ReproFile[],
  overwrite: boolean,
): Promise<string | null> {
  const top = await realpath(root);
  for (const { path, content } of files) {
    const target = join(top, path);
    let up = dirname(target);
    while (!(await lstat(up).catch(() => null))) up = dirname(up);
    const real = await realpath(up).catch(() => '');
    if (real !== top && !real.startsWith(`${top}/`)) return `文件 ${path} 会写到工作树外面`;
    if (await lstat(target).catch(() => null)) {
      if (!overwrite) return `文件 ${path} 在仓库里已经有了，复现只能用新文件`;
      await rm(target, { recursive: true, force: true });
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { flag: 'wx' });
  }
  return null;
}

export interface Rerun {
  code: number | null;
  /** 没能正常运行的原因 */
  broken: string;
  output: string;
}

/** 平台重跑两次后的判定 */
export function judge(runs: Rerun[], proof: string): Pick<Finding, 'verdict' | 'note'> {
  const broken = runs.find((r) => r.broken);
  if (broken) return { verdict: 'blocked', note: `没法复现：${broken.broken}` };
  const passed = runs.filter((r) => r.code === 0).length;
  if (passed === runs.length) return { verdict: 'unproven', note: '命令成功了，没有复现出问题' };
  if (passed) return { verdict: 'flaky', note: '两次结果不一样，时好时坏' };
  const seen = runs.filter((r) => shows(r.output, proof)).length;
  if (!seen) return { verdict: 'unproven', note: `命令失败了，但输出里没有它说的结果「${proof}」` };
  if (seen < runs.length) return { verdict: 'flaky', note: '两次输出不一样，时有时无' };
  return { verdict: 'confirmed', note: `两次都失败（退出码 ${runs[0].code}），输出和它说的一致` };
}

/** 退回给开发者的说明。它可以不认同，但要写理由，由使用者裁决 */
export function feedback(findings: Finding[], insist: boolean): string {
  const list = findings.map((f) =>
    [
      `【${f.id}】${f.title}`,
      `违反：${f.violates}`,
      `应该是：${f.expected}`,
      `复现命令：${f.command}`,
      ...f.files.map((x) => `复现文件 ${x.path}：\n${x.content.slice(0, 8000)}`),
      `现在的输出：\n${f.output}`,
    ].join('\n'),
  );
  return [
    insist
      ? '使用者看过了，认为下面的问题成立，请改好。'
      : '评审发现了下面的问题，平台重跑后已经证实。请找出原因并改好。',
    ...list,
    '改好之后，同样的复现命令必须以退出码 0 结束。不要为了让命令通过而改松已有测试。有价值的复现可以改写成正式测试。',
    insist
      ? ''
      : '如果你认为某一条不成立，不要改它，在最后一条消息里写明理由，由使用者决定：\n```json\n{"disputes":[{"id":"F-1","reason":"为什么不成立"}]}\n```',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function parseDisputes(text: string): { id: string; reason: string }[] {
  const v = lastJson(text, 'disputes');
  if (!Array.isArray(v?.['disputes'])) return [];
  return v['disputes'].flatMap((d) =>
    typeof d?.id === 'string' && typeof d?.reason === 'string' && d.reason.trim()
      ? [{ id: d.id, reason: d.reason.trim() }]
      : [],
  );
}
