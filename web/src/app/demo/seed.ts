import {
  Agent,
  Approval,
  Capability,
  Engine,
  Evidence,
  EvidenceKind,
  Group,
  Project,
  RunState,
  Stage,
  Task,
  WorkEvent,
  WorkState,
  Worktree,
} from '../core/model';
import { COLORS, makeAgent } from '../core/agents';
import { demoChanges } from './patches';
import { buildScript, demoEvidence, toSteps, verifyScript } from './scripts';

const projects: Project[] = [
  { id: 'web', name: 'shiguang-web', note: '拾光笔记网页端' },
  { id: 'mobile', name: 'shiguang-mobile', note: '拾光笔记移动端' },
  { id: 'api', name: 'shiguang-api', note: '同步与账号服务' },
  { id: 'e2e', name: 'shiguang-e2e', note: '端到端走查脚本' },
  { id: 'docs', name: 'shiguang-docs', note: '帮助文档站点' },
].map((p) => ({ ...p, branch: 'main', path: '', setup: '', fenced: true, ports: [] }));

const engines: Engine[] = [
  {
    id: 'codex',
    name: 'Codex',
    via: 'app-server',
    version: '示例 0.0.1',
    command: 'codex app-server',
    status: 'ready',
    detail: '',
    models: [],
  },
  {
    id: 'claude',
    name: 'Claude Code',
    via: 'Agent SDK',
    version: '示例 0.0.1',
    command: 'claude',
    status: 'ready',
    detail: '',
    models: [],
  },
  {
    id: 'agy',
    name: 'agy',
    via: 'ACP',
    version: '示例 0.0.1',
    command: 'agy acp',
    status: 'signed-out',
    detail: '',
    models: [],
  },
];

const agents: Agent[] = [
  makeAgent({
    id: 'tingfeng',
    name: '听风',
    role: 'lead',
    groupId: 'feedback',
    shape: 'circle',
    color: COLORS[0],
    motto: '听用户怎么说',
  }),
  makeAgent({ id: 'fb-collect', name: '收集员', role: 'triage', groupId: 'feedback' }),
  makeAgent({
    id: 'fb-sort',
    name: '归类员',
    role: 'triage',
    groupId: 'feedback',
    engine: 'agy',
    shape: 'hex',
    color: COLORS[9],
  }),
  makeAgent({
    id: 'fb-repro',
    name: '复现员',
    role: 'tester',
    groupId: 'feedback',
    engine: 'claude',
  }),
  makeAgent({ id: 'fb-explore', name: '探路员', role: 'explorer', groupId: 'feedback' }),

  makeAgent({
    id: 'shiye',
    name: '拾叶',
    role: 'lead',
    groupId: 'clean',
    shape: 'arch',
    color: COLORS[1],
    motto: '清理旧代码',
  }),
  makeAgent({
    id: 'cl-1',
    name: '清理工 1',
    role: 'builder',
    groupId: 'clean',
    color: COLORS[8],
    shape: 'square',
  }),
  makeAgent({
    id: 'cl-2',
    name: '清理工 2',
    role: 'builder',
    groupId: 'clean',
    color: COLORS[9],
    shape: 'shield',
    engine: 'claude',
  }),
  makeAgent({
    id: 'cl-review',
    name: '审查员',
    role: 'reviewer',
    groupId: 'clean',
    engine: 'claude',
  }),

  makeAgent({ id: 'aheng', name: '阿衡', role: 'lead', groupId: 'build' }),
  makeAgent({ id: 'b-explore', name: '探路员', role: 'explorer', groupId: 'build' }),
  makeAgent({ id: 'b-1', name: '开发 1', role: 'builder', groupId: 'build' }),
  makeAgent({
    id: 'b-2',
    name: '开发 2',
    role: 'builder',
    groupId: 'build',
    engine: 'claude',
    color: COLORS[0],
    shape: 'square',
  }),
  makeAgent({
    id: 'b-3',
    name: '开发 3',
    role: 'builder',
    groupId: 'build',
    color: COLORS[7],
    shape: 'shield',
  }),
  makeAgent({ id: 'b-test', name: '测试员', role: 'tester', groupId: 'build' }),
  makeAgent({
    id: 'b-review',
    name: '审查员',
    role: 'reviewer',
    groupId: 'build',
    engine: 'claude',
  }),
  makeAgent({ id: 'b-record', name: '录制员', role: 'recorder', groupId: 'build' }),

  makeAgent({
    id: 'mingjing',
    name: '明镜',
    role: 'lead',
    groupId: 'proof',
    shape: 'hex',
    color: COLORS[3],
    motto: '只认证据',
  }),
  makeAgent({
    id: 'p-walk1',
    name: '走查员 1',
    role: 'tester',
    groupId: 'proof',
    color: COLORS[7],
  }),
  makeAgent({
    id: 'p-walk2',
    name: '走查员 2',
    role: 'tester',
    groupId: 'proof',
    color: COLORS[5],
    shape: 'diamond',
    engine: 'claude',
  }),
  makeAgent({
    id: 'p-break',
    name: '找茬员',
    role: 'tester',
    groupId: 'proof',
    color: COLORS[1],
    shape: 'shield',
  }),
  makeAgent({ id: 'p-record', name: '录制员', role: 'recorder', groupId: 'proof' }),

  makeAgent({
    id: 'yehang',
    name: '夜航',
    role: 'lead',
    shape: 'diamond',
    color: COLORS[4],
    motto: '值夜班，等你安排',
  }),
];

