import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultHome } from '../src/home.ts';

test('数据目录：新用户用新名字，改名前的数据还在就接着用', () => {
  const base = mkdtempSync(join(tmpdir(), 'wj-home-'));
  assert.equal(defaultHome(base), join(base, '.wanjiang'));
  mkdirSync(join(base, '.qunjiang'));
  assert.equal(defaultHome(base), join(base, '.qunjiang'));
  mkdirSync(join(base, '.wanjiang'));
  assert.equal(defaultHome(base), join(base, '.wanjiang'));
});
