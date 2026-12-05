// 展项调度：台面资源 + 共享布置班组（count=1）+ 已确认占用窗 + 已承诺/执行中的阶段。
// 时间模型（场地时基毫秒，区间前闭后开）：
//  - 控制器装载设置耗时 contract.surfaces[surface].loadMs，装载动作在该台面控制器上串行；
//  - 共享布置班组每次布置耗时 sharedSetupCrew.durationMs，全局串行，可与控制器装载并行；
//  - 体验从入场检票（scan）开始，时长为各 phaseLengthsMs 之和；
//  - 组别窗口 [earliestMs, waitThroughMs]；deadlineBasis='finish' 要求整段体验在 waitThrough 前结束，
//    'start' 只要求开始不晚于 waitThrough。

import { freeWindows, earliestPlaceable, intervalsOverlap } from './util.mjs';

export const DEFAULT_HORIZON_MS = 90000;

/** 由证据构造资源日历：台面的已确认 workHold 与（可选）已有承诺区间。 */
export function buildCalendar({ contract, evidence, surfaceBusy = {}, crewBusy = [] }) {
  const surfaceCalendar = new Map();
  for (const surface of Object.keys(contract.surfaces)) {
    const busy = [];
    for (const h of evidence.holdsFor(surface)) busy.push({ start: h.fromMs, end: h.untilMs, kind: 'workHold', ref: h });
    for (const b of surfaceBusy[surface] ?? []) busy.push({ ...b, kind: b.kind ?? 'reservation' });
    busy.sort((a, b) => a.start - b.start);
    surfaceCalendar.set(surface, busy);
  }
  return {
    surface: surfaceCalendar,
    crew: [...crewBusy].sort((a, b) => a.start - b.start),
  };
}

/**
 * 为一个预约在指定台面放置一次体验。
 * 返回 {feasible, schedule|null, reasons, windows}。
 */
export function placeSession({
  booking, surface, contract, calendar, nowMs,
  deadlineBasis = 'finish',
  horizonMs = DEFAULT_HORIZON_MS,
  explicitStartMs = null,
}) {
  const surfaceSpec = contract.surfaces[surface];
  if (!surfaceSpec) return { feasible: false, reasons: [`未知台面 ${surface}`] };
  const loadMs = surfaceSpec.loadMs;
  const crewMs = contract.sharedSetupCrew?.durationMs ?? 0;
  const phaseTotal = booking.phaseLengthsMs.reduce((a, b) => a + b, 0);
  const surfaceBusy = calendar.surface.get(surface) ?? [];
  const crewBusy = calendar.crew;
  const reasons = [];

  // 1) 控制器装载：在台面日历上找 >= now 的最早 loadMs 空闲段。
  let loadStart;
  if (explicitStartMs != null) {
    loadStart = explicitStartMs - loadMs;
    if (surfaceBusy.some((b) => intervalsOverlap(loadStart, explicitStartMs, b.start, b.end))) {
      return { feasible: false, reasons: [`指定开始 ${explicitStartMs} 的装载段与台面占用冲突`] };
    }
  } else {
    loadStart = earliestPlaceable(surfaceBusy, loadMs, Math.max(nowMs, booking.atMs ?? nowMs));
    if (loadStart == null) {
      return { feasible: false, reasons: [`台面 ${surface} 在视野内没有 ${loadMs}ms 的装载窗口`] };
    }
  }
  const loadEnd = loadStart + loadMs;

  // 2) 共享班组布置：在班组日历上找 >= now 的最早 crewMs 段（可与装载并行）。
  let crewStart = Math.max(nowMs, booking.atMs ?? nowMs);
  const crewPlace = earliestPlaceable(crewBusy, crewMs, crewStart);
  if (crewPlace == null) {
    // 班组无法在视野内安排：退化为把布置并入关键路径，不阻断但记录。
    crewStart = loadStart;
  } else {
    crewStart = crewPlace;
  }
  const crewEnd = crewStart + crewMs;

  // 3) 体验开始 = 组别最早可入场、装载完成、布置完成三者的最大值。
  let start = Math.max(booking.earliestMs, loadEnd, crewEnd);
  if (explicitStartMs != null) start = Math.max(explicitStartMs, booking.earliestMs);

  // 4) 体验区间在台面上必须空闲（装载段本身已计入本次预留）。
  const experienceBusy = [...surfaceBusy, { start: loadStart, end: loadEnd }];
  const placedStart = earliestPlaceable(experienceBusy, phaseTotal, start);
  if (placedStart == null || placedStart > horizonMs) {
    return { feasible: false, reasons: [`台面 ${surface} 无法在视野 ${horizonMs}ms 内放下 ${phaseTotal}ms 体验段`] };
  }
  start = placedStart;
  const end = start + phaseTotal;

  // 5) 组别接受时限。
  const deadline = booking.waitThroughMs;
  const deadlineOk = deadlineBasis === 'start' ? start <= deadline : end <= deadline;
  if (!deadlineOk) {
    reasons.push(deadlineBasis === 'start'
      ? `体验开始 ${start}ms 晚于组别接受时限 ${deadline}ms`
      : `体验结束 ${end}ms 晚于组别接受时限 ${deadline}ms（开始 ${start}）`);
  }

  const schedule = {
    bookingId: booking.id,
    surface,
    deadlineBasis,
    load: { start: loadStart, end: loadEnd, durationMs: loadMs },
    crewSetup: { start: crewStart, end: crewEnd, durationMs: crewMs },
    experience: { start, end, durationMs: phaseTotal },
    phaseIntervals: buildPhaseIntervals(booking, start),
    reservation: { start: loadStart, end, kind: 'session', bookingId: booking.id },
    deadline,
    slackMs: deadlineBasis === 'start' ? deadline - start : deadline - end,
    feasible: deadlineOk,
  };
  return { feasible: deadlineOk, schedule, reasons, windowsAfter: residualWindows(schedule, surfaceBusy, horizonMs) };
}

