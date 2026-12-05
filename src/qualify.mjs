// 体验资格核对：材料（展项声明区间）、力度（叠加邻区载荷后）、访客接触区（实测面积 + 连续相邻）、
// 台垫版本与实际装载设置版本。任何一条硬规则不满足，对应阶段乃至整段体验失去资格。

import { adjacent } from './evidence.mjs';
import { sum } from './util.mjs';

const UNLISTED_NEIGHBOR_UPPER_KPA = 0.15; // README：未列出的邻区在该次载荷下取 0..0.15 kPa

/** 建立 (exhibit, surface) -> 候选设置 profile 的索引：来自实测样本、控制器挡位、已启用配置。 */
export function buildProfileIndex(site, evidence) {
  const { contract, actuator } = site;
  const index = new Map(); // `${exhibit}:${surface}` -> candidates[]
  const ensure = (exhibit, surface) => {
    const key = `${exhibit}:${surface}`;
    if (!index.has(key)) index.set(key, []);
    return index.get(key);
  };
  const exhibitFromProfile = (profile) => {
    const head = String(profile).split('-')[0];
    return contract.exhibits[head] ? head : null;
  };
  // 实测样本里出现的 profile
  for (const s of evidence.samples) {
    const exhibit = exhibitFromProfile(s.profile);
    if (!exhibit) continue;
    const list = ensure(exhibit, s.surface);
    if (!list.some((c) => c.profile === s.profile)) {
      const config = evidence.configs
        .filter((c) => c.surface === s.surface && c.profile === s.profile)
        .sort((a, b) => b.appliedMs - a.appliedMs)[0] ?? null;
      const command = s.surface === actuator.device
        ? Object.entries(actuator.commands).find(([key, cmd]) => key === s.profile || cmd.state === s.profile)
        : null;
      list.push({
        profile: s.profile,
        commandKey: command?.[0] ?? null,
        commandDurationMs: command?.[1]?.durationMs ?? null,
        configRev: config?.rev ?? null,
        configAppliedMs: config?.appliedMs ?? null,
        configPadRevision: config?.padRevision ?? null,
        measured: true,
      });
    }
  }
  // 控制器可下发挡位（即使暂无样本也登记，资格仍需实测）
  if (actuator?.commands) {
    for (const [key, cmd] of Object.entries(actuator.commands)) {
      const exhibit = exhibitFromProfile(key) ?? exhibitFromProfile(cmd.state);
      if (!exhibit || key === 'clear') continue;
      const surface = actuator.device;
      const list = ensure(exhibit, surface);
      if (!list.some((c) => c.profile === cmd.state || c.commandKey === key)) {
        list.push({ profile: cmd.state, commandKey: key, commandDurationMs: cmd.durationMs, configRev: null, configAppliedMs: null, configPadRevision: null, measured: false });
      }
    }
  }
  return index;
}

