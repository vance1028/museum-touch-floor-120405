import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDiagnosedService, fakeDevices, SITE_DIR } from '../src/testing.mjs';

async function setup(t, nowMs = 18500) {
  const model = await buildDiagnosedService({ siteDir: SITE_DIR, nowMs, devices: fakeDevices().devices });
  t.after(() => model.close());
  return model;
}

const STONE_ASSIGN = { left: ['p2', 'p3'], right: ['p3', 'p4'], whole: ['p2', 'p3', 'p4'] };
const WOOD_PRESS_ASSIGN = { edge: ['p3'], whole: ['p3', 'p4'] };
const WOOD_VIBE_ASSIGN = { edge: ['v3'], whole: ['v1', 'v3'] };

test('承诺方案必须通过资格硬校验；不接受的台面与不合格组合被拒绝', async (t) => {
  const { service } = await setup(t);
  assert.throws(() => service.commitPlan('group-stone', { surface: 'vibe', profile: 'stone-c', zoneSetsByPhase: STONE_ASSIGN }),
    /未接受台面/);
  assert.throws(() => service.commitPlan('group-wood', {
    surface: 'press', profile: 'wood-b', zoneSetsByPhase: { edge: ['p1'], whole: ['p1', 'p2'] },
  }), /资格核对/);
  // 合格方案可承诺
  const s = service.commitPlan('group-stone', { surface: 'press', profile: 'stone-c', zoneSetsByPhase: STONE_ASSIGN });
  assert.equal(s.status, 'committed');
  assert.equal(s.withinWindow, true);
});

test('凭据经读头适配器写入、检票进入；设置经控制适配器交付并更新实际装载版本', async (t) => {
  const fake = fakeDevices();
  const model = await buildDiagnosedService({ siteDir: SITE_DIR, nowMs: 18500, devices: fake.devices });
  t.after(() => model.close());
  const svc = model.service;
  svc.commitPlan('group-stone', { surface: 'press', profile: 'stone-c', zoneSetsByPhase: STONE_ASSIGN });
  const cred = await svc.issueCredential('group-stone', { slot: 'group-stone', version: 1, location: 'press', notBefore: 28000, expires: 50000 });
  assert.equal(cred.readerResult.result, 'stored');
  assert.ok(fake.readerCalls.some(([op, ticket]) => op === 'store' && ticket.location === 'press'));
  const scan = await svc.scanEntry('group-stone', { atMs: 28000 });
  assert.equal(scan.result, 'entered');
  assert.equal(svc.sessions.get('group-stone').status, 'running');
  const delivery = await svc.deliverSettings('group-stone', { clockTarget: 26100 });
  assert.equal(delivery.confirmed, true);
  assert.equal(svc.loadedVersions.press.profile, 'stone-c');
  assert.equal(svc.loadedVersions.press.confirmed, true);
  const v = svc.verifyContactVersion('group-stone');
  assert.equal(v.ok, true);
  assert.ok(fake.controlCalls.some((c) => c.key === 'stone-c'));
});

test('凭据发出后的再标定冻结覆盖承诺；暂停→单阶段重证→沿同一凭据接续完成', async (t) => {
  const { service } = await setup(t);
  service.setClock(18500);
  service.commitPlan('group-stone', { surface: 'press', profile: 'stone-c', nowMs: 18500, zoneSetsByPhase: STONE_ASSIGN });
  await service.issueCredential('group-stone', { slot: 'group-stone', version: 1, location: 'press', notBefore: 28000, expires: 50000 });
  await service.scanEntry('group-stone', { atMs: 28000 });
  await service.deliverSettings('group-stone', { clockTarget: 26100 });

  service.reportPhase('group-stone', { phase: 'left', status: 'completed', atMs: 32500 });
  service.reportPhase('group-stone', { phase: 'right', status: 'completed', atMs: 37000 });
  service.reportPhase('group-stone', { phase: 'whole', status: 'running', atMs: 37000 });
  const frozen = JSON.stringify(service.sessions.get('group-stone').coverageCommitment);

  service.raiseIncident('group-stone', { zones: ['p4'], reason: 'p4 再标定' });
  service.pauseSession('group-stone', 'whole 待重证', { atMs: 38500 });
  assert.equal(service.sessions.get('group-stone').coverageFrozen, true);
  assert.equal(JSON.stringify(service.sessions.get('group-stone').coverageCommitment), frozen);

  const view = service.reproofStage('group-stone', { phase: 'whole', ok: true, atMs: 39000, evidence: { note: '仅 whole 重证' } });
  assert.deepEqual(view.completedSegments.map((p) => p.phase), ['left', 'right']);
  assert.equal(view.continueAt.phase, 'whole');
  assert.equal(view.continueAt.status, 'resumable');

  service.reportPhase('group-stone', { phase: 'whole', status: 'completed', atMs: 49500 });
  assert.equal(service.sessions.get('group-stone').status, 'completed');

  const handover = service.handover({ fromShift: 'morning', toShift: 'afternoon', atMs: 50000 });
  const bundle = handover.bundles.find((b) => b.slot === 'group-stone');
  assert.equal(bundle.version, 1);
  assert.equal(bundle.credential.location, 'press');
  assert.equal(bundle.table.actualLoaded.profile, 'stone-c');
  assert.equal(bundle.segmentCoverage.length, 3);
  assert.ok(bundle.segmentCoverage.every((p) => p.status === 'completed'));
});

