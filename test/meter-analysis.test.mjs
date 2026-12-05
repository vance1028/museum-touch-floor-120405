import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDiagnosedService, SITE_DIR } from '../src/testing.mjs';
import { decodeBlocks, analyzeMeter, METER_CHANNELS } from '../src/meter.mjs';
import { unwrapHeads, UINT32 } from '../src/util.mjs';
import { readFile } from 'node:fs/promises';

test('仪表二进制按帧解码：3 条记录、校准与块首时刻与台架一致', async (t) => {
  const model = await buildDiagnosedService({ siteDir: SITE_DIR });
  t.after(() => model.close());
  const { meterReply } = model;
  assert.equal(meterReply.records.length, 3);
  assert.deepEqual(meterReply.records.map((r) => r.number), [1, 2, 3]);
  assert.deepEqual(meterReply.records.map((r) => r.calib), [1, 1, 2]);
  assert.deepEqual(meterReply.records.map((r) => r.headTick), [4294967190, 394, 794]);
  assert.ok(meterReply.buffer.length === 126);
  // 再解码一次幂等
  assert.equal(decodeBlocks(meterReply.buffer).length, 3);
  assert.equal(METER_CHANNELS.join(','), 'p2,p3,p4');
});

test('uint32 回绕展开：首块锚定 22700ms，回绕点约 22806ms，不拆成两台仪表', async (t) => {
  const model = await buildDiagnosedService({ siteDir: SITE_DIR });
  t.after(() => model.close());
  const a = model.service.meterAnalysis;
  assert.deepEqual(unwrapHeads([4294967190, 394, 794, 1194]), [0, 500, 900, 1300]);
  assert.equal(a.anchor.siteMs, 22700);
  assert.equal(a.wrapEvents.length, 1);
  assert.equal(a.wrapEvents[0].wrapSiteMs, 22806);
  assert.deepEqual(a.epochs, [2]);
  // 块首场地时刻
  assert.deepEqual(a.timeline.map((b) => b.siteHeadMs), [22700, 23200, 23600]);
});

test('校准2 偏移被识别并修正，p4 的近零段是真实局部失接触而非偏移', async (t) => {
  const model = await buildDiagnosedService({ siteDir: SITE_DIR });
  t.after(() => model.close());
  const a = model.service.meterAnalysis;
  const calib2 = a.offsetFindings.find((f) => f.calib === 2);
  assert.deepEqual(calib2.codeOffsetsByChannel, { p2: 2, p3: -3, p4: 9 });
  const seg = a.contactLoss.segments;
  assert.equal(seg.length, 1);
  assert.deepEqual([seg[0].zone, seg[0].fromMs, seg[0].untilMs, seg[0].durationMs, seg[0].recovered],
    ['p4', 23600, 23800, 200, true]);
  assert.ok(seg[0].minKpa < 0);
  // 块3 第一个 p4 样点：原始 -10 + 校准 +9 = -1 码 = -0.02 kPa
  const p4 = a.rawSamplesByChannel.p4;
  const firstLoss = p4.find((s) => s.siteMs === 23600);
  assert.equal(firstLoss.rawCode, -10);
  assert.equal(firstLoss.calibratedCode, -1);
  assert.ok(Math.abs(firstLoss.kpa + 0.02) < 1e-9);
  // 恢复样点
  const recovered = p4.find((s) => s.siteMs === 23800);
  assert.ok(recovered.kpa > 4);
  // p2/p3 全程有接触响应
  const p2 = a.channels.find((c) => c.channel === 'p2');
  const p3 = a.channels.find((c) => c.channel === 'p3');
  assert.ok(p2.responsive && p3.responsive);
  assert.equal(p2.lossSegments.length, 0);
  assert.equal(p3.lossSegments.length, 0);
});

test('原始输入脚本与现场资料一致（防夹具漂移）', async () => {
  const raw = await readFile(new URL('../site/meter-input.ndjson', import.meta.url), 'utf8');
  const ops = raw.trim().split('\n').map((line) => JSON.parse(line).op);
  assert.deepEqual(ops, ['sample', 'offline', 'skip', 'sample', 'zero', 'sample', 'online']);
  const zero = JSON.parse(raw.trim().split('\n')[4]);
  assert.equal(zero.calib, 2);
  assert.equal(UINT32, 4294967296);
});