const group = (
  g: Partial<Group> & Pick<Group, 'id' | 'name' | 'goal' | 'leadId' | 'projectId'>,
): Group => ({
  memory: [],
  checks: ['平台运行测试通过', '独立审查没有必须修改的问题'],
  limits: ['推送和合并只由平台执行', '最多退回修改两轮'],
  knowledge: ['仓库 AGENTS.md'],
  crossReview: true,
  fresh: false,
  ...g,
});
const memory = (...texts: string[]) => texts.map((text) => ({ text, fresh: false }));

const groups: Group[] = [
  group({
    id: 'feedback',
    name: '反馈小组',
    goal: '把用户的抱怨变成能复现的问题',
    leadId: 'tingfeng',
    projectId: 'mobile',
    memory: memory('先复现，再归类', '同一个问题只留一条'),
  }),
  group({
    id: 'clean',
    name: '清理小组',
    goal: '每周都让代码变少一点',
    leadId: 'shiye',
    projectId: 'api',
    memory: memory('删除前先查引用', '一次只清理一类问题'),
  }),
  group({
    id: 'build',
    name: '开发小组',
    goal: '每次交付都带上操作录屏',
    leadId: 'aheng',
    projectId: 'web',
    memory: memory('先复述目标再动手', '能删就不加', '在真实应用里验证'),
    checks: ['平台运行测试通过', '独立审查没有必须修改的问题', '附上截图和录屏'],
  }),
  group({
    id: 'proof',
    name: '验证小组',
    goal: '没有证据，就当没做完',
    leadId: 'mingjing',
    projectId: 'e2e',
    memory: memory('每个按钮都点一遍', '弱网和离线都要试'),
  }),
];

const ALL: EvidenceKind[] = ['test', 'shot', 'video', 'review'];
const MIN = 60_000;

interface Row {
  id: string;
  title: string;
  g: string;
  who: string;
  stage: Stage;
  state?: RunState;
  done?: number;
  ago?: number;
  risk?: 'low' | 'high';
  deps?: string[];
  requires?: EvidenceKind[];
  lacks?: EvidenceKind[];
  scope?: string;
  error?: string;
  acceptance?: string[];
}

