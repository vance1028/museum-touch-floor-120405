import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDiagnosedService, SITE_DIR } from '../src/testing.mjs';
import { buildCalendar, placeSession, enumerateOptions, actualWindows } from '../src/schedule.mjs';
import { freeWindows } from '../src/util.mjs';

async function model(t) {
  const m = await buildDiagnosedService({ siteDir: SITE_DIR });
  t.after(() => m.close());
  return m;
}

test('stone 在受理时刻 18500  forward 排程恰好命中 [28000,49500]，余量 500ms', async (t) => {
  const { site, service } = await model(t);
  const booking = service.bookings.get('group-stone');
  const calendar = buildCalendar({ contract: site.contract, evidence: service.evidence });
  const r = placeSession({ booking, surface: 'press', contract: site.contract, calendar, nowMs: 18500 });
  assert.equal(r.feasible, true);
  assert.deepEqual([r.schedule.experience.start, r.schedule.experience.end], [28000, 49500]);
  assert.equal(r.schedule.slackMs, 500);
  assert.deepEqual(r.schedule.phaseIntervals.map((p) => [p.start, p.end]),
    [[28000, 32500], [32500, 37000], [37000, 49500]]);
});

test('vibe 被确认占用窗 [21800,51000] 锁住，wood 在其时限内无法安排', async (t) => {
  const { site, service } = await model(t);
  const booking = service.bookings.get('group-wood');
  const calendar = buildCalendar({ contract: site.contract, evidence: service.evidence });
  const r = placeSession({ booking, surface: 'vibe', contract: site.contract, calendar, nowMs: 18400 });
  assert.equal(r.feasible, false);
  // 装载段只能排在占用窗之后
  assert.ok(r.schedule.load.start >= 51000);
  assert.ok(r.schedule.experience.end > booking.waitThroughMs);
});

test('实际窗口排除仍在执行的阶段：38000 时 press 首个窗口从 whole 结束 49500 起', async (t) => {
  const { site, service } = await model(t);
  const windows = actualWindows({
    contract: site.contract, evidence: service.evidence, surface: 'press', nowMs: 38000,
    activeStages: [{ bookingId: 'group-stone', surface: 'press', phase: 'whole', status: 'running', startMs: 37000, currentStartMs: 37000, endMs: 49500 }],
  });
  assert.equal(windows[0].start, 49500);
  // vibe 在 24000 的窗口仍从 51000 起（hold）
  const vibe = actualWindows({ contract: site.contract, evidence: service.evidence, surface: 'vibe', nowMs: 24000 });
  assert.equal(vibe[0].start, 51000);
});

test('freeWindows 合并繁忙区间并切出空闲段', () => {
  const wins = freeWindows([{ start: 10, end: 20 }, { start: 20, end: 30 }], 0, 100);
  // 端点相接不重叠：[10,30) 连续占用，空闲 [0,10) 与 [30,100)
  assert.deepEqual(wins.map((w) => [w.start, w.end]), [[0, 10], [30, 100]]);
});

test('枚举两组方案：4 种排列×台面分配，24000 决策点无全可行方案且都给出剩余窗口', async (t) => {
  const { site, service } = await model(t);
  const bookings = [...service.bookings.values()].filter((b) => b.id.startsWith('group-'));
  const options = enumerateOptions({
    bookings, surfaceQualifications: service.qualification,
    contract: site.contract, evidence: service.evidence, nowMs: 24000,
  });
  assert.equal(options.length, 4);
  assert.ok(options.every((o) => !o.feasible));
  for (const o of options) {
    assert.ok(o.residualWindows.press.length >= 1);
    assert.ok(o.residualWindows.vibe.length >= 1);
  }
  // 最优分支至少有一个组在 press 上按时完成（wood-first 的 wood [31600,47600]）
  const best = options[0];
  const wood = best.placed.find((p) => p.bookingId === 'group-wood');
  assert.equal(wood.feasible, true);
  assert.deepEqual([wood.schedule.experience.start, wood.schedule.experience.end], [31600, 47600]);
});

test('共享布置班组串行：先排 wood-vibe 后 stone-press 时 stone 布置被推后 1000ms 越限', async (t) => {
  const { site, service } = await model(t);
  const wood = service.bookings.get('group-wood');
  const stone = service.bookings.get('group-stone');
  const calendar = buildCalendar({ contract: site.contract, evidence: service.evidence });
  const rw = placeSession({ booking: wood, surface: 'vibe', contract: site.contract, calendar, nowMs: 18500 });
  if (rw.schedule) {
    calendar.surface.get('vibe').push(rw.schedule.reservation);
    calendar.crew.push(rw.schedule.crewSetup);
  }
  const rs = placeSession({ booking: stone, surface: 'press', contract: site.contract, calendar, nowMs: 18500 });
  // wood-vibe 的班组段占用 [18500,24000)，stone 班组最早 [24000,29500) -> S=29500 -> E=51000 > 50000
  assert.equal(rs.schedule.experience.start, 29500);
  assert.equal(rs.feasible, false);
});