/** 一个区位在指定 profile + 当前台垫版本下的“有效叠加力度”计算。 */
export function evaluateZoneSet({ contract, evidence, surface, profile, zoneSet, meterAnalysis = null }) {
  const zones = contract.surfaces[surface].zones;
  const set = [...zoneSet];
  const checks = [];
  const reasons = [];
  const warnings = [];

  // 1) 区位存在性
  for (const z of set) {
    if (!zones.includes(z)) return { eligible: false, connected: false, reasons: [`${surface} 没有区位 ${z}`], checks, forceChecks: [], warnings };
  }

  // 2) 相邻连通性：需要同时触摸的面必须能够连续触及
  const connected = isConnected(contract, surface, set);
  if (!connected) {
    reasons.push(`触区 ${set.join('+')} 在 ${surface} 上不相邻连通，无法同时连续触及`);
  }

  // 3) 每个区必须有“当前台垫版本 + 该 profile”的带载实测
  const matched = new Map();
  for (const z of set) {
    const currentRev = evidence.currentPadRevision(surface, z);
    const candidates = evidence.samplesFor(surface, { profile, zone: z });
    const sample = candidates
      .filter((s) => s.padRevision === currentRev)
      .sort((a, b) => b.atMs - a.atMs)[0] ?? null;
    if (!sample) {
      const anyRev = candidates.map((s) => `r${s.padRevision}@${s.atMs}`).join(',') || '无记录';
      reasons.push(`${z} 缺少当前台垫 r${currentRev} 下 profile=${profile} 的带载实测（历史：${anyRev}）`);
      checks.push({ zone: z, ok: false, rule: 'current-pad-measurement' });
      continue;
    }
    matched.set(z, sample);
    checks.push({ zone: z, ok: true, rule: 'current-pad-measurement', atMs: sample.atMs, padRevision: sample.padRevision });
  }

  if (matched.size !== set.length) {
    return { eligible: false, connected, reasons, checks, warnings, forceChecks: [], matched: [...matched.values()] };
  }

  // 4) 面积：实测接触面积之和（各区面积不交叠）
  const areaMm2 = sum([...matched.values()].map((s) => s.contactMm2));

  // 5) 力度叠加：有效压力 = 本区实测 + 同段其他区经相邻关系来向的邻区载荷
  const forceChecks = [];
  for (const z of set) {
    const own = matched.get(z);
    let incoming = 0;
    const contributions = [];
    for (const q of set) {
      if (q === z) continue;
      const qSample = matched.get(q);
      const listed = qSample.neighborKPa?.[z];
      if (listed != null) {
        incoming += listed;
        contributions.push({ from: q, kPa: listed, basis: 'reported-neighborKPa' });
      } else if (contract.adjacent.some(([a, b]) => (a === z && b === q) || (a === q && b === z))) {
        incoming += UNLISTED_NEIGHBOR_UPPER_KPA;
        contributions.push({ from: q, kPa: UNLISTED_NEIGHBOR_UPPER_KPA, basis: 'unlisted-upper-bound' });
      }
    }
    const effectivePressure = round3(own.pressureKPa + incoming);
    forceChecks.push({
      zone: z, ownPressureKPa: own.pressureKPa, incomingNeighborKPa: round3(incoming),
      effectivePressureKPa: effectivePressure, loadN: own.loadN,
      contactMm2: own.contactMm2, contributions,
    });
  }

  // 6) 独立记录器通道健康门（仅 press 的 p2/p3/p4）
  if (meterAnalysis?.channels) {
    for (const z of set) {
      const ch = meterAnalysis.channels.find((c) => c.channel === z);
      if (!ch) continue;
      const unrecovered = ch.lossSegments.filter((s) => !s.recovered);
      if (unrecovered.length) {
        reasons.push(`独立记录器显示 ${z} 存在未恢复的局部失接触（${unrecovered.map((s) => `${s.fromMs}-${s.untilMs}`).join(',')}），不能计入连续覆盖`);
      } else if (ch.lossSegments.length) {
        warnings.push(`${z} 曾有瞬时失接触并已恢复（${ch.lossSegments.map((s) => `${s.fromMs}–${s.untilMs}ms`).join(',')}），装载该设置时须以当次实测复核`);
      }
      if (!ch.responsive) reasons.push(`独立记录器通道 ${z} 无有效接触响应`);
    }
  }

  return {
    eligible: connected && reasons.length === 0,
    connected,
    zoneSet: set,
    areaMm2,
    forceChecks,
    reasons,
    warnings,
    samples: [...matched.values()],
  };
}

