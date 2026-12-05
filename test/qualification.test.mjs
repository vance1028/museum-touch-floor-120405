import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDiagnosedService, SITE_DIR } from '../src/testing.mjs';
import { validateAssignment } from '../src/qualify.mjs';

async function model(t) {
  const m = await buildDiagnosedService({ siteDir: SITE_DIR });
  t.after(() => m.close());
  return m;
}

test('wood 在 press 凭等效声明用 wood-b：edge=p3、whole={p3,p4} 合格且叠加力度方向正确', async (t) => {
  const { service, site } = await model(t);
  const evidence = service.evidence;
  const diagnosis = service.diagnosis;
  const wood = service.bookings.get('group-wood');
  const result = validateAssignment({
    booking: wood, surface: 'press', profile: 'wood-b',
    zoneSetsByPhase: { edge: ['p3'], whole: ['p3', 'p4'] },
    site, evidence, diagnosis,
  });
  assert.equal(result.ok, true, JSON.stringify(result.phaseResults.map((p) => p.reasons)));
  const whole = result.phaseResults.find((p) => p.phase === 'whole');
  const p3 = whole.forceChecks.find((f) => f.zone === 'p3');
  const p4 = whole.forceChecks.find((f) => f.zone === 'p4');
  // 来向叠加：p3 受 p4 的 neighborKPa[p3]=0.1；p4 受 p3 的 neighborKPa[p4]=0.2
  assert.equal(p3.effectivePressureKPa, 4.2);
  assert.equal(p4.effectivePressureKPa, 5.1);
  assert.ok(whole.warnings.some((w) => w.includes('p4'))); // 瞬时失接触已恢复 -> 需当次复核
});

test('stone 在 press 用 stone-c：left/right/whole 方案合格，whole 必须三通道', async (t) => {
  const { service, site } = await model(t);
  const evidence = service.evidence;
  const diagnosis = service.diagnosis;
  const stone = service.bookings.get('group-stone');
  const result = validateAssignment({
    booking: stone, surface: 'press', profile: 'stone-c',
    zoneSetsByPhase: { left: ['p2', 'p3'], right: ['p3', 'p4'], whole: ['p2', 'p3', 'p4'] },
    site, evidence, diagnosis,
  });
  assert.equal(result.ok, true, JSON.stringify(result.phaseResults.map((p) => p.reasons)));
  const whole = result.phaseResults.find((p) => p.phase === 'whole');
  assert.equal(whole.areaMm2, 6985);
  const p2 = whole.forceChecks.find((f) => f.zone === 'p2');
  assert.equal(p2.effectivePressureKPa, 6.0); // 4.7 + p3->p2 的 1.3，为全段最大但 ≤6.9
  // 资格矩阵中 whole 的唯一合格组合就是 {p2,p3,p4}
  const q = service.qualification.find((x) => x.bookingId === 'group-stone');
  const press = q.surfaces.find((s) => s.surface === 'press');
  const wholePhase = press.profiles.find((p) => p.profile === 'stone-c').phases.find((p) => p.phase === 'whole');
  assert.deepEqual(wholePhase.plans.filter((p) => p.eligible).map((p) => p.zoneSet.join('+')), ['p2+p3+p4']);
});

test('vibe 换垫片后旧 wood-a 的 {v1,v2} 组合因 v2 越界+面积不足而失去资格', async (t) => {
  const { service, site } = await model(t);
  const evidence = service.evidence;
  const diagnosis = service.diagnosis;
  const wood = service.bookings.get('group-wood');
  const result = validateAssignment({
    booking: wood, surface: 'vibe', profile: 'wood-a',
    zoneSetsByPhase: { edge: ['v1', 'v2'], whole: ['v1', 'v2'] },
    site, evidence, diagnosis,
  });
  assert.equal(result.ok, false);
  const whole = result.phaseResults.find((p) => p.phase === 'whole');
  assert.ok(whole.reasons.includes('面积不足'));
  assert.ok(whole.reasons.includes('叠加力度越界'));
  const v2 = whole.forceChecks.find((f) => f.zone === 'v2');
  assert.equal(v2.effectivePressureKPa, 6.6); // 6.2 自身 + v1 来向 0.4
});

test('vibe 保留的独立相邻区 {v1,v3}+wood-a 仍可承担 wood 全阶段（交换操作区的依据）', async (t) => {
  const { service, site } = await model(t);
  const evidence = service.evidence;
  const diagnosis = service.diagnosis;
  const wood = service.bookings.get('group-wood');
  const result = validateAssignment({
    booking: wood, surface: 'vibe', profile: 'wood-a',
    zoneSetsByPhase: { edge: ['v3'], whole: ['v1', 'v3'] },
    site, evidence, diagnosis,
  });
  assert.equal(result.ok, true, JSON.stringify(result.phaseResults.map((p) => p.reasons)));
  const whole = result.phaseResults.find((p) => p.phase === 'whole');
  assert.equal(whole.areaMm2, 4470);
});

test('规则边界：单区面积差 10mm² 判负（v1 edge 2090<2100），p3 单区恰好达标（2410≥2400）', async (t) => {
  const { service, site } = await model(t);
  const evidence = service.evidence;
  const diagnosis = service.diagnosis;
  const wood = service.bookings.get('group-wood');
  const stone = service.bookings.get('group-stone');
  const woodEdgeV1 = validateAssignment({
    booking: wood, surface: 'vibe', profile: 'wood-a',
    zoneSetsByPhase: { edge: ['v1'], whole: ['v1', 'v3'] }, site, evidence, diagnosis,
  });
  assert.equal(woodEdgeV1.phaseResults.find((p) => p.phase === 'edge').ok, false);
  const stoneLeftP3 = validateAssignment({
    booking: stone, surface: 'press', profile: 'stone-c',
    zoneSetsByPhase: { left: ['p3'], right: ['p3', 'p4'], whole: ['p2', 'p3', 'p4'] },
    site, evidence, diagnosis,
  });
  assert.equal(stoneLeftP3.phaseResults.find((p) => p.phase === 'left').ok, true);
});

test('不相邻触区组合（p2+p4 跳过 p3）判为不可连续触及', async (t) => {
  const { service, site } = await model(t);
  const evidence = service.evidence;
  const diagnosis = service.diagnosis;
  const stone = service.bookings.get('group-stone');
  const result = validateAssignment({
    booking: stone, surface: 'press', profile: 'stone-c',
    zoneSetsByPhase: { left: ['p2', 'p4'], right: ['p3', 'p4'], whole: ['p2', 'p3', 'p4'] },
    site, evidence, diagnosis,
  });
  assert.equal(result.ok, false);
  assert.ok(result.phaseResults[0].reasons.some((r) => r.includes('不相邻连通')));
});

test('等效声明与组别接受双重闸门：stone 不能上 vibe', async (t) => {
  const m = await model(t);
  const q = m.service.qualification.find((x) => x.bookingId === 'group-stone');
  const vibe = q.surfaces.find((s) => s.surface === 'vibe');
  assert.equal(vibe.allowed, false);
  assert.equal(vibe.eligible, false);
  assert.ok(vibe.blockers.some((b) => b.includes('组别未接受')));
});
