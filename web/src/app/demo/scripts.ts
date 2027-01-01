import { Evidence, EvidenceKind, LogLevel, Step, Task } from '../core/model';

export interface ScriptStep {
  label: string;
  activity: string;
  ms: number;
  logs: [LogLevel, string][];
}

export function buildScript(task: Task): ScriptStep[] {
  const scope = task.scope[0] ?? 'src';
  return [
    {
      label: '复述目标',
      activity: '复述目标',
      ms: 6000,
      logs: [
        ['info', `目标：${task.title}`],
        ['info', `验收标准共 ${task.acceptance.length} 条，已逐条确认`],
      ],
    },
    {
      label: '阅读相关代码',
      activity: '阅读相关代码',
      ms: 8000,
      logs: [
        ['cmd', `rg -n "${scope.split('/').pop()}" src`],
        ['info', `改动范围限定在 ${scope}`],
      ],
    },
    {
      label: '编写实现',
      activity: '编写实现',
      ms: 14000,
      logs: [
        ['info', `修改 ${scope}`],
        ['cmd', 'pnpm typecheck'],
        ['ok', '类型检查通过'],
      ],
    },
    {
      label: '补充测试',
      activity: '补充测试',
      ms: 9000,
      logs: [
        ['info', '新增回归测试'],
        ['warn', '新测试在改动前的代码上失败，符合预期'],
        ['ok', '改动后测试通过'],
      ],
    },
    {
      label: '自查改动',
      activity: '自查改动',
      ms: 6000,
      logs: [
        ['cmd', 'git diff --stat'],
        ['ok', '没有无关改动'],
      ],
    },
  ];
}

export function verifyScript(task: Task): ScriptStep[] {
  return [
    {
      label: '平台运行测试',
      activity: '运行测试',
      ms: 8000,
      logs: [
        ['cmd', 'pnpm test --run'],
        ['ok', '12 个测试全部通过'],
      ],
    },
    {
      label: '打开应用走查',
      activity: '逐个按钮点一遍',
      ms: 11000,
      logs: [
        ['cmd', 'pnpm start --port 4310'],
        ['info', '按验收标准逐条操作'],
        ['ok', '未发现异常'],
      ],
    },
    {
      label: '保存截图和录屏',
      activity: '保存截图和录屏',
      ms: 7000,
      logs: [
        ['info', '截图 1 张，录屏 12 秒'],
        ['ok', `证据绑定到提交 ${task.commit ?? ''}`],
      ],
    },
    {
      label: '独立代码审查',
      activity: '审查代码',
      ms: 9000,
      logs: [
        ['info', '审查者只看到需求、验收标准和改动'],
        ['ok', '没有必须修改的问题'],
      ],
    },
  ];
}

export const toSteps = (script: ScriptStep[], done = 0): Step[] =>
  script.map((s, i) => ({ label: s.label, done: i < done }));

export function demoEvidence(kind: EvidenceKind, task: Task): Evidence {
  const base = {
    id: `${task.id}-${kind}-${task.attempt}`,
    kind,
    ok: true,
    commit: task.commit ?? '',
  };
  switch (kind) {
    case 'test':
      return {
        ...base,
        title: '单元测试',
        summary: 'pnpm test --run · 12 个通过，0 个失败',
        cases: [
          { name: task.title, ok: true, ms: 42 },
          { name: '空列表时不报错', ok: true, ms: 11 },
          { name: '快速重复操作只生效一次', ok: true, ms: 27 },
          { name: '离线时保留未同步内容', ok: true, ms: 63 },
        ],
      };
    case 'shot':
      return { ...base, title: '完成后截图', summary: '1440 × 900，走查最后一步' };
    case 'video':
      return { ...base, title: '操作录屏', summary: '从打开应用到验证完成', seconds: 12 };
    case 'review':
      return {
        ...base,
        title: '独立审查',
        summary: '没有必须修改的问题。建议以后把重复的列表逻辑合并，本次不处理。',
      };
    case 'human':
      return { ...base, title: '你看过了', summary: '演示' };
  }
}
