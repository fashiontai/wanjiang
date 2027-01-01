import { execFile } from 'node:child_process';
import { readFile, readdir, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { FileChange } from '../../shared/model.ts';
import { UserError } from './errors.ts';

const exec = promisify(execFile);
const MAX_PATCH_LINES = 2000;

/**
 * 平台自己执行 Git 时不运行仓库里的钩子：钩子脚本可能刚被 Agent 改过，
 * 在沙箱外执行它就等于让 Agent 跳出沙箱。
 */
const SAFE = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
  ['core.quotepath', 'false'],
  ['commit.gpgsign', 'false'],
].flatMap(([k, v]) => ['-c', `${k}=${v}`]);

export async function git(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
  );
  const { stdout } = await exec('git', [...SAFE, ...args], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...clean, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...env },
  });
  return stdout;
}

/** 仓库里登记的工作树。git 目录从主仓库一侧查，不信任工作树里的 .git 文件，它可能被 Agent 改过。 */
export interface Tree {
  repo: string;
  dir: string;
}

async function inTree(tree: Tree, args: string[]): Promise<string> {
  const common = (await git(tree.repo, ['rev-parse', '--git-common-dir'])).trim();
  const root = join(isAbsolute(common) ? common : resolve(tree.repo, common), 'worktrees');
  const dir = await realpath(tree.dir);
  for (const name of await readdir(root)) {
    const link = (await readFile(join(root, name, 'gitdir'), 'utf8').catch(() => '')).trim();
    if (link === join(dir, '.git')) {
      return git(dir, args, { GIT_DIR: join(root, name), GIT_WORK_TREE: dir });
    }
  }
  throw new UserError('工作树没有登记在仓库里，可能已经被手动删除');
}

export async function inspectRepo(path: string) {
  const dir = await realpath(path).catch(() => {
    throw new UserError('这个文件夹不存在');
  });
  const top = await git(dir, ['rev-parse', '--show-toplevel']).catch(() => {
    throw new UserError('这个文件夹不是 Git 仓库');
  });
  if (top.trim() !== dir) throw new UserError(`请选择仓库的根目录：${top.trim()}`);
  await git(dir, ['rev-parse', '--verify', 'HEAD']).catch(() => {
    throw new UserError('这个仓库还没有任何提交，先提交一次再添加');
  });
  const branch = (await git(dir, ['symbolic-ref', '--short', 'HEAD']).catch(() => 'HEAD')).trim();
  const dirty = (await git(dir, ['status', '--porcelain'])).split('\n').filter(Boolean).length;
  return { dir, branch, dirty };
}

/**
 * 找一个没被占用的分支名。清过数据或换了数据目录后编号会从头来，
 * 仓库里可能还留着以前的同名分支，那里有成果，不能覆盖。
 */