export function buildPhaseIntervals(booking, startMs) {
  const steps = booking.exhibit ? null : null;
  let cursor = startMs;
  return (booking.phaseLengthsMs ?? []).map((len, i) => {
    const item = { index: i, start: cursor, end: cursor + len, durationMs: len };
    cursor += len;
    return item;
  });
}

function residualWindows(schedule, surfaceBusy, horizonMs) {
  const busy = [...surfaceBusy, schedule.reservation];
  return freeWindows(busy, schedule.reservation.end, horizonMs, 0);
}

/**
 * 枚举两组（或多组）在可接受台面/资格内的排列与分配方案，返回每种方案的时间线与后续空闲窗口。
 * 不修改传入 calendar；内部按方案逐步追加预留。
 */
export function enumerateOptions({ bookings, surfaceQualifications, contract, evidence, nowMs, deadlineBasis = 'finish', horizonMs = DEFAULT_HORIZON_MS }) {
  const qualByBooking = new Map(surfaceQualifications.map((q) => [q.bookingId, q.surfaces]));
  const options = [];
  // 生成“预约 -> 可选台面”（资格允许且该 profile 全阶段合格）。
  const choices = bookings.map((b) => {
    const qs = qualByBooking.get(b.id) ?? [];
    const surfaces = qs.filter((q) => q.allowed && q.eligible).map((q) => ({
      surface: q.surface,
      profile: q.chosenProfile,
      blockers: q.blockers,
      // 即使有“需装载确认”的阻断，调度仍可生成方案，办理时以实际装载确认为准。
      needsLoadConfirm: q.blockers.some((x) => x.includes('装载确认')),
    }));
    return { booking: b, surfaces };
  });

  // 递归枚举排列 × 台面分配（bookings 数量小，够用）。
  const used = new Array(bookings.length).fill(false);
  const order = [];
  const assignment = [];

  function recurse() {
    if (order.length === bookings.length) {
      const calendar = buildCalendar({ contract, evidence });
      const placed = [];
      const allFeasible = [];
      for (let i = 0; i < order.length; i += 1) {
        const { booking, surface, profile } = assignment[i];
        const result = placeSession({ booking, surface, contract, calendar, nowMs, deadlineBasis, horizonMs });
        placed.push({ ...result, profile });
        if (result.schedule) {
          calendar.surface.get(surface).push(result.schedule.reservation);
          calendar.crew.push(result.schedule.crewSetup);
        }
        allFeasible.push(result.feasible);
      }
      const feasibleCount = allFeasible.filter(Boolean).length;
      options.push({
        id: `opt-${options.length + 1}`,
        order: order.map((b) => b.id),
        assignments: assignment.map((a) => ({ bookingId: a.booking.id, surface: a.surface, profile: a.profile })),
        placed: placed.map((p) => ({
          bookingId: p.schedule?.bookingId ?? p.booking?.id ?? null,
          surface: p.schedule?.surface ?? p.surface ?? null,
          profile: p.profile ?? null,
          feasible: p.feasible,
          reasons: p.reasons,
          schedule: p.schedule ? serializeSchedule(p.schedule) : null,
        })),
        feasible: feasibleCount === bookings.length,
        feasibleCount,
        totalCount: bookings.length,
        residualWindows: collectResidualWindows(placed, contract, evidence, nowMs, horizonMs),
      });
      return;
    }
    for (let bi = 0; bi < bookings.length; bi += 1) {
      if (used[bi]) continue;
      const choice = choices[bi];
      if (!choice.surfaces.length) {
        // 仍记录一个无解分支
        used[bi] = true; order.push(bookings[bi]); assignment.push({ booking: bookings[bi], surface: null, profile: null });
        recurse();
        order.pop(); assignment.pop(); used[bi] = false;
        continue;
      }
      used[bi] = true; order.push(bookings[bi]);
      for (const s of choice.surfaces) {
        assignment.push({ booking: bookings[bi], surface: s.surface, profile: s.profile });
        recurse();
        assignment.pop();
      }
      order.pop(); used[bi] = false;
    }
  }
  recurse();

  // 排序：完全可行优先，其次可行数量，再按最晚结束时间。
  options.sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    if (b.feasibleCount !== a.feasibleCount) return b.feasibleCount - a.feasibleCount;
    return latestEnd(a) - latestEnd(b);
  });
  return options;
}