test('换台保留已完成段、被打断段标记 redo，新凭据版本与新台面绑定', async (t) => {
  const { service } = await setup(t);
  // 旧安排：wood 在 vibe（超出原窗口，允许登记），完成 edge
  service.setClock(60000);
  service.commitPlan('group-wood', { surface: 'vibe', profile: 'wood-a', nowMs: 60000, allowOutsideWindow: true, zoneSetsByPhase: WOOD_VIBE_ASSIGN });
  await service.issueCredential('group-wood', { slot: 'group-wood', version: 1, location: 'vibe', notBefore: 65500, expires: 82000 });
  await service.scanEntry('group-wood', { atMs: 66000, location: 'vibe' });
  service.reportPhase('group-wood', { phase: 'edge', status: 'completed', atMs: 70000, zones: ['v3'] });

  const switched = service.switchTable('group-wood', {
    toSurface: 'press', profile: 'wood-b', atMs: 70000, zoneSetsByPhase: WOOD_PRESS_ASSIGN,
  });
  assert.deepEqual(switched.disposition.preserved.map((p) => p.phase), ['edge']);
  assert.deepEqual(switched.disposition.redo.map((p) => p.phase), ['whole']);
  const ns = switched.session;
  assert.equal(ns.surface, 'press');
  assert.equal(ns.phases.find((p) => p.phase === 'edge').status, 'completed');
  assert.equal(ns.phases.find((p) => p.phase === 'edge').carriedFrom.surface, 'vibe');
  assert.equal(ns.phases.find((p) => p.phase === 'whole').status, 'redo');
  assert.equal(service.sessionHistory.length, 1);

  // 新版凭据绑定 press
  const cred = await service.issueCredential('group-wood', { slot: 'group-wood', version: 2, location: 'press', notBefore: 81200, expires: 98000 });
  assert.equal(cred.location, 'press');
  assert.equal(cred.version, 2);

  // 交接包按凭据版本分别解释旧 vibe 会话与新 press 会话
  const handover = service.handover({ fromShift: 'morning', toShift: 'evening', atMs: 98000 });
  const v1 = handover.bundles.find((b) => b.slot === 'group-wood' && b.version === 1);
  const v2 = handover.bundles.find((b) => b.slot === 'group-wood' && b.version === 2);
  assert.equal(v1.table.surface, 'vibe');
  assert.equal(v1.table.superseded, true);
  assert.equal(v1.segmentCoverage.find((p) => p.phase === 'edge').status, 'completed');
  assert.equal(v2.table.surface, 'press');
  assert.equal(v2.table.superseded, false);
});

test('倒班后受理新批次：窗口排除执行阶段，台账快照可序列化', async (t) => {
  const { service } = await setup(t);
  service.setClock(38000);
  service.commitPlan('group-stone', { surface: 'press', profile: 'stone-c', nowMs: 18500, zoneSetsByPhase: STONE_ASSIGN });
  service.reportPhase('group-stone', { phase: 'whole', status: 'running', atMs: 38000 });
  const accepted = service.acceptBatch({
    atMs: 38000, group: 'group-next', exhibit: 'wood', preferred: 'press',
    acceptedSurfaces: ['press', 'vibe'], earliestMs: 52000, waitThroughMs: 90000, phaseLengthsMs: [4500, 11500],
  });
  assert.equal(accepted.booking.id, 'group-next');
  // 38000 时 press 窗口首个起点受 whole 执行段限制为 49500（activeStages 来自 running 阶段）
  assert.equal(accepted.windows.press[0].start, 49500);
  const snap = service.snapshot();
  const json = JSON.stringify(snap);
  assert.ok(json.includes('group-next'));
  assert.ok(snap.ledger.length > 5);
});
