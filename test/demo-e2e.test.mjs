import assert from 'node:assert/strict';
import test from 'node:test';
import { runDemo } from '../scripts/demo-day.mjs';
import { SITE_DIR } from '../src/testing.mjs';
import { resolve } from 'node:path';

test('完整每日调度演练（真实台架 + 全部叙事断言）通过并落盘报告', { timeout: 60000 }, async () => {
  const result = await runDemo({ siteDir: SITE_DIR, outDir: resolve(SITE_DIR, '..', 'out'), verbose: false });
  assert.equal(result.ok, true, `失败断言：${result.checks.filter((c) => !c.ok).map((c) => c.name).join('；')}`);
  assert.ok(result.checks.length >= 35);
  assert.ok(result.checks.every((c) => c.ok));
});