/** 枚举某阶段所有满足面积的连通触区组合及其评估结果。 */
export function findPhasePlans({ contract, evidence, surface, profile, phaseAreaMm2, exhibit, meterAnalysis = null }) {
  const zones = contract.surfaces[surface].zones;
  const exhibitSpec = contract.exhibits[exhibit];
  const plans = [];
  for (let mask = 1; mask < (1 << zones.length); mask += 1) {
    const set = zones.filter((_, i) => mask & (1 << i));
    const evalResult = evaluateZoneSet({ contract, evidence, surface, profile, zoneSet: set, meterAnalysis });
    if (!evalResult.connected) continue;
    const forceChecks = evalResult.forceChecks ?? [];
    const areaOk = evalResult.areaMm2 >= phaseAreaMm2;
    const pressureOk = forceChecks.every((f) =>
      f.effectivePressureKPa >= exhibitSpec.pressureKPa[0] &&
      f.effectivePressureKPa <= exhibitSpec.pressureKPa[1]);
    const loadOk = forceChecks.every((f) =>
      f.loadN >= exhibitSpec.loadN[0] && f.loadN <= exhibitSpec.loadN[1]);
    const hardOk = evalResult.reasons.length === 0 && areaOk && pressureOk && loadOk;
    plans.push({
      zoneSet: set,
      areaMm2: evalResult.areaMm2 ?? 0,
      areaRequiredMm2: phaseAreaMm2,
      areaMarginMm2: (evalResult.areaMm2 ?? 0) - phaseAreaMm2,
      connected: true,
      areaOk,
      pressureOk,
      loadOk,
      eligible: hardOk,
      status: hardOk ? 'qualified' : 'disqualified',
      reasons: [
        ...evalResult.reasons,
        ...(areaOk ? [] : [`接触面积 ${evalResult.areaMm2 ?? 0} < 阶段要求 ${phaseAreaMm2} mm²`]),
        ...(pressureOk ? [] : [`叠加后力度越界：${forceChecks
          .filter((f) => f.effectivePressureKPa < exhibitSpec.pressureKPa[0] || f.effectivePressureKPa > exhibitSpec.pressureKPa[1])
          .map((f) => `${f.zone}=${f.effectivePressureKPa}kPa`).join(',')}`]),
        ...(loadOk ? [] : [`负载越界：${forceChecks.filter((f) => f.loadN < exhibitSpec.loadN[0] || f.loadN > exhibitSpec.loadN[1]).map((f) => `${f.zone}=${f.loadN}N`).join(',')}`]),
      ],
      warnings: evalResult.warnings ?? [],
      forceChecks,
    });
  }
  return plans.sort(rankPlans);
}

function rankPlans(a, b) {
  const aOk = a.eligible ? 0 : 1;
  const bOk = b.eligible ? 0 : 1;
  if (aOk !== bOk) return aOk - bOk;
  // 合格组合：优先触区少（组合跟随简单、漏邻区风险低），再看面积余量，最后按区位字典序保证确定性。
  if (a.zoneSet.length !== b.zoneSet.length) return a.zoneSet.length - b.zoneSet.length;
  if (b.areaMarginMm2 !== a.areaMarginMm2) return b.areaMarginMm2 - a.areaMarginMm2;
  return a.zoneSet.join('+').localeCompare(b.zoneSet.join('+'));
}

export function isConnected(contract, surface, set) {
  if (set.length <= 1) return true;
  const edges = contract.adjacent.filter(([a, b]) => set.includes(a) && set.includes(b));
  const adj = new Map(set.map((z) => [z, []]));
  for (const [a, b] of edges) {
    adj.get(a)?.push(b);
    adj.get(b)?.push(a);
  }
  const seen = new Set([set[0]]);
  const stack = [set[0]];
  while (stack.length) {
    const cur = stack.pop();
    for (const nxt of adj.get(cur) ?? []) if (!seen.has(nxt)) { seen.add(nxt); stack.push(nxt); }
  }
  return seen.size === set.length;
}

/**
 * 核对一个研学预约在某台面上的完整体验资格。
 * @param runtime 实际装载核验 { [surface]: {profile, rev, confirmed, source, atMs} }
 */