const rows: Row[] = [
  {
    id: 'N-131',
    title: '侧栏切换时闪烁',
    g: 'build',
    who: 'b-3',
    stage: 'planned',
    scope: 'src/layout/sidebar',
  },
  {
    id: 'N-132',
    title: '支持粘贴图片',
    g: 'build',
    who: 'b-1',
    stage: 'planned',
    scope: 'src/editor/paste',
  },
  {
    id: 'N-133',
    title: '冷启动再快 100 毫秒',
    g: 'build',
    who: 'b-2',
    stage: 'planned',
    scope: 'src/boot',
    deps: ['N-129'],
  },
  {
    id: 'N-134',
    title: '提示条遮住发送按钮',
    g: 'build',
    who: 'b-3',
    stage: 'planned',
    scope: 'src/ui/toast',
    deps: ['N-131'],
  },
  {
    id: 'N-127',
    title: '清除残留定时器',
    g: 'build',
    who: 'b-3',
    stage: 'building',
    done: 3,
    ago: 9,
    scope: 'src/sync/sync-loop.ts',
  },
  {
    id: 'N-128',
    title: '返回时保持列表位置',
    g: 'build',
    who: 'b-1',
    stage: 'building',
    done: 2,
    ago: 6,
    scope: 'src/notes/note-list.ts',
    acceptance: ['返回列表时回到原来的滚动位置', '切换文件夹时各自记住位置', '现有测试全部通过'],
  },
  {
    id: 'N-129',
    title: '只渲染看得见的笔记',
    g: 'build',
    who: 'b-2',
    stage: 'building',
    done: 2,
    ago: 7,
    scope: 'src/notes/visible-range.ts',
  },
  {
    id: 'N-125',
    title: '笔记切换更快',
    g: 'build',
    who: 'b-test',
    stage: 'verifying',
    done: 1,
    ago: 18,
    scope: 'src/notes/note-view.ts',
  },
  {
    id: 'N-126',
    title: '未读角标停在 1',
    g: 'build',
    who: 'b-review',
    stage: 'verifying',
    done: 3,
    ago: 21,
    scope: 'src/inbox/badge.ts',
  },
  {
    id: 'N-121',
    title: '标签颜色选择器',
    g: 'build',
    who: 'b-1',
    stage: 'review',
    ago: 44,
    scope: 'src/tags',
  },
  {
    id: 'N-122',
    title: '删除旧主题接口',
    g: 'build',
    who: 'b-3',
    stage: 'review',
    ago: 38,
    risk: 'high',
    scope: 'src/theme',
  },
  {
    id: 'N-124',
    title: '新登录页',
    g: 'build',
    who: 'b-2',
    stage: 'review',
    ago: 31,
    lacks: ['video'],
    scope: 'src/account',
  },
  { id: 'N-114', title: '禁止桶式导入', g: 'build', who: 'b-1', stage: 'done', ago: 190 },
  { id: 'N-115', title: '表情面板焦点丢失', g: 'build', who: 'b-2', stage: 'done', ago: 160 },
  { id: 'N-116', title: '快捷键提示补全', g: 'build', who: 'b-3', stage: 'done', ago: 120 },
  { id: 'N-117', title: '附件列表不再抖动', g: 'build', who: 'b-1', stage: 'done', ago: 85 },

  {
    id: 'N-140',
    title: '归并 6 条同步失败反馈',
    g: 'feedback',
    who: 'fb-collect',
    stage: 'building',
    done: 1,
    ago: 5,
    requires: ['review'],
    scope: 'reports/sync',
  },
  {
    id: 'N-141',
    title: '复现导出时崩溃',
    g: 'feedback',
    who: 'fb-repro',
    stage: 'verifying',
    done: 1,
    ago: 12,
    requires: ['test', 'video'],
    scope: 'src/export',
  },
  {
    id: 'N-142',
    title: '整理「搜索变慢」反馈',
    g: 'feedback',
    who: 'fb-sort',
    stage: 'building',
    state: 'failed',
    done: 0,
    ago: 2,
    requires: ['review'],
    scope: 'reports/search',
    error: 'agy 未登录，任务没有启动。请先在终端登录，再重试。',
  },
  {
    id: 'N-138',
    title: '归并重复的登录反馈',
    g: 'feedback',
    who: 'fb-collect',
    stage: 'done',
    ago: 140,
    requires: ['review'],
  },

  {
    id: 'N-150',
    title: '删除过期注释',
    g: 'clean',
    who: 'cl-1',
    stage: 'building',
    done: 3,
    ago: 8,
    requires: ['test', 'review'],
    scope: 'src/sync',
  },
  {
    id: 'N-151',
    title: '移除没人用的导出',
    g: 'clean',
    who: 'cl-2',
    stage: 'building',
    state: 'paused',
    done: 2,
    ago: 11,
    requires: ['test', 'review'],
    scope: 'src/shared',
  },
  {
    id: 'N-147',
    title: '删掉两个废弃接口',
    g: 'clean',
    who: 'cl-2',
    stage: 'done',
    ago: 210,
    requires: ['test', 'review'],
  },
  {
    id: 'N-148',
    title: '合并重复的日期函数',
    g: 'clean',
    who: 'cl-1',
    stage: 'done',
    ago: 75,
    requires: ['test', 'review'],
  },

  {
    id: 'N-160',
    title: '弱网下走查编辑器',
    g: 'proof',
    who: 'p-walk1',
    stage: 'verifying',
    done: 1,
    ago: 14,
    scope: 'flows/editor',
  },
  {
    id: 'N-161',
    title: '连续快速点击压力测试',
    g: 'proof',
    who: 'p-break',
    stage: 'verifying',
    done: 2,
    ago: 10,
    scope: 'flows/stress',
  },
  {
    id: 'N-162',
    title: '离线编辑后重新联网',
    g: 'proof',
    who: 'p-walk2',
    stage: 'building',
    state: 'interrupted',
    done: 2,
    ago: 26,
    scope: 'flows/offline',
    error: '本机服务重启时，这次执行还没结束。会话和工作树都在，可以恢复。',
  },
  {
    id: 'N-163',
    title: '重建走查用的测试库',
    g: 'proof',
    who: 'p-record',
    stage: 'building',
    state: 'waiting',
    done: 2,
    ago: 4,
    risk: 'high',
    requires: ['test'],
    scope: 'fixtures/db',
  },
  { id: 'N-158', title: '导入流程全量走查', g: 'proof', who: 'p-walk1', stage: 'done', ago: 55 },
];

