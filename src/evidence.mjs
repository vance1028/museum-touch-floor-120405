// 接线台录入记录的证据索引：把不同来源、不同时刻的报文按业务含义归类，
// 并跟踪“台垫版本 -> 实际重装区位”，避免把换垫片前后的同 profile 测量混为一谈。

export function buildEvidence(captureRows) {
  const pads = [];
  const samples = [];
  const configs = [];
  const touches = [];
  const holds = [];
  const others = [];

  for (const row of captureRows) {
    const base = { arrival: row.arrival, device: row.device, atMs: row.data?.atMs ?? null };
    switch (row.kind) {
      case 'pad':
        pads.push({ ...base, ...row.data });
        break;
      case 'loadSample':
        samples.push(normalizeSample({ ...base, ...row.data }));
        break;
      case 'config':
        configs.push({ ...base, ...row.data });
        break;
      case 'touch':
        touches.push({ ...base, ...row.data });
        break;
      case 'workHold':
        holds.push({ ...base, ...row.data });
        break;
      default:
        others.push(row);
    }
  }

  // 每个 (surface, zone) 的当前台垫版本：取 atMs 最大的 pad 重装记录中覆盖该 zone 的 revision。
  const padRevisionAt = new Map(); // key surface:zone -> [{revision, atMs, zones}]
  for (const pad of [...pads].sort((a, b) => a.atMs - b.atMs)) {
    for (const zone of pad.zones ?? []) {
      const key = `${pad.surface}:${zone}`;
      if (!padRevisionAt.has(key)) padRevisionAt.set(key, []);
      padRevisionAt.get(key).push({ revision: pad.revision, atMs: pad.atMs });
    }
  }

  function currentPadRevision(surface, zone, atMs = Infinity) {
    const history = padRevisionAt.get(`${surface}:${zone}`) ?? [];
    let rev = null;
    for (const h of history) if (h.atMs <= atMs) rev = h.revision;
    return rev;
  }

  function padHistory(surface, zone) {
    return padRevisionAt.get(`${surface}:${zone}`) ?? [];
  }

  function samplesFor(surface, { profile = null, padRevision = null, zone = null } = {}) {
    return samples.filter((s) => {
      if (s.surface !== surface) return false;
      if (profile && s.profile !== profile) return false;
      if (padRevision != null && s.padRevision !== padRevision) return false;
      if (zone && s.zone !== zone) return false;
      return true;
    });
  }

  function latestConfig(surface) {
    const list = configs.filter((c) => c.surface === surface).sort((a, b) => b.appliedMs - a.appliedMs || b.arrival - a.arrival);
    return list[0] ?? null;
  }

  function holdsFor(surface) {
    return holds.filter((h) => h.surface === surface).sort((a, b) => a.fromMs - b.fromMs);
  }

  return {
    rows: captureRows, pads, samples, configs, touches, holds, others,
    currentPadRevision, padHistory, samplesFor, latestConfig, holdsFor,
  };
}

function normalizeSample(s) {
  return {
    arrival: s.arrival,
    device: s.device,
    atMs: s.atMs,
    surface: s.surface,
    zone: s.zone,
    padRevision: s.padRevision,
    profile: s.profile,
    contactMm2: s.contactMm2,
    loadN: s.loadN,
    pressureKPa: s.pressureKPa,
    neighborKPa: { ...(s.neighborKPa ?? {}) },
  };
}

/**
 * 合并独立记录器结论，生成一份“事实辨别”报告：
 * 传感偏移 / 振子相互影响 / 局部失接触范围，以及时间线对账。
 */
export function buildDiagnosis(evidence, meterAnalysis) {
  const crosstalk = analyzeCrosstalk(evidence);
  const padChanges = analyzePadChanges(evidence);
  const timeline = reconcileTimeline(evidence, meterAnalysis);
  return {
    meter: meterAnalysis ?? null,
    crosstalk,
    padChanges,
    timeline,
    findings: collectFindings({ evidence, meterAnalysis, crosstalk, padChanges }),
  };
}

