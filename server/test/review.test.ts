import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { touchedChecks } from '../../shared/checks.ts';
import type { FileChange } from '../../shared/model.ts';
import { judge, parseDisputes, parseReview, placeFiles } from '../src/review.ts';

const one = {
  title: 't',
  violates: 'v',
  files: [{ path: './repro/a.mjs', content: '// ```json\n{}' }],
  command: 'node repro/a.mjs',
  expected: 'e',
  proof: 'p',
};
const wrap = (v: object) => `先说几句 {"a":1}\n\`\`\`json\n${JSON.stringify(v, null, 2)}\n\`\`\`\n`;

test('评审结果：取最后一段 JSON，内容里带代码块也不影响', () => {
  const draft = wrap({ checked: ['旧'], findings: [] });
  const got = parseReview(draft + wrap({ checked: ['看了'], findings: [one] }));
  assert.deepEqual(got.checked, ['看了']);
  assert.equal(got.findings[0].files[0].path, 'repro/a.mjs');
  assert.deepEqual(parseReview(JSON.stringify({ checked: ['x'], findings: [] })).findings, []);
});

test('评审结果：缺东西时说明缺什么', () => {
  const bad = (v: object) => () => parseReview(wrap(v));
  assert.throws(() => parseReview('没有问题'), /没有找到/);
  assert.throws(bad({ checked: [], findings: [] }), /checked/);
  assert.throws(bad({ checked: ['x'], findings: [{ ...one, proof: '' }] }), /第 1 条缺少 proof/);
  assert.throws(bad({ checked: ['x'], findings: [{ ...one, command: 'a\nb' }] }), /一行/);
  for (const path of ['/etc/x', '../x', 'a/../../x', '.git/config', '~/x'])
    assert.throws(
      bad({ checked: ['x'], findings: [{ ...one, files: [{ path, content: '' }] }] }),
      /相对路径/,
      path,
    );
});

test('重跑判定：两次都失败，而且输出对得上，才算证实', () => {
  const run = (code: number, output = '') => ({ code, output, broken: '' });
  const of = (...runs: Parameters<typeof judge>[0]) => judge(runs, '得到  NaN').verdict;
  assert.equal(of(run(1, '得到 NaN'), run(1, 'x 得到\nNaN')), 'confirmed');
  assert.equal(of(run(0), run(0)), 'unproven');
  assert.equal(of(run(1, '别的错'), run(1, '别的错')), 'unproven');
  assert.equal(of(run(1, '得到 NaN'), run(0)), 'flaky');
  assert.equal(of({ code: 127, output: '', broken: '找不到' }), 'blocked');
});

test('复现文件：不覆盖已有文件，也不跟着软链接写到外面', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qj-rv-'));
  const tree = join(root, 'tree');
  mkdirSync(tree);
  symlinkSync(root, join(tree, 'out'));
  symlinkSync(join(root, 'target'), join(tree, 'link'));
  const put = (path: string, overwrite = false) =>
    placeFiles(tree, [{ path, content: '新' }], overwrite);
  assert.equal(await put('a/b/c.txt'), null);
  assert.match((await put('a/b/c.txt'))!, /已经有了/);
  assert.equal(await put('a/b/c.txt', true), null);
  assert.match((await put('out/x.txt'))!, /外面/);
  assert.match((await put('out/new/x.txt', true))!, /外面/);
  assert.equal(await put('link', true), null);
  assert.equal(existsSync(join(root, 'target')), false);
  assert.equal(readFileSync(join(tree, 'link'), 'utf8'), '新');
});

test('异议和被改动的测试脚本', () => {
  assert.deepEqual(parseDisputes('{"disputes":[{"id":"F-1","reason":" 不对 "},{"id":"F-2"}]}'), [
    { id: 'F-1', reason: '不对' },
  ]);
  assert.deepEqual(parseDisputes('都改好了'), []);
  const file = (path: string, kind: FileChange['kind'] = 'modified') => ({ path, kind, patch: '' });
  assert.deepEqual(
    touchedChecks([
      file('src/a.ts'),
      file('src/a.spec.ts'),
      file('test/b.js'),
      file('test/new.js', 'added'),
      file('package.json'),
      file('src/FooTest.java', 'deleted'),
      file('src/latest.ts'),
    ]),
    ['src/a.spec.ts', 'test/b.js', 'package.json', 'src/FooTest.java'],
  );
});