const hash = (id: string) =>
  ((Number(id.slice(2)) * 2654435761) >>> 0).toString(16).padStart(8, '0').slice(0, 7);

export function createSeed(now: number): WorkState {
  const dayStart = new Date(now).setHours(0, 0, 0, 0);
  const past = (min: number) => now - min * MIN;

  const tasks = rows.map((r): Task => {
    const built = r.stage !== 'planned' && r.stage !== 'building';
    const state: RunState =
      r.state ??
      (r.stage === 'planned'
        ? 'queued'
        : r.stage === 'review'
          ? 'waiting'
          : r.stage === 'done'
            ? 'finished'
            : 'running');
    const requires = r.requires ?? ALL;
    const t: Task = {
      id: r.id,
      title: r.title,
      description: '',
      groupId: r.g,
      projectId: groups.find((g) => g.id === r.g)!.projectId,
      stage: r.stage,
      state,
      assigneeId: r.who,
      risk: r.risk ?? 'low',
      attempt: r.stage === 'planned' ? 0 : 1,
      steps: [],
      activity: '',
      startedAt: state === 'running' ? past(r.ago ?? 0) : null,
      workedMs:
        state === 'running' || r.stage === 'planned' ? 0 : Math.min(r.ago ?? 0, 24) * MIN * 0.6,
      acceptance: r.acceptance ?? [
        `「${r.title}」按描述生效`,
        '相邻功能不受影响',
        '现有测试全部通过',
      ],
      scope: [r.scope ?? 'src'],
      deps: r.deps ?? [],
      commit: built ? hash(r.id) : null,
      changes: built ? demoChanges(r.id, r.title) : [],
      evidence: [],
      requires,
      error: r.error ?? null,
      deliveredAt: r.stage === 'done' ? Math.max(dayStart, past(r.ago ?? 0)) : null,
      sessionId: null,
      tokens: 0,
      verify: '',
      baseline: null,
      reviewerId: null,
      reviews: [],
      findings: [],
      rounds: 0,
      kind: 'build',
      planId: null,
      manual: '',
      released: false,
      merged: null,
      allowed: null,
      conflict: [],
    };
    const script =
      r.stage === 'verifying' || r.stage === 'review' || r.stage === 'done'
        ? verifyScript(t)
        : buildScript(t);
    const done = r.stage === 'review' || r.stage === 'done' ? script.length : (r.done ?? 0);
    t.steps = toSteps(script, done);
    t.activity = script[done]?.activity ?? '';
    if (r.stage === 'review' || r.stage === 'done') {
      t.evidence = requires
        .filter((k) => !r.lacks?.includes(k))
        .map((k): Evidence => demoEvidence(k, t));
    }
    return t;
  });

  const approvals: Approval[] = tasks
    .filter((t) => t.stage === 'review')
    .map((t, i) => ({
      id: `a-${t.id}`,
      kind: 'delivery' as const,
      title: t.title,
      groupId: t.groupId,
      taskId: t.id,
      risk: t.risk,
      commit: t.commit,
      command: null,
      detail: '',
      plan: null,
      requestedAt: past(12 - i * 3),
      status: 'pending' as const,
      resolvedAt: null,
      reason: '',
    }));
  approvals.push(
    {
      id: 'a-danger',
      kind: 'danger',
      title: '清空并重建测试库',
      groupId: 'proof',
      taskId: 'N-163',
      risk: 'high',
      commit: null,
      command: 'pnpm db:reset --database shiguang_e2e',
      detail: '会删除测试库里的全部数据，再按脚本重建。只影响测试库，不能撤销。',
      plan: null,
      requestedAt: past(3),
      status: 'pending',
      resolvedAt: null,
      reason: '',
    },
    {
      id: 'a-plan',
      kind: 'plan',
      title: '让导出大笔记本不再崩溃',
      groupId: 'feedback',
      taskId: null,
      risk: 'low',
      commit: null,
      command: null,
      detail: '',
      plan: {
        goal: '让导出大笔记本不再崩溃',
        groupId: 'feedback',
        projectId: 'mobile',
        summary: '',
        review: false,
        items: [
          {
            id: '1',
            title: '确认崩溃的笔记本大小',
            assigneeId: 'fb-repro',
            deps: [],
            description: '',
            acceptance: ['给出能稳定复现的最小笔记本'],
            scope: ['src/export'],
            verify: 'npm test',
            manual: '',
            risk: 'low',
          },
          {
            id: '2',
            title: '改成分批导出',
            assigneeId: 'fb-explore',
            deps: ['1'],
            description: '',
            acceptance: ['导出 5000 条笔记不崩溃'],
            scope: ['src/export'],
            verify: 'npm test',
            manual: '',
            risk: 'low',
          },
          {
            id: '3',
            title: '导出时显示已完成条数',
            assigneeId: 'fb-collect',
            deps: ['2'],
            description: '',
            acceptance: ['条数来自真实导出结果'],
            scope: ['src/export/dialog'],
            verify: 'npm test',
            manual: '',
            risk: 'low',
          },
        ],
      },
      requestedAt: past(7),
      status: 'pending',
      resolvedAt: null,
      reason: '',
    },
  );

  const worktrees = tasks
    .filter((t) => t.stage !== 'planned' && !(t.stage === 'done' && t.id < 'N-116'))
    .map((t, i): Worktree => ({
      id: `wt-${t.id}`,
      taskId: t.id,
      projectId: t.projectId,
      branch: `wanjiang/${t.id.toLowerCase()}`,
      base: hash(`N-${900 + i}`),
      origin: '',
      port: 4310 + i,
      merged: t.stage === 'done',
      path: '',
      setup: '',
      check: null,
    }));

  const events: WorkEvent[] = [];
  const push = (at: number, taskId: string, body: object) =>
    events.push({ seq: events.length + 1, at, taskId, agentId: null, ...body } as WorkEvent);
  for (const t of tasks) {
    if (t.stage === 'planned') continue;
    let at = past((rows.find((r) => r.id === t.id)!.ago ?? 0) + 6);
    const say = (body: object) => push((at += 21_000), t.id, body);
    say({ type: 'run.started', attempt: 1, mode: 'fresh' });
    if (t.error && t.state === 'failed') {
      say({ type: 'run.state', state: 'failed', error: t.error });
      continue;
    }
    const full = [
      ...buildScript(t).slice(0, t.commit ? undefined : t.steps.filter((s) => s.done).length),
      ...(t.commit ? verifyScript(t).slice(0, t.steps.filter((s) => s.done).length) : []),
    ];
    for (const s of full) for (const [level, text] of s.logs) say({ type: 'log', level, text });
    if (t.state === 'paused') say({ type: 'run.state', state: 'paused' });
    if (t.state === 'interrupted') say({ type: 'run.state', state: 'interrupted', error: t.error });
    if (t.stage === 'done')
      say({ type: 'log', level: 'ok', text: `平台已合并到 main，提交 ${t.commit}` });
  }
  const chat = (min: number, taskId: string, from: 'you' | 'agent', text: string) =>
    push(past(min), taskId, { type: 'chat', from, text });
  chat(
    5,
    'N-128',
    'agent',
    '我的理解：从笔记返回列表时，要回到刚才的滚动位置，每个文件夹分别记住。对吗？',
  );
  chat(4, 'N-128', 'you', '对，切换文件夹也要记住。');
  chat(4, 'N-128', 'agent', '明白，我只改 note-list，并补一个回归测试。');
  chat(
    20,
    'N-122',
    'agent',
    '旧接口在仓库里已经没有引用，但它是公开导出的，外部项目可能还在用，所以标为高风险。',
  );
  events.sort((a, b) => a.at - b.at).forEach((e, i) => (e.seq = i + 1));

  return {
    seq: events.length,
    limit: 11,
    projects,
    engines,
    groups,
    agents,
    tasks,
    approvals,
    worktrees,
    capabilities,
    history: [6, 9, 7, 12, 10, 13],
    events,
  };
}