/** 振子相互影响：按“邻区来向”叠加，而不是把本区 outgoing 自身再加一遍。 */
export function analyzeCrosstalk(evidence) {
  const groups = new Map();
  for (const s of evidence.samples) {
    const key = `${s.surface}|${s.profile}|pad${s.padRevision}|at${s.atMs}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const out = [];
  for (const [key, set] of groups) {
    const [surface, profile, padTag, atTag] = key.split('|');
    const padRevision = Number(padTag.replace('pad', ''));
    const atMs = Number(atTag.replace('at', ''));
    const byZone = new Map(set.map((s) => [s.zone, s]));
    const effects = [];
    for (const z of byZone.keys()) {
      const own = byZone.get(z);
      let incoming = 0;
      const contributions = [];
      for (const [otherZone, other] of byZone) {
        if (otherZone === z) continue;
        const listed = other.neighborKPa?.[z];
        if (listed != null) {
          incoming += listed;
          contributions.push({ from: otherZone, to: z, kPa: listed, source: 'reported' });
        } else if (adjacent(surface, otherZone, z)) {
          // README：未列出的邻区在该次载荷下取 0..0.15 kPa；保守按上界评估。
          incoming += 0.15;
          contributions.push({ from: otherZone, to: z, kPa: 0.15, source: 'unlisted-upper-bound' });
        }
      }
      effects.push({
        surface, profile, padRevision, atMs, zone: z,
        ownPressureKPa: own.pressureKPa,
        incomingNeighborKPa: round3(incoming),
        effectivePressureKPa: round3(own.pressureKPa + incoming),
        ownLoadN: own.loadN,
        contactMm2: own.contactMm2,
        contributions,
      });
    }
    out.push({ key, surface, profile, padRevision, atMs, zones: [...byZone.keys()], effects });
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

export function adjacent(surface, a, b, contract = null) {
  if (contract) {
    return contract.adjacent.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
  }
  // 无契约时按已知场地邻接表兜底（正式路径总是传入 contract）。
  const table = {
    vibe: [['v1', 'v2'], ['v1', 'v3']],
    press: [['p1', 'p2'], ['p2', 'p3'], ['p3', 'p4']],
  };
  return (table[surface] ?? []).some(([x, y]) => (x === a && y === b) || (x === b && y === a));
}

/** 垫片更换前后同一 profile 的力度/面积变化。 */
export function analyzePadChanges(evidence) {
  const out = [];
  const byProfileZone = new Map();
  for (const s of evidence.samples) {
    const key = `${s.surface}:${s.zone}:${s.profile}`;
    if (!byProfileZone.has(key)) byProfileZone.set(key, []);
    byProfileZone.get(key).push(s);
  }
  for (const [key, list] of byProfileZone) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.atMs - b.atMs);
    const revisions = [...new Set(list.map((s) => s.padRevision))];
    if (revisions.length < 2) continue;
    out.push({
      key,
      surface: list[0].surface,
      zone: list[0].zone,
      profile: list[0].profile,
      comparisons: list.map((s) => ({
        atMs: s.atMs, padRevision: s.padRevision,
        pressureKPa: s.pressureKPa, loadN: s.loadN, contactMm2: s.contactMm2,
      })),
      pressureDeltaKPa: round3(list.at(-1).pressureKPa - list[0].pressureKPa),
      contactDeltaMm2: list.at(-1).contactMm2 - list[0].contactMm2,
      note: '同一驱动 profile 在不同台垫版本下的实测力度/接触面积已变化，不能沿用旧标定结论',
    });
  }
  return out;
}

/** 把接线台报文、控制器配置、触摸回报、占用窗与仪表时间线合并为对账时间线。 */
export function reconcileTimeline(evidence, meterAnalysis) {
  const events = [];
  for (const p of evidence.pads) events.push({ t: p.atMs, source: 'wiring:pad', device: p.device, summary: `${p.surface} 台垫修订 r${p.revision} 重装 ${p.zones.join(',')}` });
  for (const s of evidence.samples) events.push({ t: s.atMs, source: 'wiring:loadSample', device: s.device, summary: `${s.surface}/${s.zone} ${s.profile} r${s.padRevision} P=${s.pressureKPa}kPa L=${s.loadN}N A=${s.contactMm2}mm²` });
  for (const c of evidence.configs) events.push({ t: c.appliedMs, source: 'controller:config', device: c.device, summary: `${c.surface} 实际启用 ${c.profile} rev${c.rev} padR${c.padRevision}` });
  for (const t of evidence.touches) events.push({ t: t.intervalMs?.[0] ?? t.atMs, source: 'contact:touch', device: t.device, summary: `${t.surface} ${t.phase} 触区 ${t.zones.join(',')} 凭据 ${t.localTicket} 配置rev${t.configRev} 区间 ${JSON.stringify(t.intervalMs)}` });
  for (const h of evidence.holds) events.push({ t: h.fromMs, source: 'host:workHold', device: h.device, summary: `${h.surface} 占用 ${h.fromMs}–${h.untilMs} 角色 ${h.roles.join('/')}`, endMs: h.untilMs });
  if (meterAnalysis) {
    for (const b of meterAnalysis.timeline) {
      events.push({ t: b.siteHeadMs, source: 'meter:block', device: 'press-pad', summary: `独立记录块#${b.number} gen${b.generation} calib${b.calib} 块首场地时刻≈${b.siteHeadMs}ms` });
    }
    for (const w of meterAnalysis.wrapEvents) events.push({ t: w.wrapSiteMs, source: 'meter:wrap', device: 'press-pad', summary: w.basis });
    for (const seg of meterAnalysis.contactLoss.segments) events.push({ t: seg.fromMs, source: 'meter:contact-loss', device: 'press-pad', summary: `${seg.zone} 失接触 ${seg.fromMs}–${seg.untilMs}ms${seg.recovered ? '（已恢复）' : '（未恢复）'}` });
  }
  events.sort((a, b) => a.t - b.t);
  return events;
}