export function qualifySurface({ booking, surface, site, evidence, diagnosis = null, profileIndex = null, runtime = {} }) {
  const { contract } = site;
  const exhibitSpec = contract.exhibits[booking.exhibit];
  const meterAnalysis = diagnosis?.meter ?? null;
  const groupAccepts = booking.acceptedSurfaces.includes(surface);
  const equivalence = contract.equivalence[booking.exhibit] ?? [];
  const declarationAllows = equivalence.includes(surface);

  const result = {
    surface,
    groupAccepts,
    equivalenceDeclaration: declarationAllows,
    allowed: groupAccepts && declarationAllows,
    profiles: [],
    chosenProfile: null,
    phases: [],
    retainedZones: [],
    blockers: [],
    eligible: false,
  };
  if (!result.allowed) {
    result.blockers.push(
      !groupAccepts ? `组别未接受 ${surface}` : `等效声明未覆盖 ${booking.exhibit}→${surface}`,
    );
    return result;
  }

  const idx = profileIndex ?? buildProfileIndex(site, evidence);
  const candidates = idx.get(`${booking.exhibit}:${surface}`) ?? [];
  const steps = exhibitSpec.steps;
  const phaseAreas = contract.phaseAreasMm2[booking.exhibit];

  for (const cand of candidates) {
    const profileEval = { ...cand, phases: [], fullyEligible: false, blockingReasons: [] };
    for (const phase of steps) {
      const areaRequired = phaseAreas[phase];
      const plans = findPhasePlans({
        contract, evidence, surface, profile: cand.profile,
        phaseAreaMm2: areaRequired, exhibit: booking.exhibit, meterAnalysis,
      });
      const eligiblePlans = plans.filter((p) => p.eligible);
      profileEval.phases.push({
        phase,
        areaRequiredMm2: areaRequired,
        lengthMs: booking.phaseLengthsMs[steps.indexOf(phase)] ?? null,
        plans,
        recommended: eligiblePlans[0] ?? plans[0] ?? null,
        eligible: eligiblePlans.length > 0,
      });
      if (!eligiblePlans.length) {
        profileEval.blockingReasons.push(`${phase} 阶段在 profile=${cand.profile} 下无合格触区组合`);
      }
    }
    profileEval.fullyEligible = profileEval.phases.every((p) => p.eligible);
    const loaded = runtime[surface];
    profileEval.loadedVersion = loaded && loaded.profile === cand.profile
      ? { ...loaded, matches: true }
      : { ...(loaded ?? null), matches: false, note: loaded ? `当前上报装载为 ${loaded.profile}，与该 profile 不一致` : '尚无实际装载核验' };
    result.profiles.push(profileEval);
  }

  // 选择一个“全阶段合格 + 可实际交付/已装载”的 profile 作为推荐。
  const committable = result.profiles
    .filter((p) => p.fullyEligible)
    .sort((a, b) => {
      const aLive = a.commandKey || (a.loadedVersion?.confirmed && a.loadedVersion.matches) ? 0 : 1;
      const bLive = b.commandKey || (b.loadedVersion?.confirmed && b.loadedVersion.matches) ? 0 : 1;
      return aLive - bLive;
    });
  if (committable.length) {
    result.chosenProfile = committable[0].profile;
    result.phases = committable[0].phases;
    result.eligible = true;
    if (!committable[0].commandKey && !(committable[0].loadedVersion?.confirmed && committable[0].loadedVersion.matches)) {
      result.blockers.push(`profile=${committable[0].profile} 虽实测合格，但尚无控制器实际装载确认，办理前必须完成装载并核对版本`);
    }
  } else {
    result.blockers.push('没有任何设置 profile 能同时满足全部阶段的面积、相邻与叠加力度要求');
  }

  // 检修后仍可保留的独立合格区位（局部标定失效不牵连全场）。
  result.retainedZones = findRetainedZones({
    contract, evidence, surface, booking, meterAnalysis,
    profileNames: candidates.map((c) => c.profile),
  });
  return result;
}