function collectResidualWindows(placed, contract, evidence, nowMs, horizonMs) {
  const out = {};
  for (const surface of Object.keys(contract.surfaces)) {
    const busy = evidence.holdsFor(surface).map((h) => ({ start: h.fromMs, end: h.untilMs }));
    for (const p of placed) {
      if (p.schedule && p.schedule.surface === surface) busy.push(p.schedule.reservation);
    }
    out[surface] = freeWindows(busy, nowMs, horizonMs, 0);
  }
  return out;
}

function latestEnd(option) {
  return Math.max(...option.placed.map((p) => p.schedule?.experience?.end ?? 0));
}

function serializeSchedule(s) {
  return {
    load: s.load, crewSetup: s.crewSetup, experience: s.experience,
    phaseIntervals: s.phaseIntervals, slackMs: s.slackMs,
  };
}

/**
 * 柜台视角：某时刻某台面“当时实际留下的可安排窗口”。
 * 计入已确认占用窗与台账中仍在执行/暂停的阶段（执行中的阶段不得被新申请覆盖）。
 */
export function actualWindows({ contract, evidence, surface, nowMs, horizonMs = DEFAULT_HORIZON_MS, activeStages = [] }) {
  const busy = evidence.holdsFor(surface).map((h) => ({ start: h.fromMs, end: h.untilMs, kind: 'workHold' }));
  for (const stage of activeStages) {
    if (stage.surface !== surface) continue;
    // 执行中/暂停的阶段：保留其整个剩余体验区间（已完成段不挡，但未完成段仍占用）。
    const start = stage.status === 'completed' ? stage.endMs : (stage.currentStartMs ?? stage.startMs);
    const end = stage.endMs;
    if (end > nowMs) busy.push({ start: Math.max(start, nowMs), end, kind: `active-stage:${stage.phase}`, bookingId: stage.bookingId });
  }
  return freeWindows(busy, nowMs, horizonMs, 0);
}
