import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/git.ts';

export async function makeRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qj-git-')));
  const repo = join(root, 'repo');
  await git(root, ['init', '-q', '-b', 'main', repo]);
  await git(repo, ['config', 'user.name', 'test']);
  await git(repo, ['config', 'user.email', 'test@example.test']);
  writeFileSync(join(repo, 'a.txt'), '一\n二\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-q', '-m', 'init']);
  return { root, repo, tree: { repo, dir: join(root, 'wt') } };
}
