import type { Agent, Engine, EvidenceKind, FileChange, Plan, PlanItem, Task } from './model.ts';

export const MAX_ITEMS = 12;

export interface PlanProblem {
  /** null 表示整个方案的问题 */
  itemId: string | null;
  text: string;
  /** error 必须改好才能确认；warn 只提醒 */
  level: 'error' | 'warn';
}

/** 能接开发任务的成员。只读的成员改不了代码 */
export const builders = (agents: Agent[], groupId: string) =>
  agents.filter(
    (a) =>
      a.groupId === groupId &&
      a.role !== 'lead' &&
      a.role !== 'reviewer' &&
      a.permission !== 'read',
  );

/** 方案能不能开工。界面修改时和服务端确认时用同一套规则 */
export function planProblems(
  plan: Plan,
  { agents, engines }: { agents: Agent[]; engines: Engine[] },
): PlanProblem[] {
  const found: PlanProblem[] = [];
  const add = (itemId: string | null, text: string, level: PlanProblem['level'] = 'error') =>
    found.push({ itemId, text, level });
  const { items } = plan;
  if (!items.length) add(null, '方案里没有任务');
  if (items.length > MAX_ITEMS) add(null, `最多 ${MAX_ITEMS} 个任务`);
  const crew = builders(agents, plan.groupId);
  const ids = new Set(items.map((i) => i.id));
  if (ids.size < items.length) add(null, '有两个任务用了同一个编号');

  for (const i of items) {
    if (!i.title.trim()) add(i.id, '缺标题');
    if (!i.acceptance.some((a) => a.trim())) add(i.id, '缺验收标准');
    if (!i.verify.trim() && !i.manual.trim()) add(i.id, '缺「怎么验证」');
    if (/[\r\n]/.test(i.verify.trim())) add(i.id, '验证命令只能写一行');
    const who = crew.find((a) => a.id === i.assigneeId);
    const engine = engines.find((e) => e.id === who?.engine);
    if (!who) add(i.id, '没有指定小组里能做开发的成员');
    else if (engine?.status !== 'ready') add(i.id, `${who.name}用的 ${engine?.name} 现在不可用`);
    for (const d of i.deps) if (!ids.has(d)) add(i.id, `要等的任务 ${d} 不存在`);
    for (const p of i.scope)
      if (/^[/~]|\\|(^|\/)\.\.(\/|$)/.test(p)) add(i.id, `范围「${p}」要写成仓库里的相对路径`);
    if (!i.scope.some((p) => p.trim())) add(i.id, '没写改动范围，没法判断会不会互相冲突', 'warn');
  }
  const free = items.filter((i) => !i.deps.length);
  if (crew.length > 1 && free.length > 1 && new Set(free.map((i) => i.assigneeId)).size === 1)
    add(null, '可以同时开工的任务都派给了同一个人，只能一个一个做', 'warn');
  const loop = cycle(items);
  if (loop) add(loop, '和别的任务互相等待，谁也开不了工');
  else
    for (const [a, b] of pairs(items)) {
      if (linked(items, a, b)) continue;
      const shared = a.scope.find((x) => b.scope.some((y) => overlaps(x, y)));
      if (shared) add(b.id, `和「${a.title}」都要改 ${shared}，不会同时做，会一前一后`, 'warn');
    }
  return found;
}

/** 没写范围就当作可能碰到任何地方 */
const collide = (a: string[], b: string[]) =>
  !a.length || !b.length || a.some((x) => b.some((y) => overlaps(x, y)));

export interface Hold {
  /** deps 等前面的任务并入；scope 等改同一处的任务先并入 */
  why: 'deps' | 'scope';
  ids: string[];
}

/** 方案里的任务现在为什么还不能开工，能开工时返回 null */
export function holdOf(t: Task, tasks: Task[]): Hold | null {
  if (!t.planId || t.stage !== 'planned' || t.state !== 'queued') return null;
  const ahead = t.deps.filter((d) => !tasks.find((x) => x.id === d)?.merged);
  if (ahead.length && !t.released) return { why: 'deps', ids: ahead };
  const busy = tasks.filter(
    (x) =>
      x.planId === t.planId &&
      x.id !== t.id &&
      !x.merged &&
      x.stage !== 'planned' &&
      x.state !== 'cancelled' &&
      collide(x.scope, t.scope),
  );
  return busy.length ? { why: 'scope', ids: busy.map((x) => x.id) } : null;
}

/** 任务现在为什么还不能并入集成分支，可以并入时返回 null */
export function barrier(t: Task): EvidenceKind | 'conflict' | 'empty' | 'risk' | null {
  if (t.conflict.length) return 'conflict';
  if (!t.commit) return 'empty';
  const missing = t.requires.find(
    (k) => !t.evidence.some((e) => e.kind === k && e.ok && e.commit === t.commit),
  );
  if (missing) return missing;
  return t.risk === 'high' && t.allowed !== t.commit ? 'risk' : null;
}

/** 改到了声明范围以外的文件。没写范围就不判断 */
export const strayed = (files: FileChange[], scope: string[]) =>
  scope.length
    ? files.filter((f) => !scope.some((s) => overlaps(f.path, s))).map((f) => f.path)
    : [];

/** 还要执行几轮：最少一次做对，最多每个任务都退回两轮 */
export function turns(plan: Plan): [number, number] {
  const each = plan.review ? 2 : 1;
  return [
    plan.items.length * each,
    plan.items.reduce((n, i) => n + (plan.review || i.verify.trim() ? each * 3 : each), 0),
  ];
}

const clean = (p: string) =>
  p
    .trim()
    .replace(/^\.\//, '')
    .replace(/\/?\**$/, '');
const overlaps = (x: string, y: string) => {
  const [a, b] = [clean(x), clean(y)];
  return a === b || !a || !b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
};

function* pairs(items: PlanItem[]): Generator<[PlanItem, PlanItem]> {
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++) yield [items[i], items[j]];
}

/** 一个任务直接或间接要等的全部任务 */
function upstream(items: PlanItem[], id: string): Set<string> {
  const seen = new Set<string>();
  const walk = (x: string) => {
    for (const d of items.find((i) => i.id === x)?.deps ?? [])
      if (!seen.has(d)) {
        seen.add(d);
        walk(d);
      }
  };
  walk(id);
  return seen;
}
const cycle = (items: PlanItem[]) => items.find((i) => upstream(items, i.id).has(i.id))?.id ?? null;
const linked = (items: PlanItem[], a: PlanItem, b: PlanItem) =>
  upstream(items, a.id).has(b.id) || upstream(items, b.id).has(a.id);

/** 被等的排在前面 */
export function ordered(items: PlanItem[]): PlanItem[] {
  const out: PlanItem[] = [];
  const put = (i: PlanItem) => {
    if (out.includes(i)) return;
    for (const d of i.deps) {
      const up = items.find((x) => x.id === d);
      if (up) put(up);
    }
    out.push(i);
  };
  if (!cycle(items)) items.forEach(put);
  return out;
}
