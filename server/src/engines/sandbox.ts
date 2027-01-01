import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const TOOL = '/usr/bin/sandbox-exec';

/** 目前只有 macOS 有现成的系统沙箱可用 */
export const hasSandbox = () => process.platform === 'darwin' && existsSync(TOOL);

/**
 * 这个命令能不能再套一层系统沙箱。macOS 不允许沙箱套沙箱，
 * 使用者自己的启动脚本如果已经用了沙箱，就只能改为逐条审批。
 */
export const canFence = async (command: string[]): Promise<boolean> =>
  hasSandbox() &&
  promisify(execFile)(TOOL, ['-p', '(version 1)(allow default)', ...command, '--version'], {
    timeout: 20_000,
  }).then(
    () => true,
    () => false,
  );

export interface Fence {
  /** 任务的工作树，只有这里能写；只读角色连这里也不能写 */
  cwd: string;
  writable: boolean;
  /** 万匠的数据目录。里面有访问令牌，读到它就能替使用者批准审批 */
  home: string;
  /** 引擎自己要写的目录 */
  state: string[];
  /** 引擎自己要写的文件，按开头匹配，包括它的临时文件和备份 */
  files?: string[];
  /** 引擎自己离不开、但默认禁止的程序 */
  needs?: string[];
  /** 引擎目录里不能改的部分，例如它的权限配置 */
  locked: string[];
  /** 断网，只留本机网络。这里列出连本机也不许访问的端口 */
  offline?: { blocked: number[] };
}

/** 主目录里常见的凭证 */
export const PRIVATE = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.git-credentials',
  '.config/gh',
  '.config/gcloud',
  '.codex/auth.json',
  '.claude/.credentials.json',
];
/** 能让别的进程在沙箱外替它干活的程序 */
const LAUNCHERS = ['open', 'osascript', 'security', 'crontab', 'at', 'automator', 'shortcuts'].map(
  (n) => `/usr/bin/${n}`,
);

/**
 * 给引擎进程套一层系统沙箱，它启动的所有命令都受同样限制。
 * 引擎自己的沙箱由引擎决定要不要跳出，这一层由操作系统执行，跳不出去。
 * 规则按顺序匹配，后面的覆盖前面的。
 */
export function fence(command: string[], f: Fence): string[] {
  const home = homedir();
  const at = (kind: string, paths: string[]) =>
    paths.map((p) => `(${kind} ${JSON.stringify(p)})`).join(' ');
  const rules = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${at('subpath', ['/dev', '/private/tmp', '/private/var/folders', ...f.state])})`,
    ...(f.files ?? []).map(
      (p) => `(allow file-write* (regex #"^${p.replace(/[.+*?()[\]{}|^$\\]/g, '\\$&')}"))`,
    ),
    // 空的禁止规则会禁止一切
    f.locked.length ? `(deny file-write* ${at('subpath', f.locked)})` : '',
    `(deny file-read* file-write* ${at('subpath', [...PRIVATE.map((p) => join(home, p)), f.home])})`,
    // 工作树在数据目录里面，单独放开；上级目录只允许查看是否存在
    `(allow file-read-metadata (subpath ${JSON.stringify(f.home)}))`,
    `(allow file-read* ${at('subpath', [f.cwd])})`,
    f.writable ? `(allow file-write* ${at('subpath', [f.cwd])})` : '',
    `(deny file-write* ${at('literal', [join(f.cwd, '.git')])})`,
    `(deny process-exec ${at(
      'literal',
      [...LAUNCHERS, '/bin/launchctl'].filter((p) => !f.needs?.includes(p)),
    )})`,
    '(deny appleevent-send)',
    '(deny lsopen)',
    '(deny network-outbound (regex #"/docker\\.sock$") (regex #"/docker\\.raw\\.sock$"))',
    ...(f.offline
      ? [
          '(deny network*)',
          '(allow network* (local tcp "localhost:*"))',
          '(allow network-outbound (remote tcp "localhost:*"))',
          ...f.offline.blocked.map((p) => `(deny network-outbound (remote tcp "localhost:${p}"))`),
        ]
      : []),
  ];
  return [TOOL, '-p', rules.filter(Boolean).join('\n'), ...command];
}

/**
 * 本机正在监听的端口。断网的命令如果能连上它们，就能经使用者的本地代理出网，或连到万匠自己。
 * 命令运行之后才启动的服务不在里面。
 */
export async function busyPorts(): Promise<number[]> {
  const { stdout } = await promisify(execFile)('/usr/sbin/netstat', ['-an', '-p', 'tcp'], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const ports = stdout.split('\n').flatMap((l) => {
    const at = l.includes('LISTEN') ? /[.:](\d+)$/.exec(l.trim().split(/\s+/)[3] ?? '') : null;
    return at ? [Number(at[1])] : [];
  });
  return [...new Set(ports)];
}