export async function freeBranch(repo: string, name: string): Promise<string> {
  const taken = new Set(
    (await git(repo, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${name}*`])).split(
      '\n',
    ),
  );
  let branch = name;
  for (let n = 2; taken.has(branch); n++) branch = `${name}-${n}`;
  return branch;
}

export async function addWorktree(tree: Tree, branch: string, at = 'HEAD'): Promise<string> {
  const base = (await git(tree.repo, ['rev-parse', at])).trim();
  await git(tree.repo, ['worktree', 'add', '-b', branch, tree.dir, base]);
  return base;
}

/** 提交工作树里的全部改动，返回当前提交；相对起点没有任何改动时返回 null */
export async function commitAll(tree: Tree, base: string, message: string): Promise<string | null> {
  await inTree(tree, ['add', '-A']);
  const staged = await inTree(tree, ['diff', '--cached', '--name-only']);
  // 解决冲突后内容可能和自己原来的一样，这时也要提交，才算把别人的改动合进来
  if (staged.trim() || (await merging(tree))) await inTree(tree, ['commit', '-q', '-m', message]);
  const head = (await inTree(tree, ['rev-parse', 'HEAD'])).trim();
  return head === base ? null : head;
}

export async function changesSince(tree: Tree, base: string): Promise<FileChange[]> {
  const args = [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    base,
    'HEAD',
  ];
  return parseDiff(await inTree(tree, args));
}

/** 还没提交的文件，被忽略的不算 */
export async function pendingFiles(tree: Tree): Promise<string[]> {
  const out = await inTree(tree, ['status', '--porcelain']);
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3));
}

/**
 * 回到起点重来。先把现有改动提交并另存为备份引用，不直接丢弃。
 * ignoredToo 连被忽略的文件（如 node_modules）一起清掉，它们不在备份里。
 */
export async function resetWorktree(
  tree: Tree,
  base: string,
  backup: string,
  ignoredToo = false,
): Promise<void> {
  const head = await commitAll(tree, base, '重来之前的备份');
  if (head) await inTree(tree, ['update-ref', `refs/qunjiang/backup/${backup}`, head]);
  await inTree(tree, ['reset', '-q', '--hard', base]);
  await inTree(tree, ['clean', ignoredToo ? '-ffdxq' : '-fdq']);
}

const merging = (tree: Tree) =>
  inTree(tree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).then(
    () => true,
    () => false,
  );

export const headOf = async (tree: Tree) => (await inTree(tree, ['rev-parse', 'HEAD'])).trim();

/** commit 里是不是已经有 part 的全部改动 */
export const contains = (repo: string, commit: string, part: string) =>
  git(repo, ['merge-base', '--is-ancestor', part, commit]).then(
    () => true,
    () => false,
  );

/** 丢掉没做完的合并。上次停在合并中间时，重来之前先回到干净的状态 */
export async function settleTree(tree: Tree): Promise<void> {
  await inTree(tree, ['merge', '--abort']).catch(() => {});
  await inTree(tree, ['reset', '-q', '--hard']);
}

export const moveTo = (tree: Tree, commit: string) =>
  inTree(tree, ['reset', '-q', '--hard', commit]);

/** 合入另一个提交，返回冲突的文件。有冲突时停在冲突状态，由调用方决定怎么办 */
export async function mergeIn(tree: Tree, commit: string, message: string): Promise<string[]> {
  // 不用使用者本机记住过的冲突解法，平台不替人做这个决定
  const args = ['-c', 'rerere.enabled=false', 'merge', '-q', '--no-ff', '-m', message, commit];
  try {
    await inTree(tree, args);
    return [];
  } catch (e) {
    const out = await inTree(tree, ['diff', '--name-only', '--diff-filter=U']);
    const files = out.split('\n').filter(Boolean);
    if (!files.length) throw e;
    return files;
  }
}

/** 还留着冲突标记的文件 */
export async function unresolved(dir: string, files: string[]): Promise<string[]> {
  const left = await Promise.all(
    files.map(async (f) => {
      const text = await readFile(join(dir, f), 'utf8').catch(() => '');
      return /^(<{7} |>{7} )/m.test(text) ? [f] : [];
    }),
  );
  return left.flat();
}

/** 只用来检查的工作树：不带分支，内容随时可以丢掉 */
export async function addCheckTree(tree: Tree, commit: string): Promise<string> {
  await dropCheckTree(tree);
  const at = (await git(tree.repo, ['rev-parse', commit])).trim();
  await git(tree.repo, ['worktree', 'add', '-q', '--detach', tree.dir, at]);
  return at;
}

export async function dropCheckTree(tree: Tree): Promise<void> {
  const known = await realpath(tree.dir).catch(() => null);
  if (known) {
    await git(tree.repo, ['worktree', 'remove', '--force', known]).catch(() => {});
    await rm(known, { recursive: true, force: true });
  }
  await git(tree.repo, ['worktree', 'prune']);
}

/** 切到指定提交，丢掉上次检查留下的文件。被忽略的依赖目录保留 */
export async function checkoutAt(tree: Tree, commit: string): Promise<void> {
  await inTree(tree, ['reset', '-q', '--hard']);
  await inTree(tree, ['clean', '-fdq']);
  await inTree(tree, ['checkout', '-q', '-f', '--detach', commit]);
}

const MANIFEST =
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|\.yarnrc\.yml|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|libs\.versions\.toml|gradle-wrapper\.properties|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock))$/;

/** 两个提交之间改过的依赖清单 */
export async function changedManifests(repo: string, from: string, to: string): Promise<string[]> {
  const out = await git(repo, ['diff', '--name-only', '--no-renames', from, to]);
  return out.split('\n').filter((f) => MANIFEST.test(f));
}

/** 移除工作树目录，分支保留。没提交的改动先提交到分支上，所以总能找回来。 */
export async function removeWorktree(tree: Tree, base: string): Promise<void> {
  const known = await realpath(tree.dir).catch(() => null);
  if (known) {
    await commitAll(tree, base, '清理工作树之前的改动');
    await git(tree.repo, ['worktree', 'remove', '--force', known]);
  } else {
    await git(tree.repo, ['worktree', 'prune']);
  }
}

export function parseDiff(text: string): FileChange[] {
  return text
    .split(/^(?=diff --git )/m)
    .filter(Boolean)
    .map((block): FileChange => {
      const added = /^--- a\/(.+)$/m.exec(block)?.[1];
      const now = /^\+\+\+ b\/(.+)$/m.exec(block)?.[1];
      // 空文件和二进制文件没有 ---/+++ 两行，从标题行取；此时两侧路径相同
      const head = /^diff --git (.+)$/m.exec(block)![1];
      const path = (now ?? added ?? head.slice(2, (head.length - 1) / 2)).replace(/\t$/, '');
      const kind = /^new file mode/m.test(block)
        ? 'added'
        : /^deleted file mode/m.test(block)
          ? 'deleted'
          : 'modified';
      const at = block.search(/^@@/m);
      if (at < 0) {
        return {
          path,
          kind,
          patch: /^Binary files/m.test(block)
            ? '@@ 二进制文件，不显示内容 @@'
            : '@@ 没有内容变化 @@',
        };
      }
      const lines = block.slice(at).replace(/\n$/, '').split('\n');
      const cut = lines.length > MAX_PATCH_LINES;
      return {
        path,
        kind,
        patch: [
          ...lines.slice(0, MAX_PATCH_LINES),
          ...(cut ? [`@@ 内容过长，只显示前 ${MAX_PATCH_LINES} 行 @@`] : []),
        ].join('\n'),
      };
    });
}
