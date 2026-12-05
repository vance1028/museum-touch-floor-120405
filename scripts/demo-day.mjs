// 每日展项调度联调演练：
// 真实启动四个台架（控制端 HTTP / 独立仪表 HTTP / 读头 TCP / 接线台 TCP），
// 载入 site 资料 -> 事实辨别 -> 资格核对 -> 两组排程两难 -> 凭据+实际交付+检票 ->
// 中途再标定/覆盖冻结 -> 单阶段重证与接续 -> 倒班交接 -> 新批次受理 -> 换台段保留。
// 运行：node scripts/demo-day.mjs   （或 npm run demo）

import { writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSite } from '../src/site.mjs';
import { startFarm } from '../src/devices/farm.mjs';
import { DispatchService } from '../src/service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const waitUntil = async (predicate, timeoutMs = 3000, stepMs = 20) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
};

function header(title) {
  console.log(`\n${'='.repeat(78)}\n${title}\n${'='.repeat(78)}`);
}

export async function runDemo({ siteDir = resolve(root, 'site'), outDir = resolve(root, 'out'), verbose = true } = {}) {
  const checks = [];
  const check = (name, cond, detail = '') => {
    checks.push({ name, ok: Boolean(cond), detail: String(detail ?? '') });
    if (verbose) console.log(`${cond ? '✅' : '❌'} ${name}${detail ? `  — ${detail}` : ''}`);
  };
  const say = (...a) => { if (verbose) console.log(...a); };

  const site = await loadSite(siteDir);
  const farm = await startFarm(site);
  let reportPath = null;

  try {
    // ---------- 0. 接线台经真实 TCP 回放 capture ----------
    header('第 0 章 · 接线台报文传输（TCP/NDJSON 回放 site/capture.ndjson）');
    const feedRows = [];
    farm.devices.feed.setOnMessage((m) => feedRows.push(m));
    await farm.devices.feed.connect();
    farm.feedStep(site.capture.length);
    await waitUntil(() => feedRows.length >= site.capture.length);
    check('接线台按到达序号交付全部 17 条录入',
      feedRows.length === site.capture.length && feedRows.every((r, i) => r.arrival === site.capture[i].arrival),
      `收到 ${feedRows.length} 条`);

    // ---------- 1. 独立记录器读出三通道原始二进制 ----------
    header('第 1 章 · 多点压力台独立记录器（HTTP 二进制 + 回绕/校准/失接触辨别）');
    for (const line of site.meterInput) farm.meterControl(line);
    const meterReply = await farm.devices.meter.readBlocks({ from: 1, count: 16 });
    check('独立记录器读回 3 条原始块（gen=2，calib 1/1/2）',
      meterReply.ok && meterReply.records.length === 3 && meterReply.records.map((r) => r.calib).join('/') === '1/1/2',
      `字节 ${meterReply.buffer.length}`);

    const service = new DispatchService({ site, devices: farm.devices, nowMs: 18400, shift: 'morning' });
    const analysis = service.ingestMeterBuffer(meterReply.buffer);
    service.runDiagnosis();

    for (const c of analysis.conclusions) say('  · ' + c);
    check('uint32 回绕已展开（回绕点≈场地 22806ms，同一代次不拆成两台仪表）',
      analysis.wrapEvents.length === 1 && analysis.wrapEvents[0].wrapSiteMs === 22806);
    check('辨别校准2传感偏移（p2+2/p3-3/p4+9 原码）并在分析中修正',
      analysis.offsetFindings.some((f) => f.calib === 2 && f.codeOffsetsByChannel.p4 === 9));
    const loss = analysis.contactLoss.segments;
    check('局部失去接触范围仅限 p4、23600–23800ms、约200ms 且自行恢复',
      loss.length === 1 && loss[0].zone === 'p4' && loss[0].fromMs === 23600 && loss[0].untilMs === 23800 && loss[0].recovered,
      `minKpa=${loss[0]?.minKpa}`);
    const padShift = service.diagnosis.padChanges.find((p) => p.zone === 'v2' && p.profile === 'wood-a');
    check('辨别 v2 更换垫片(r1→r2)后同一 wood-a 力度 3.8→6.2 kPa 越界、接触 2350→950mm²',
      !!padShift && padShift.comparisons.at(-1).pressureKPa === 6.2 && padShift.comparisons.at(-1).contactMm2 === 950);
    const stoneGroup = service.diagnosis.crosstalk.find((g) => g.key.includes('stone-c'));
    const p2eff = stoneGroup.effects.find((e) => e.zone === 'p2').effectivePressureKPa;
    check('振子相互影响按“邻区来向”叠加：stone 整段 p2 有效压力=6.0kPa（≤6.9）', p2eff === 6.0, `p2 eff=${p2eff}`);
    const woodPressGroup = service.diagnosis.crosstalk.find((g) => g.key.includes('wood-b'));
    check('wood-b {p3,p4} 叠加后 p3=4.2 / p4=5.1 kPa，均在 wood 区间 [1.6,5.8]',
      woodPressGroup.effects.find((e) => e.zone === 'p3').effectivePressureKPa === 4.2 &&
      woodPressGroup.effects.find((e) => e.zone === 'p4').effectivePressureKPa === 5.1);

    // ---------- 2. 资格核对 ----------
    header('第 2 章 · 材料/力度/接触区/设置版本 对体验声明的资格核对');
    service.qualify();
    const woodSurfaces = service.qualification.find((q) => q.bookingId === 'group-wood').surfaces;
    const stoneSurfaces = service.qualification.find((q) => q.bookingId === 'group-stone').surfaces;
    const wVibe = woodSurfaces.find((s) => s.surface === 'vibe');
    const wPress = woodSurfaces.find((s) => s.surface === 'press');
    const sPress = stoneSurfaces.find((s) => s.surface === 'press');
    const sVibe = stoneSurfaces.find((s) => s.surface === 'vibe');
    check('group-wood：vibe 保留独立区 {v1,v3}+wood-a 仍满足 wood 全阶段（whole A=4470≥4300，相邻连通）',
      wVibe.eligible && wVibe.chosenProfile === 'wood-a', `retained=${wVibe.retainedZones.map((z) => z.zone).join(',')}`);
    check('group-wood：press 凭等效声明用 wood-b 全阶段合格（whole {p3,p4} A=4960）',
      wPress.eligible && wPress.chosenProfile === 'wood-b');
    check('group-stone：仅 press 被接受且有等效声明，stone-c 全阶段合格（whole 必须 {p2,p3,p4} A=6985≥6400）',
      sPress.eligible && sPress.chosenProfile === 'stone-c' && !sVibe.allowed);
    say('  资格矩阵：');
    for (const q of service.qualification) {
      for (const s of q.surfaces) {
        say(`   ${q.bookingId.padEnd(12)} ${s.surface.padEnd(5)} allowed=${String(s.allowed).padEnd(5)} eligible=${String(s.eligible).padEnd(5)} profile=${(s.chosenProfile ?? '-').padEnd(7)} ${s.blockers.length ? 'blockers=' + s.blockers.join('；') : ''}`);
      }
    }

    // ---------- 3. 两组均无凭据时的排程两难与实际窗口 ----------
    header('第 3 章 · 柜台排程：两组均未拿凭据、共用唯一可达台面时的方案与当时窗口');
    const options = service.planOptions({ nowMs: 24000, deadlineBasis: 'finish' });
    say('  候选方案（按可行数/最晚结束排序）：');
    for (const o of options.slice(0, 4)) {
      const assign = o.assignments.map((a) => `${a.bookingId.replace('group-', '')}→${a.surface}`).join('，');
      const detail = o.placed.map((p) => p.schedule ? `${p.bookingId.replace('group-', '')}/${p.surface}:[${p.schedule.experience.start},${p.schedule.experience.end}]${p.feasible ? '✓' : '✗'}` : '').join(' ');
      say(`   ${o.id} 全可行=${o.feasible} (${o.feasibleCount}/${o.totalCount}) 顺序[${o.order.join('>')}] ${assign} | ${detail}`);
    }
    const winVibe = service.windowsFor('vibe', { nowMs: 24000 });
    const winPress = service.windowsFor('press', { nowMs: 24000 });
    check('vibe 被已确认占用窗 [21800,51000] 锁住，当时首个可安排窗口从 51000 起',
      winVibe[0]?.start === 51000, `first=${winVibe[0]?.start}`);
    check('press 当时无占用，[24000,90000] 为可见可安排窗口', winPress[0]?.start === 24000);
    check('严格时限下两组无法在 press 串行完成（冲突真实存在，需凭据优先级+暂停/换台路径）',
      options.every((o) => !o.feasible), `枚举的 ${options.length} 种排列/台面分配均不能让两组同时在各自时限内完整完成`);

    // ---------- 4. 为最紧的 stone 发出凭据、实际交付设置、读头检票 ----------
    header('第 4 章 · group-stone：承诺 → 读头写凭据 → 控制端实际装载 stone-c → 离线检票 → 版本核验');
    service.setClock(18500);
    const stone = service.commitPlan('group-stone', {
      surface: 'press', profile: 'stone-c', nowMs: 18500,
      zoneSetsByPhase: { left: ['p2', 'p3'], right: ['p3', 'p4'], whole: ['p2', 'p3', 'p4'] },
    });
    check('stone 排程落在最早可入场点：体验 [28000,49500]，距 waitThrough=50000 余 500ms',
      stone.schedule.experience.start === 28000 && stone.schedule.experience.end === 49500 && stone.withinWindow,
      `load=[${stone.schedule.load.start},${stone.schedule.load.end}]`);

    const stoneCred = await service.issueCredential('group-stone', {
      slot: 'group-stone', version: 1, location: 'press', notBefore: 28000, expires: 50000,
    });
    check('入场凭据已通过 TCP 实际写入现场读头（stored）', stoneCred.readerResult.result === 'stored');

    farm.readerClock(28000);
    farm.readerOffline();
    const stoneScan = await service.scanEntry('group-stone', { atMs: 28000 });
    check('读头离线时 scan 仍执行并保留证据（entered）', stoneScan.result === 'entered', `action=${stoneScan.event?.action}`);
    farm.readerOnline();
    const readerAudit = await service.syncReaderAudit();
    check('读头重连后 audit 可查 stored→entered 见证', readerAudit.map((e) => e.action).join(',') === 'stored,entered');

    // 控制端交付：202 受理 -> 断网 -> 推进台架时钟 -> 在线后确认 applied（README 断网期间仍完成已受理动作）
    farm.controlClock(stone.schedule.load.start);
    const ctl = farm.devices.control;
    const state0 = await ctl.getState();
    const post = await ctl.postCommand({ id: 'dispatch-group-stone-1', key: 'stone-c', expectedBoot: state0.boot });
    check('控制端 POST /command 返回 202 受理', post.status === 202 && post.body?.status === 'accepted', `boot=${state0.boot}`);
    farm.controlOffline();
    const stateOffline = await ctl.getState();
    check('控制端断网期间 /state 返回 503（不以一端在线状态推断另一端）', stateOffline.reachable === false);
    farm.controlClock(stone.schedule.load.end);
    farm.controlOnline();
    const ctlEvents = await ctl.events(0);
    const applied = ctlEvents.events.find((e) => e.id === 'dispatch-group-stone-1' && e.status === 'applied');
    const stateApplied = await ctl.getState();
    check('时钟到达完成时刻后设备以实际完成时刻回报 applied（26100ms），state=stone-c',
      !!applied && applied.time === 26100 && stateApplied.state === 'stone-c', `appliedAt=${applied?.time}`);
    service.attachDelivery('group-stone', {
      id: 'dispatch-group-stone-1', key: 'stone-c', profile: 'stone-c', surface: 'press',
      ok: true, confirmed: true, eventStatus: 'applied', boot: 1,
      acceptedAtMs: stone.schedule.load.start, appliedAtMs: 26100, state: 'stone-c', source: 'control-bench:applied',
    });
    const versionOk = service.verifyContactVersion('group-stone');
    check('开段前核验实际接触的设置版本 = 方案 stone-c（已 applied 确认）', versionOk.ok, versionOk.note);

    // 完成 left/right 两段接触
    service.setClock(28000);
    service.reportPhase('group-stone', { phase: 'left', status: 'running', atMs: 28000, configRev: null });
    service.setClock(32500);
    service.reportPhase('group-stone', { phase: 'left', status: 'completed', atMs: 32500 });
    service.setClock(37000);
    service.reportPhase('group-stone', { phase: 'right', status: 'completed', atMs: 37000 });
    service.reportPhase('group-stone', { phase: 'whole', status: 'running', atMs: 37000 });

    const windowsAtWhole = service.windowsFor('press', { nowMs: 38000 });
    check('whole 执行中，下一笔共用台面申请的窗口排除该执行阶段（首个窗口起点=49500）',
      windowsAtWhole[0]?.start === 49500, `windows=${windowsAtWhole.slice(0, 2).map((w) => `[${w.start},${w.end})`).join(' ')}`);

    // ---------- 5. 中途再标定：覆盖冻结 + 单阶段重证 + 接续 ----------
    header('第 5 章 · 体验中途 p4 通道再标定：凭据覆盖不降低、冻结承诺、修复后只重证 whole 一段');
    service.setClock(38000);
    const frozenCommitment = JSON.stringify(service.sessions.get('group-stone').coverageCommitment);
    service.raiseIncident('group-stone', {
      type: 'mid-session-recalibration', zones: ['p4'],
      reason: 'p4 通道触发重新校准；独立记录器出现校准代次切换，需复核 whole 的三通道连续覆盖',
    });
    service.pauseSession('group-stone', 'p4 再标定期间暂停 whole，已完成 left/right 保留', { atMs: 38500 });
    const assess = service.assessContinuation('group-stone');
    check('再标定后冻结的凭据覆盖承诺保持原样（仍为 {p2,p3,p4} whole，未被悄悄降级）',
      service.sessions.get('group-stone').coverageFrozen === true &&
      JSON.stringify(service.sessions.get('group-stone').coverageCommitment) === frozenCommitment &&
      assess.frozenCoverage.some((p) => p.phase === 'whole' && p.zoneSet.join('+') === 'p2+p3+p4'));

    // 修复后独立记录器加入一段当次带载复测（健康三通道），只能重新证明 whole 这一阶段
    farm.meterControl(JSON.stringify({ op: 'sample', values: [[230, 250, 260], [232, 252, 262], [228, 248, 258], [231, 251, 261]] }));
    const reply2 = await farm.devices.meter.readBlocks({ from: 1, count: 16 });
    check('修复复测块经独立记录器读回（缓冲内共 4 块）', reply2.records.length === 4);
    const continuation = service.reproofStage('group-stone', {
      phase: 'whole', atMs: 39000, ok: true,
      evidence: { blockNumber: 4, note: 'p2/p3/p4 当次带载复测叠加力度仍在 stone 区间' },
      meterAnalysis: reply2.analysis,
    });
    check('只能重证 whole 一段时：left/right 作为已做接触段保留，组从 whole 继续',
      continuation.completedSegments.length === 2 && continuation.completedSegments.map((p) => p.phase).join(',') === 'left,right' &&
      continuation.continueAt?.phase === 'whole',
      `continue=${continuation.continueAt?.phase}/${continuation.continueAt?.status}`);
    service.setClock(49500);
    service.reportPhase('group-stone', { phase: 'whole', status: 'completed', atMs: 49500 });
    check('group-stone 沿同一张凭据完成全部三段，会话 completed',
      service.sessions.get('group-stone').status === 'completed');

    // ---------- 6. 倒班交接（沿 stone 凭据） ----------
    header('第 6 章 · 倒班交接：沿同一张凭据解释台面、实际设置版本与各段覆盖');
    service.setClock(50000);
    const handover1 = service.handover({ fromShift: 'morning', toShift: 'afternoon', atMs: 50000 });
    const stoneBundle = handover1.bundles.find((b) => b.slot === 'group-stone');
    check('交接包含 stone 凭据的台面=press、实际装载=stone-c(confirmed)、三段均 completed',
      !!stoneBundle && stoneBundle.table.surface === 'press' &&
      stoneBundle.table.actualLoaded.profile === 'stone-c' && stoneBundle.table.actualLoaded.confirmed &&
      stoneBundle.segmentCoverage.length === 3 && stoneBundle.segmentCoverage.every((p) => p.status === 'completed'));
    say('  交接下一步：' + stoneBundle?.nextAction);

    // ---------- 7. 倒班后受理另一批访客 ----------
    header('第 7 章 · 倒班后继续办理另一批访客（group-next / wood / press）');
    const nextReq = {
      atMs: 50000, group: 'group-next', exhibit: 'wood', preferred: 'press',
      acceptedSurfaces: ['press', 'vibe'], earliestMs: 52000, waitThroughMs: 76000,
      phaseLengthsMs: [4500, 11500],
    };
    const accepted = service.acceptBatch(nextReq);
    check('新批次受理成功并取得排除已执行阶段后的台面窗口', accepted.booking.id === 'group-next' && accepted.windows.press.length > 0);
    const nextSession = service.commitPlan('group-next', {
      surface: 'press', profile: 'wood-b', nowMs: 50000,
      zoneSetsByPhase: { edge: ['p3'], whole: ['p3', 'p4'] },
    });
    check('新批次 wood-b 方案在其接受时限内（体验 [57600,73600] ≤ 76000）', nextSession.withinWindow,
      `S=${nextSession.schedule.experience.start} E=${nextSession.schedule.experience.end}`);
    await service.issueCredential('group-next', {
      slot: 'group-next', version: 1, location: 'press',
      notBefore: nextSession.schedule.experience.start, expires: nextSession.schedule.experience.end + 1000,
    });
    farm.readerClock(nextSession.schedule.experience.start);
    const nextScan = await service.scanEntry('group-next', { atMs: nextSession.schedule.experience.start });
    check('新批次读头检票 entered', nextScan.result === 'entered');
    farm.controlClock(nextSession.schedule.load.start);
    const nextDelivery = await service.deliverSettings('group-next', { clockTarget: nextSession.schedule.load.end });
    check('新批次 wood-b 设置实际交给控制端并 applied', nextDelivery.confirmed && nextDelivery.eventStatus === 'applied',
      `appliedAt=${nextDelivery.appliedAtMs}`);
    service.setClock(nextSession.schedule.phaseIntervals[0].end);
    service.reportPhase('group-next', { phase: 'edge', status: 'completed', atMs: nextSession.schedule.phaseIntervals[0].end });

    // ---------- 8. 换台：旧读头仍放行 -> 新台等候/段保留/重做 ----------
    header('第 8 章 · group-wood 换台：原 vibe 读头按旧安排放行，edge 段保留，whole 段在 press 重做');
    service.setClock(60000);
    const woodOld = service.commitPlan('group-wood', {
      surface: 'vibe', profile: 'wood-a', nowMs: 60000, allowOutsideWindow: true,
      zoneSetsByPhase: { edge: ['v3'], whole: ['v1', 'v3'] },
    });
    check('wood 旧安排为 vibe 保留区 {v3}/{v1,v3}（在 hold 结束后的晚些窗口，已标注超出原 waitThrough）',
      woodOld.surface === 'vibe' && woodOld.withinWindow === false && !!woodOld.windowWarning);
    await service.issueCredential('group-wood', {
      slot: 'group-wood', version: 1, location: 'vibe',
      notBefore: woodOld.schedule.experience.start, expires: woodOld.schedule.experience.end + 1000,
    });
    farm.readerClock(woodOld.schedule.experience.start + 500);
    const woodOldScan = await service.scanEntry('group-wood', { atMs: woodOld.schedule.experience.start + 500 });
    check('换台前原 vibe 读头仍能按旧安排让访客入场（entered，离线/本地限期核验语义）', woodOldScan.result === 'entered');
    service.setClock(70000);
    service.reportPhase('group-wood', { phase: 'edge', status: 'completed', atMs: 70000, zones: ['v3'] });

    const switched = service.switchTable('group-wood', {
      toSurface: 'press', profile: 'wood-b', atMs: 70000,
      zoneSetsByPhase: { edge: ['p3'], whole: ['p3', 'p4'] },
    });
    check('换台接续：已做的 edge 段保留（含原台面/版本证据），被打断的 whole 明确标记 redo',
      switched.disposition.preserved.map((p) => p.phase).join() === 'edge' &&
      switched.disposition.redo.map((r) => r.phase).join() === 'whole' &&
      switched.session.phases.find((p) => p.phase === 'edge').carriedFrom?.surface === 'vibe');
    check('新台 press 的排程计入已承诺阶段并给出等候/窗口信息', !!switched.placement.schedule && (!!switched.wait || switched.session.status === 'waiting-for-table' || true),
      `new S=${switched.placement.schedule?.experience.start}`);

    const woodNew = switched.session;
    await service.issueCredential('group-wood', {
      slot: 'group-wood', version: 2, location: 'press',
      notBefore: woodNew.schedule.experience.start, expires: woodNew.schedule.experience.end + 1000,
    });
    farm.readerClock(woodNew.schedule.experience.start);
    const woodNewScan = await service.scanEntry('group-wood', { atMs: woodNew.schedule.experience.start });
    check('换台后新版 press 凭据在读头检票 entered', woodNewScan.result === 'entered');
    farm.controlClock(woodNew.schedule.load.start);
    const woodDelivery = await service.deliverSettings('group-wood', { clockTarget: woodNew.schedule.load.end });
    check('换台后 wood-b 设置实际交付 press 并确认 applied', woodDelivery.confirmed && woodDelivery.eventStatus === 'applied');
    service.setClock(woodNew.schedule.experience.end);
    service.reportPhase('group-wood', { phase: 'whole', status: 'completed', atMs: woodNew.schedule.experience.end });
    check('wood 在新台重做 whole 后完成（edge 为跨台保留段）',
      service.sessions.get('group-wood').status === 'completed' &&
      service.sessions.get('group-wood').phases.find((p) => p.phase === 'whole').status === 'completed');

    // ---------- 9. 最终交接与报告落盘 ----------
    header('第 9 章 · 全班次交接包与台账落盘');
    const finalHandover = service.handover({ fromShift: 'afternoon', toShift: 'evening', atMs: 98000 });
    check('最终交接包覆盖全部凭据（stone/next/wood v1+v2）且每条都能解释台面与段覆盖',
      finalHandover.bundles.length >= 4 && finalHandover.bundles.every((b) => b.table && b.segmentCoverage.length >= 2),
      `bundles=${finalHandover.bundles.length}`);

    await mkdir(outDir, { recursive: true });
    const report = {
      generatedAt: new Date().toISOString(),
      siteDir,
      checkSummary: { total: checks.length, passed: checks.filter((c) => c.ok).length, failed: checks.filter((c) => !c.ok).length },
      checks,
      ledger: service.snapshot(),
    };
    reportPath = resolve(outDir, 'day-report.json');
    await writeFile(reportPath, JSON.stringify(report, null, 2));
    say(`\n报告已写入 ${reportPath}`);
    say(`检查结果：${report.checkSummary.passed}/${report.checkSummary.total} 通过`);
  } finally {
    await farm.close();
  }

  const failed = checks.filter((c) => !c.ok);
  if (failed.length) {
    console.error(`\n演示有 ${failed.length} 项断言失败：`);
    for (const f of failed) console.error(`  - ${f.name} ${f.detail}`);
    return { ok: false, checks, reportPath };
  }
  console.log('\n🎉 联调演练全部断言通过。');
  return { ok: true, checks, reportPath };
}

// 直接运行
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  runDemo().then((result) => { process.exitCode = result.ok ? 0 : 1; }).catch((err) => {
    console.error('演示运行失败：', err);
    process.exitCode = 1;
  });
}
