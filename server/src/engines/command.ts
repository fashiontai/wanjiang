import { UserError } from '../errors.ts';

/** 把启动命令拆成参数，支持引号。不经过 shell，所以不会解释管道和变量。 */
export function splitCommand(text: string): string[] {
  const parts = [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  if (!parts.length) throw new UserError('启动命令不能为空');
  return parts;
}

/** 让 Git 推送失效。只影响引擎进程，不改任何配置文件。 */
export const NO_PUSH: Record<string, string> = (() => {
  const blocked = 'blocked://push-is-done-by-platform/';
  const pairs = [
    ...['https://', 'http://', 'ssh://', 'git://', 'git@', 'file://', '/', './', '../'].map((v) => [
      `url.${blocked}.pushInsteadOf`,
      v,
    ]),
    ['remote.origin.pushurl', blocked],
  ];
  return Object.fromEntries([
    ['GIT_TERMINAL_PROMPT', '0'],
    ['GIT_CONFIG_COUNT', String(pairs.length)],
    ...pairs.flatMap(([k, v], i) => [
      [`GIT_CONFIG_KEY_${i}`, k],
      [`GIT_CONFIG_VALUE_${i}`, v],
    ]),
  ]);
})();

const SECRETS: [RegExp, string][] = [
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '$1-***'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, 'gh*_***'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, 'glpat-***'],
  [/\bAKIA[A-Z0-9]{16}\b/g, 'AKIA***'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9+/=._-]{12,}/gi, '$1 ***'],
  [
    /((?:password|passwd|secret|token|api[_-]?key|auth)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi,
    '$1***',
  ],
];

/** 日志里常见的密钥打码。只能挡住常见格式，不能当作完整防护。 */
export const redact = (text: string) => SECRETS.reduce((s, [re, to]) => s.replace(re, to), text);

const OUTPUT_LINES = 12;

/** 日志里只留命令输出的最后几行 */
export const tail = (output: string, max = OUTPUT_LINES) => {
  const lines = output
    .trimEnd()
    .split('\n')
    .filter((l) => l.trim());
  const shown = lines.slice(-max).map((l) => (l.length > 300 ? `${l.slice(0, 300)}…` : l));
  return [
    ...(lines.length > shown.length ? [`（前面还有 ${lines.length - shown.length} 行）`] : []),
    ...shown,
  ].join('\n');
};