function collectFindings({ evidence, meterAnalysis, crosstalk, padChanges }) {
  const findings = [];
  for (const pc of padChanges) {
    const first = pc.comparisons[0];
    const last = pc.comparisons.at(-1);
    findings.push({
      id: `pad-shift-${pc.zone}-${pc.profile}`,
      kind: 'pad-change-force-shift',
      severity: 'high',
      surface: pc.surface,
      zones: [pc.zone],
      detail: `${pc.surface} ${pc.zone} 更换垫片（r${first.padRevision}→r${last.padRevision}）后，同一 ${pc.profile} 驱动的压力 ${first.pressureKPa}→${last.pressureKPa} kPa、接触面积 ${first.contactMm2}→${last.contactMm2} mm²`,
      data: pc,
    });
  }
  if (meterAnalysis) {
    for (const f of meterAnalysis.conclusions) findings.push({ id: `meter-${findings.length}`, kind: 'meter-diagnosis', severity: 'info', detail: f });
    if (meterAnalysis.contactLoss.unrecovered.length) {
      findings.push({
        id: 'contact-loss-unrecovered', kind: 'local-contact-loss', severity: 'critical',
        surface: 'press', zones: meterAnalysis.contactLoss.scopeZones,
        detail: meterAnalysis.contactLoss.conclusion,
        data: meterAnalysis.contactLoss,
      });
    } else if (meterAnalysis.contactLoss.recovered.length) {
      findings.push({
        id: 'contact-loss-recovered', kind: 'local-contact-loss', severity: 'warning',
        surface: 'press', zones: meterAnalysis.contactLoss.scopeZones,
        detail: meterAnalysis.contactLoss.conclusion,
        data: meterAnalysis.contactLoss,
      });
    }
  }
  // 越界叠加由 qualification 模块按展项区间判定；这里先登记 crosstalk 计算结果供核对。
  findings.push({
    id: 'crosstalk-model', kind: 'oscillator-crosstalk', severity: 'info',
    detail: `已按邻区来向叠加计算 ${crosstalk.length} 组同次载荷；未列出的相邻耦合按 0.15 kPa 上界保守计入。`,
    data: crosstalk.map((g) => ({ key: g.key, effects: g.effects })),
  });
  return findings;
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}