const capabilities: Capability[] = [
  {
    name: 'code-review',
    kind: 'skill',
    engines: ['codex', 'claude'],
    source: '用户目录',
    status: 'ok',
    note: '按需求和改动做独立审查',
  },
  {
    name: 'test-runner',
    kind: 'skill',
    engines: ['codex', 'claude', 'agy'],
    source: '用户目录',
    status: 'ok',
    note: '识别测试框架并运行',
  },
  {
    name: 'write-docs',
    kind: 'skill',
    engines: ['claude'],
    source: '用户目录',
    status: 'ok',
    note: '更新说明文档',
  },
  {
    name: 'release-notes',
    kind: 'skill',
    engines: ['codex'],
    source: '项目目录',
    status: 'ok',
    note: '整理发布说明',
  },
  {
    name: 'browser',
    kind: 'mcp',
    engines: ['codex', 'claude'],
    source: '用户配置',
    status: 'ok',
    note: '打开页面并操作',
  },
  {
    name: 'issue-tracker',
    kind: 'mcp',
    engines: ['claude'],
    source: '用户配置',
    status: 'offline',
    note: '连接失败：服务没有启动',
  },
  {
    name: 'database',
    kind: 'mcp',
    engines: ['codex'],
    source: '项目配置',
    status: 'ok',
    note: '只读查询测试库',
  },
  {
    name: 'shiguang-web/AGENTS.md',
    kind: 'rules',
    engines: ['codex', 'claude', 'agy'],
    source: '项目目录',
    status: 'ok',
    note: '三个引擎都会读取',
  },
  {
    name: 'shiguang-api/AGENTS.md',
    kind: 'rules',
    engines: ['codex', 'agy'],
    source: '项目目录',
    status: 'ignored',
    note: '同目录有 CLAUDE.md 且没有引用它，Claude Code 会忽略这份规则',
  },
];