/** 找出该台面上在“当前台垫版本 + 本展项候选 profile”下仍合格的独立区位（单区即可满足最小阶段面积的优先）。 */
function findRetainedZones({ contract, evidence, surface, booking, meterAnalysis, profileNames = null }) {
  const exhibitSpec = contract.exhibits[booking.exhibit];
  const phaseAreas = contract.phaseAreasMm2[booking.exhibit];
  const minPhaseArea = Math.min(...Object.values(phaseAreas));
  const out = [];
  for (const z of contract.surfaces[surface].zones) {
    const currentRev = evidence.currentPadRevision(surface, z);
    let samples = evidence.samplesFor(surface, { zone: z }).filter((s) => s.padRevision === currentRev);
    if (profileNames) samples = samples.filter((s) => profileNames.includes(s.profile));
    for (const s of samples) {
      const pressureOk = s.pressureKPa >= exhibitSpec.pressureKPa[0] && s.pressureKPa <= exhibitSpec.pressureKPa[1];
      const loadOk = s.loadN >= exhibitSpec.loadN[0] && s.loadN <= exhibitSpec.loadN[1];
      const areaOk = s.contactMm2 >= minPhaseArea;
      const meterCh = meterAnalysis?.channels?.find((c) => c.channel === z);
      const meterBad = meterCh?.lossSegments?.some((seg) => !seg.recovered);
      if (pressureOk && loadOk && areaOk && !meterBad) {
        out.push({
          zone: z, profile: s.profile, padRevision: s.padRevision, atMs: s.atMs,
          contactMm2: s.contactMm2, pressureKPa: s.pressureKPa, loadN: s.loadN,
          coversMinPhaseAreaMm2: minPhaseArea,
        });
        break;
      }
    }
  }
  return out;
}

/** 对一个明确的阶段触区方案做最终校验（办理时使用，返回可序列化结论）。 */
export function validateAssignment({ booking, surface, profile, zoneSetsByPhase, site, evidence, diagnosis = null }) {
  const phaseResults = [];
  let allOk = true;
  for (const phase of site.contract.exhibits[booking.exhibit].steps) {
    const zoneSet = zoneSetsByPhase[phase];
    if (!zoneSet) { allOk = false; phaseResults.push({ phase, ok: false, reasons: ['未指定触区方案'] }); continue; }
    const ev = evaluateZoneSet({
      contract: site.contract, evidence, surface, profile, zoneSet,
      meterAnalysis: diagnosis?.meter ?? null,
    });
    const areaRequired = site.contract.phaseAreasMm2[booking.exhibit][phase];
    const ex = site.contract.exhibits[booking.exhibit];
    const areaOk = ev.areaMm2 >= areaRequired;
    const pressureOk = ev.forceChecks.every((f) => f.effectivePressureKPa >= ex.pressureKPa[0] && f.effectivePressureKPa <= ex.pressureKPa[1]);
    const loadOk = ev.forceChecks.every((f) => f.loadN >= ex.loadN[0] && f.loadN <= ex.loadN[1]);
    const ok = ev.eligible && areaOk && pressureOk && loadOk;
    allOk = allOk && ok;
    phaseResults.push({
      phase, zoneSet, ok, areaMm2: ev.areaMm2, areaRequiredMm2: areaRequired,
      forceChecks: ev.forceChecks, warnings: ev.warnings,
      reasons: [...ev.reasons, ...(areaOk ? [] : ['面积不足']), ...(pressureOk ? [] : ['叠加力度越界']), ...(loadOk ? [] : ['负载越界'])],
    });
  }
  return { ok: allOk, surface, profile, phaseResults };
}

export function qualifyAllBookings({ bookings, site, evidence, diagnosis = null, runtime = {} }) {
  const profileIndex = buildProfileIndex(site, evidence);
  return bookings.map((booking) => {
    const surfaces = Object.keys(site.contract.surfaces).map((surface) =>
      qualifySurface({ booking, surface, site, evidence, diagnosis, profileIndex, runtime: runtime[surface] ? { [surface]: runtime[surface] } : {} }));
    return { bookingId: booking.id, exhibit: booking.exhibit, surfaces };
  });
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

// 供测试/报告使用：修正越界原因字符串里的占位
