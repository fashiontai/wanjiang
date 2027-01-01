import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  addWorktree,
  changesSince,
  commitAll,
  contains,
  git,
  headOf,
  inspectRepo,
  mergeIn,
  removeWorktree,
  resetWorktree,
  settleTree,
  unresolved,
} from '../src/git.ts';
import { makeRepo } from './helpers.ts';

test('工作树里的改动由平台提交，并能算出新增、修改、删除', async () => {
  const { repo, tree } = await makeRepo();
  const base = await addWorktree(tree, 'qunjiang/n-1');
  assert.equal(await commitAll(tree, base, '空'), null);
  writeFileSync(join(tree.dir, 'a.txt'), '一\n三\n');
  writeFileSync(join(tree.dir, '说明 文档.md'), '你好\n');
  writeFileSync(join(tree.dir, 'empty'), '');
  writeFileSync(join(tree.dir, 'bin'), Buffer.from([0, 1, 2, 0]));
  assert.ok(await commitAll(tree, base, '改动'));
  const files = Object.fromEntries((await changesSince(tree, base)).map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(files).sort(), ['a.txt', 'bin', 'empty', '说明 文档.md'].sort());
  assert.equal(files['a.txt'].kind, 'modified');
  assert.match(files['a.txt'].patch, /^@@ .*\n 一\n-二\n\+三$/);
  assert.equal(files['说明 文档.md'].kind, 'added');
  assert.match(files['bin'].patch, /二进制/);
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), '一\n二\n', '主仓库不受影响');
});

test('平台提交时不运行仓库钩子，也不受工作树里被改过的 .git 影响', async () => {
  const { root, repo, tree } = await makeRepo();
  const base = await addWorktree(tree, 'qunjiang/n-2');
  const mark = join(root, 'hook-ran');
  writeFileSync(join(repo, '.git/hooks/pre-commit'), `#!/bin/sh\ntouch ${mark}\n`);
  chmodSync(join(repo, '.git/hooks/pre-commit'), 0o755);
  writeFileSync(join(tree.dir, '.git'), `gitdir: ${join(root, 'evil')}\n`);
  writeFileSync(join(tree.dir, 'b.txt'), 'b\n');
  assert.ok(await commitAll(tree, base, '改动'));
  assert.equal(existsSync(mark), false);
});

test('从起点重来会清空改动，但原改动留有备份', async () => {
  const { repo, tree } = await makeRepo();
  const base = await addWorktree(tree, 'qunjiang/n-3');
  writeFileSync(join(tree.dir, 'a.txt'), '改过\n');
  await resetWorktree(tree, base, 'n-3-1');
  assert.equal(readFileSync(join(tree.dir, 'a.txt'), 'utf8'), '一\n二\n');
  assert.equal(await git(repo, ['show', 'refs/qunjiang/backup/n-3-1:a.txt']), '改过\n');
});

test('清理工作树后目录消失，没提交的改动仍在分支上', async () => {
  const { repo, tree } = await makeRepo();
  const base = await addWorktree(tree, 'qunjiang/n-4');
  writeFileSync(join(tree.dir, 'a.txt'), '没提交\n');
  await removeWorktree(tree, base);
  assert.equal(existsSync(tree.dir), false);
  assert.equal(await git(repo, ['show', 'qunjiang/n-4:a.txt']), '没提交\n');
});

test('添加仓库时检查路径', async () => {
  const { root, repo } = await makeRepo();
  assert.deepEqual(await inspectRepo(repo), { dir: repo, branch: 'main', dirty: 0 });
  await assert.rejects(inspectRepo(root), /不是 Git 仓库/);
  await assert.rejects(inspectRepo(join(root, '没有')), /不存在/);
});

test('合并：能合就合；冲突时列出文件，可以撤销，也可以解决后提交', async () => {
  const { repo, root, tree } = await makeRepo();
  const other = { repo, dir: join(root, 'other') };
  const base = await addWorktree(tree, 'one');
  await addWorktree(other, 'two', base);
  writeFileSync(join(tree.dir, 'a.txt'), '一\n甲\n');
  writeFileSync(join(tree.dir, 'b.txt'), '新\n');
  const one = (await commitAll(tree, base, '一号'))!;
  writeFileSync(join(other.dir, 'a.txt'), '一\n乙\n');
  const two = (await commitAll(other, base, '二号'))!;

  assert.deepEqual(await mergeIn(other, one, '带入'), ['a.txt']);
  assert.deepEqual(await unresolved(other.dir, ['a.txt']), ['a.txt']);
  await settleTree(other);
  assert.equal(await headOf(other), two);
  assert.equal(existsSync(join(other.dir, 'b.txt')), false);

  await mergeIn(other, one, '带入');
  // 完全保留自己的写法，也要留下合并记录
  writeFileSync(join(other.dir, 'a.txt'), '一\n乙\n');
  assert.deepEqual(await unresolved(other.dir, ['a.txt']), []);
  const done = (await commitAll(other, one, '二号'))!;
  assert.ok(await contains(repo, done, one));
  assert.equal(await contains(repo, two, one), false);
  // 起点换成带入的提交后，只算自己的改动
  assert.deepEqual(
    (await changesSince(other, one)).map((f) => f.path),
    ['a.txt'],
  );
  assert.deepEqual(await mergeIn(tree, done, '并入'), []);
});
