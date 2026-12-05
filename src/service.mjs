// 展项调度服务：每天受理研学组别，核对资格、排定台面与窗口、把设置实际交付控制端、
// 经现场读头检票、记录各接触段；处理中途再标定/换台/半程接续/单阶段重证/倒班交接。
// 所有状态写入仅追加 ledger；凭据发出后冻结的覆盖承诺不会被后续再标定悄悄修改。

import { buildEvidence, buildDiagnosis } from './evidence.mjs';
import { decodeBlocks, analyzeMeter } from './meter.mjs';
import {
  buildProfileIndex, qualifyAllBookings, validateAssignment,
} from './qualify.mjs';
import {
  buildCalendar, placeSession, enumerateOptions, actualWindows,
} from './schedule.mjs';
import { splitDeskRequests, normalizeBooking } from './site.mjs';
import { deepClone } from './util.mjs';

export class DispatchService {
  constructor({ site, devices = {}, nowMs = 0, shift = 'day-shift' } = {}) {
    if (!site?.contract) throw new Error('DispatchService 需要 site 资料');
    this.site = site;
    this.contract = site.contract;
    this.devices = devices;
    this.clockMs = nowMs;
    this.shift = shift;

    this.evidence = buildEvidence(site.capture ?? []);
    const inbox = splitDeskRequests(site.deskRequests ?? []);
    this.bookings = new Map(inbox.bookings.map((b) => [b.id, b]));
    this.maintenance = inbox.maintenance;

    this.profileIndex = buildProfileIndex(site, this.evidence);
    this.meterAnalysis = null;
    this.diagnosis = null;
    this.qualification = null;
    this.options = null;

    this.ledger = [];
    this.credentials = new Map(); // slot -> Map(version -> record)
    this.sessions = new Map(); // bookingId -> current Session
    this.sessionHistory = []; // 被换台取代的旧会话
    this.deliveries = new Map(); // bookingId -> latest delivery
    this.incidents = [];
    this.wireLog = [];
    this.handoverBundle = null;
    this.readerCursor = 0;
    this.nextIncidentSeq = 1;

    // 实际装载版本（初始来自接线台录入的控制器 config；现场交付后覆盖）。
    this.loadedVersions = {
      vibe: this.evidence.latestConfig('vibe')
        ? { ...this.evidence.latestConfig('vibe'), confirmed: true, source: 'capture:config' }
        : null,
      press: this.evidence.latestConfig('press')
        ? { ...this.evidence.latestConfig('press'), confirmed: true, source: 'capture:config' }
        : null,
    };
    this.event('service-started', { shift, nowMs });
  }

  // ---------- 基础台账 ----------
  event(type, payload = {}) {
    const entry = { seq: this.ledger.length + 1, t: this.clockMs, type, ...payload };
    this.ledger.push(entry);
    return entry;
  }

  setClock(ms) { this.clockMs = ms; }
  advanceClock(ms) { this.clockMs = Math.max(this.clockMs, ms); }

  ingestWire(row) {
    this.wireLog.push({ at: this.clockMs, row });
    this.event('wire-received', { arrival: row?.arrival, kind: row?.kind, device: row?.device });
    return this.wireLog.length;
  }

  /** 读入独立记录器的 /blocks 二进制并重建仪表分析与诊断。 */
  ingestMeterBuffer(buffer, options = {}) {
    const records = decodeBlocks(buffer);
    this.meterAnalysis = analyzeMeter(records, options);
    this.diagnosis = buildDiagnosis(this.evidence, this.meterAnalysis);
    this.event('meter-ingested', { blocks: records.length, lossSegments: this.meterAnalysis.contactLoss.segments.length });
    return this.meterAnalysis;
  }

  /** 直接注入一份已分析的仪表结论（联调时用新采样块重证）。 */
  setMeterAnalysis(analysis) {
    this.meterAnalysis = analysis;
    this.diagnosis = buildDiagnosis(this.evidence, analysis);
    this.event('meter-analysis-updated', { loss: analysis.contactLoss.segments.length });
    return analysis;
  }

  runDiagnosis() {
    this.diagnosis = buildDiagnosis(this.evidence, this.meterAnalysis);
    this.event('diagnosis-complete', {
      findings: this.diagnosis.findings.length,
      crosstalkGroups: this.diagnosis.crosstalk.length,
      padChanges: this.diagnosis.padChanges.length,
    });
    return this.diagnosis;
  }

  currentRuntime() {
    const runtime = {};
    for (const [surface, loaded] of Object.entries(this.loadedVersions)) {
      if (loaded) runtime[surface] = { ...loaded };
    }
    return runtime;
  }

  qualify({ runtime = this.currentRuntime() } = {}) {
    this.qualification = qualifyAllBookings({
      bookings: [...this.bookings.values()],
      site: this.site, evidence: this.evidence,
      diagnosis: this.diagnosis, runtime,
    });
    this.event('qualification-complete', {
      results: this.qualification.map((q) => ({
        booking: q.bookingId,
        surfaces: q.surfaces.map((s) => ({ surface: s.surface, eligible: s.eligible, profile: s.chosenProfile })),
      })),
    });
    return this.qualification;
  }

  qualificationFor(bookingId) {
    return this.qualification?.find((q) => q.bookingId === bookingId) ?? null;
  }

  // ---------- 排程与窗口 ----------
  committedCalendars() {
    const surfaceBusy = {};
    const crewBusy = [];
    for (const session of this.sessions.values()) {
      if (!session.schedule) continue;
      (surfaceBusy[session.surface] ??= []).push(session.schedule.reservation);
      crewBusy.push(session.schedule.crewSetup);
    }
    return buildCalendar({ contract: this.contract, evidence: this.evidence, surfaceBusy, crewBusy });
  }

  /** 两组（或多组）在“均未拿凭据”时点的排列/分配方案与实际剩余窗口。 */
  planOptions({ nowMs = this.clockMs, deadlineBasis = 'finish', bookingIds = null } = {}) {
    if (!this.qualification) this.qualify();
    const ids = bookingIds ?? [...this.bookings.keys()];
    const bookings = ids.map((id) => this.bookings.get(id)).filter(Boolean);
    const surfaceQualifications = this.qualification.filter((q) => ids.includes(q.bookingId));
    this.options = enumerateOptions({
      bookings, surfaceQualifications, contract: this.contract, evidence: this.evidence,
      nowMs, deadlineBasis,
    });
    this.event('planning-options', { nowMs, deadlineBasis, options: this.options.length,
      feasible: this.options.filter((o) => o.feasible).length });
    return this.options;
  }

  /** 柜台可见的、当时实际留下的可安排窗口（排除已确认占用与执行中阶段）。 */
  windowsFor(surface, { nowMs = this.clockMs, horizonMs = 90000 } = {}) {
    const activeStages = this.activeStages();
    return actualWindows({ contract: this.contract, evidence: this.evidence, surface, nowMs, horizonMs, activeStages });
  }

  activeStages() {
    const stages = [];
    for (const session of this.sessions.values()) {
      for (const phase of session.phases ?? []) {
        if (['running', 'paused', 'redo'].includes(phase.status)) {
          stages.push({
            bookingId: session.bookingId, surface: session.surface, phase: phase.phase,
            status: phase.status, startMs: phase.scheduledStartMs, currentStartMs: phase.startedAtMs ?? phase.scheduledStartMs,
            endMs: phase.scheduledEndMs,
          });
        }
      }
    }
    return stages;
  }

  // ---------- 承诺方案与凭据 ----------
  /**
   * 为一组承诺台面/设置/逐阶段触区方案；办理前用资格引擎做硬校验。
   * zoneSetsByPhase 形如 { edge:['p3'], whole:['p3','p4'] }。
   */
  commitPlan(bookingId, { surface, profile, zoneSetsByPhase, nowMs = this.clockMs, deadlineBasis = 'finish', allowOutsideWindow = false }) {
    const booking = this.bookings.get(bookingId);
    if (!booking) throw new Error(`未知组别 ${bookingId}`);
    if (!booking.acceptedSurfaces.includes(surface)) throw new Error(`${bookingId} 未接受台面 ${surface}`);
    const validation = validateAssignment({
      booking, surface, profile, zoneSetsByPhase,
      site: this.site, evidence: this.evidence, diagnosis: this.diagnosis,
    });
    if (!validation.ok) {
      this.event('commit-rejected', { bookingId, surface, profile, validation });
      const err = new Error(`方案未通过体验资格核对：${validation.phaseResults.flatMap((p) => p.reasons).join('；')}`);
      err.validation = validation;
      throw err;
    }

    const calendar = this.committedCalendars();
    const placement = placeSession({ booking, surface, contract: this.contract, calendar, nowMs, deadlineBasis });
    if (!placement.schedule) {
      this.event('commit-no-slot', { bookingId, surface, reasons: placement.reasons });
      const err = new Error(`没有可安排窗口：${placement.reasons.join('；')}`);
      err.reasons = placement.reasons;
      throw err;
    }
    const withinWindow = placement.feasible;
    if (!withinWindow && !allowOutsideWindow) {
      this.event('commit-outside-window', { bookingId, surface, reasons: placement.reasons, slackMs: placement.schedule.slackMs });
      const err = new Error(`方案落在组别接受时限之外：${placement.reasons.join('；')}`);
      err.reasons = placement.reasons;
      err.schedule = placement.schedule;
      throw err;
    }

    const steps = this.contract.exhibits[booking.exhibit].steps;
    const phases = steps.map((phase, i) => {
      const interval = placement.schedule.phaseIntervals[i] ?? {};
      return {
        phase,
        zoneSet: zoneSetsByPhase[phase],
        status: 'pending',
        scheduledStartMs: interval.start ?? null,
        scheduledEndMs: interval.end ?? null,
        startedAtMs: null,
        completedAtMs: null,
        configRev: null,
        evidence: [],
        reproof: null,
      };
    });

    const session = {
      id: `session-${bookingId}-${surface}-${this.sessionHistory.length + this.sessions.size + 1}`,
      bookingId, group: booking.group, exhibit: booking.exhibit,
      surface, profile, zoneSetsByPhase: deepClone(zoneSetsByPhase),
      schedule: placement.schedule,
      phases,
      // 凭据发出时冻结的覆盖承诺：后续再标定只能新增修订，不能改写它。
      coverageCommitment: deepClone(validation.phaseResults),
      coverageFrozen: false,
      credential: null,
      delivery: null,
      status: 'committed',
      createdAt: nowMs,
      switchFrom: null,
      withinWindow,
      windowWarning: withinWindow ? null : placement.reasons.join('；'),
    };
    this.sessions.set(bookingId, session);
    this.event('plan-committed', {
      bookingId, surface, profile,
      experienceStart: placement.schedule.experience.start,
      experienceEnd: placement.schedule.experience.end,
      slackMs: placement.schedule.slackMs,
      withinWindow, windowWarning: session.windowWarning,
      zones: zoneSetsByPhase,
    });
    return session;
  }

  async issueCredential(bookingId, { slot = bookingId, version = 1, location, notBefore, expires } = {}) {
    const session = this.sessions.get(bookingId);
    if (!session) throw new Error(`${bookingId} 尚无已承诺方案，不能发出入场凭据`);
    location = location ?? session.surface;
    if (!this.contract.reader?.locations?.includes(location) && !this.site.readerConfig.locations.includes(location)) {
      throw new Error(`读头名册不含地点 ${location}`);
    }
    let readerResult = { result: 'record-only' };
    let boot = 1;
    if (this.devices.reader) {
      const st = await this.devices.reader.state().catch(() => null);
      if (st?.boot != null) boot = st.boot;
      readerResult = await this.devices.reader.store({ slot, version, boot, notBefore, expires, location });
      if (readerResult.error) throw new Error(`读头写凭据失败：${readerResult.error}`);
    }
    const record = {
      slot, version, bookingId, location, notBefore, expires,
      status: readerResult.result === 'already-stored' ? 'stored' : 'stored',
      readerResult, issuedAt: this.clockMs, scan: null,
    };
    if (!this.credentials.has(slot)) this.credentials.set(slot, new Map());
    this.credentials.get(slot).set(version, record);
    session.credential = { slot, version, location, notBefore, expires };
    this.event('credential-issued', { slot, version, bookingId, location, notBefore, expires, reader: readerResult.result });
    return record;
  }

  async scanEntry(bookingId, { slot, version, location, atMs = this.clockMs } = {}) {
    const session = this.sessions.get(bookingId);
    if (!session) throw new Error(`${bookingId} 无会话`);
    const cred = session.credential;
    slot = slot ?? cred?.slot; version = version ?? cred?.version; location = location ?? cred?.location ?? session.surface;
    if (!slot) throw new Error('缺少凭据编号');
    let scanResult = { result: 'record-only' };
    if (this.devices.reader) {
      scanResult = await this.devices.reader.scan({ slot, version, location });
    }
    const record = this.credentials.get(slot)?.get(version);
    if (record) record.scan = { atMs, ...scanResult };
    if (scanResult.result === 'entered') {
      session.status = 'running';
      session.enteredAtMs = atMs;
      const first = session.phases.find((p) => p.status === 'pending');
      if (first) { first.status = 'running'; first.startedAtMs = atMs; }
    }
    this.event('credential-scanned', { slot, version, location, atMs, result: scanResult.result, error: scanResult.error });
    return scanResult;
  }

  async syncReaderAudit() {
    if (!this.devices.reader) return [];
    const reply = await this.devices.reader.audit(this.readerCursor);
    const events = reply.events ?? [];
    if (events.length) this.readerCursor = Math.max(...events.map((e) => e.seq));
    for (const e of events) this.event('reader-audit', { readerSeq: e.seq, action: e.action, slot: e.slot, version: e.version, clock: e.clock, reader: e.reader });
    return events;
  }

  // ---------- 设备设置交付 ----------
  resolveCommandKey(session) {
    if (session.surface !== this.site.actuator.device) return null;
    const cand = this.profileIndex.get(`${session.exhibit}:${session.surface}`)
      ?.find((c) => c.profile === session.profile && c.commandKey);
    return cand?.commandKey ?? Object.entries(this.site.actuator.commands).find(([, cmd]) => cmd.state === session.profile)?.[0] ?? null;
  }

  /** 通过控制端适配器实际下发并等待 applied 确认。 */
  async deliverSettings(bookingId, { commandId = null, clockTarget = null } = {}) {
    const session = this.sessions.get(bookingId);
    if (!session) throw new Error(`${bookingId} 无会话`);
    const key = this.resolveCommandKey(session);
    if (!key || !this.devices.control) {
      const recorded = { confirmed: false, mode: 'record-only', profile: session.profile, surface: session.surface };
      session.delivery = recorded;
      this.deliveries.set(bookingId, recorded);
      this.event('settings-delivery-recorded', { bookingId, profile: session.profile, note: '无实时控制端适配器' });
      return recorded;
    }
    const id = commandId ?? `dispatch-${bookingId}-${session.profile}-${this.deliveries.size + 1}`;
    const result = await this.devices.control.deliver({ id, key, clockTarget });
    const delivery = {
      id, key, profile: session.profile, surface: session.surface,
      ...result, deliveredAt: this.clockMs,
    };
    session.delivery = delivery;
    this.deliveries.set(bookingId, delivery);
    if (result.confirmed) {
      this.loadedVersions[session.surface] = {
        profile: session.profile, rev: null, state: result.state,
        boot: result.boot, appliedMs: result.appliedAtMs, confirmed: true,
        source: 'control-bench:applied', commandId: id,
      };
    }
    this.event('settings-delivered', {
      bookingId, id, key, confirmed: result.confirmed, eventStatus: result.eventStatus,
      appliedAtMs: result.appliedAtMs, state: result.state, error: result.error,
    });
    return delivery;
  }

  /** 演示/联调中用低层原语完成一次交付后，把设备确认结果登记进台账。 */
  attachDelivery(bookingId, delivery) {
    const session = this.sessions.get(bookingId);
    session.delivery = delivery;
    this.deliveries.set(bookingId, delivery);
    if (delivery.confirmed) {
      this.loadedVersions[session.surface] = {
        profile: session.profile, rev: delivery.rev ?? null, state: delivery.state,
        boot: delivery.boot, appliedMs: delivery.appliedAtMs, confirmed: true,
        source: delivery.source ?? 'control-bench:applied', commandId: delivery.id,
      };
    }
    this.event('settings-delivery-attached', { bookingId, ...delivery });
    return delivery;
  }

  /** 入场/开段前的版本核验：实际接触的设置版本必须与方案一致且已确认。 */
  verifyContactVersion(bookingId, { configRev = null } = {}) {
    const session = this.sessions.get(bookingId);
    const loaded = this.loadedVersions[session.surface];
    const profileMatch = loaded?.profile === session.profile;
    const revMatch = configRev == null || loaded?.rev == null || configRev === loaded.rev;
    const ok = profileMatch && revMatch && loaded?.confirmed;
    const result = {
      ok, surface: session.surface, plannedProfile: session.profile,
      actual: loaded ? { profile: loaded.profile, rev: loaded.rev, confirmed: loaded.confirmed, source: loaded.source, appliedMs: loaded.appliedMs } : null,
      configRevReported: configRev,
      note: ok ? '实际装载版本与接触方案一致' : '实际装载版本未确认或与方案不一致，不得开始接触段',
    };
    this.event('version-verified', { bookingId, ...result });
    return result;
  }

  // ---------- 接触段进度 ----------
  reportPhase(bookingId, { phase, status = 'completed', atMs = this.clockMs, zones = null, configRev = null, intervalMs = null, evidence = {} } = {}) {
    const session = this.sessions.get(bookingId);
    if (!session) throw new Error(`${bookingId} 无会话`);
    const ph = session.phases.find((p) => p.phase === phase);
    if (!ph) throw new Error(`${bookingId} 没有阶段 ${phase}`);
    const versionCheck = this.verifyContactVersion(bookingId, { configRev });
    ph.status = status;
    if (zones) ph.zoneSet = zones;
    ph.configRev = configRev ?? ph.configRev;
    ph.evidence.push({ atMs, intervalMs, versionCheck, ...evidence });
    if (status === 'running') ph.startedAtMs = atMs;
    if (status === 'completed') ph.completedAtMs = atMs;
    if (status === 'paused') ph.pausedAtMs = atMs;
    session.touches ??= [];
    session.touches.push({ atMs, phase, zones: zones ?? ph.zoneSet, configRev, intervalMs, status });
    this.event('phase-reported', { bookingId, phase, status, atMs, zones: zones ?? ph.zoneSet, versionOk: versionCheck.ok });
    if (session.phases.every((p) => p.status === 'completed')) {
      session.status = 'completed';
      session.completedAtMs = atMs;
      this.event('session-completed', { bookingId, atMs });
    }
    return ph;
  }

  // ---------- 中途再标定 / 事件 / 换台 / 重证 ----------
  raiseIncident(bookingId, { atMs = this.clockMs, type = 'recalibration', surface = null, zones = [], reason = '', meterSummary = null } = {}) {
    const session = this.sessions.get(bookingId);
    const targetSurface = surface ?? session?.surface;
    const affectedPhases = (session?.phases ?? []).filter((p) => p.zoneSet.some((z) => zones.includes(z))).map((p) => p.phase);
    const incident = {
      id: `inc-${this.nextIncidentSeq++}`,
      bookingId, atMs, type, surface: targetSurface, zones, reason,
      affectedPhases,
      coverageCommitmentPreserved: true, // 凭据覆盖承诺冻结，不被再标定改写
      status: 'open',
      meterSummary,
      createdAt: this.clockMs,
    };
    this.incidents.push(incident);
    if (session) session.coverageFrozen = true;
    this.event('incident-raised', incident);
    return incident;
  }

  /**
   * 评估在当前证据/装载下能否继续保持已承诺体验；
   * 可回退到“实测仍合格的旧设置”时，也必须等实际装载确认。
   */
  assessContinuation(bookingId, { atMs = this.clockMs } = {}) {
    const session = this.sessions.get(bookingId);
    if (!session) return { maintainable: false, reasons: ['无会话'] };
    const validation = validateAssignment({
      booking: this.bookings.get(bookingId), surface: session.surface,
      profile: session.profile, zoneSetsByPhase: session.zoneSetsByPhase,
      site: this.site, evidence: this.evidence, diagnosis: this.diagnosis,
    });
    const version = this.verifyContactVersion(bookingId);
    const hardOk = validation.ok && version.ok;
    const result = {
      bookingId, atMs, maintainable: hardOk,
      validation, version,
      frozenCoverage: session.coverageCommitment,
      options: [],
    };
    if (!validation.ok) {
      result.options.push({
        kind: 'pause-and-switch',
        label: '当前台面无法保持完整覆盖：暂停本组，按换台路径接续',
        failedPhases: validation.phaseResults.filter((p) => !p.ok).map((p) => ({ phase: p.phase, reasons: p.reasons })),
      });
    }
    // 旧设置回退候选：同台面其他全阶段合格 profile，且其装载需实际确认。
    const qual = this.qualificationFor(bookingId)?.surfaces.find((s) => s.surface === session.surface);
    if (qual) {
      for (const p of qual.profiles) {
        if (p.profile === session.profile || !p.fullyEligible) continue;
        result.options.push({
          kind: 'fallback-old-settings',
          profile: p.profile, commandKey: p.commandKey,
          needsActualLoadConfirmation: true,
          note: `旧设置 ${p.profile} 有实测合格记录；必须实际装载并确认 applied 后才能回退，不得凭记录直接切换`,
        });
      }
    }
    this.event('continuation-assessed', { bookingId, maintainable: hardOk });
    return result;
  }

  pauseSession(bookingId, reason, { atMs = this.clockMs } = {}) {
    const session = this.sessions.get(bookingId);
    session.status = 'paused';
    for (const p of session.phases) if (p.status === 'running') { p.status = 'paused'; p.pausedAtMs = atMs; }
    this.event('session-paused', { bookingId, reason, atMs });
    return session;
  }

  /**
   * 换台：保留已完成接触段；被打断的当前段在新台重做；后续段按新台方案规划；
   * 若新台被仍在执行的阶段占用，返回等待窗口（新台承担等候）。
   */
  switchTable(bookingId, { toSurface, profile, zoneSetsByPhase, atMs = this.clockMs } = {}) {
    const old = this.sessions.get(bookingId);
    if (!old) throw new Error(`${bookingId} 无原会话`);
    const booking = this.bookings.get(bookingId);
    if (!booking.acceptedSurfaces.includes(toSurface)) throw new Error(`${bookingId} 不接受 ${toSurface}`);

    // 段处置：已完成 -> 保留；第一个未完成 -> 重做；其余 -> 新台规划。
    const preserved = [];
    const redo = [];
    const upcoming = [];
    let interrupted = false;
    for (const ph of old.phases) {
      if (ph.status === 'completed') {
        preserved.push({ phase: ph.phase, zones: ph.zoneSet, profile: old.profile, surface: old.surface, completedAtMs: ph.completedAtMs, evidenceCount: ph.evidence.length });
      } else if (!interrupted) {
        redo.push({ phase: ph.phase, reason: `原台 ${old.surface} 上该段未完成（状态 ${ph.status}），换台后须在 ${toSurface} 重新接触` });
        interrupted = true;
      } else {
        upcoming.push({ phase: ph.phase });
      }
    }

    // 新台方案硬校验。
    const validation = validateAssignment({
      booking, surface: toSurface, profile, zoneSetsByPhase,
      site: this.site, evidence: this.evidence, diagnosis: this.diagnosis,
    });
    if (!validation.ok) {
      this.event('switch-rejected', { bookingId, toSurface, validation });
      const err = new Error(`换台方案资格核对失败：${validation.phaseResults.flatMap((p) => p.reasons).join('；')}`);
      err.validation = validation;
      throw err;
    }

    // 新台排程（计入其他组仍在执行的阶段）。
    const calendar = this.committedCalendars();
    const placement = placeSession({ booking, surface: toSurface, contract: this.contract, calendar, nowMs: atMs });
    const wait = placement.feasible ? null : {
      reason: placement.reasons.join('；'),
      windows: this.windowsFor(toSurface, { nowMs: atMs }),
    };

    old.status = 'superseded';
    this.sessionHistory.push(old);
    this.sessions.delete(bookingId);

    const steps = this.contract.exhibits[booking.exhibit].steps;
    const newPhases = steps.map((phase, i) => {
      const interval = placement.schedule?.phaseIntervals[i] ?? {};
      const isRedo = redo.some((r) => r.phase === phase);
      const isPreserved = preserved.some((p) => p.phase === phase);
      return {
        phase, zoneSet: zoneSetsByPhase[phase],
        status: isPreserved ? 'completed' : (isRedo ? 'redo' : 'pending'),
        carriedFrom: isPreserved ? { surface: old.surface, profile: old.profile } : null,
        scheduledStartMs: interval.start ?? null, scheduledEndMs: interval.end ?? null,
        startedAtMs: null, completedAtMs: isPreserved ? (old.phases.find((p) => p.phase === phase)?.completedAtMs ?? null) : null,
        configRev: null, evidence: [], reproof: null,
      };
    });

    const nextSession = {
      id: `session-${bookingId}-${toSurface}-switch-${this.sessionHistory.length}`,
      bookingId, group: booking.group, exhibit: booking.exhibit,
      surface: toSurface, profile, zoneSetsByPhase: deepClone(zoneSetsByPhase),
      schedule: placement.schedule ?? null,
      phases: newPhases,
      coverageCommitment: deepClone(validation.phaseResults),
      coverageFrozen: true,
      credential: null, delivery: null,
      status: wait ? 'waiting-for-table' : 'committed',
      createdAt: atMs, switchFrom: { sessionId: old.id, surface: old.surface, profile: old.profile },
      segmentDisposition: { preserved, redo, upcoming },
      wait,
    };
    this.sessions.set(bookingId, nextSession);
    this.event('table-switched', {
      bookingId, from: old.surface, to: toSurface, profile,
      preserved: preserved.map((p) => p.phase), redo: redo.map((p) => p.phase),
      waiting: !!wait, wait,
    });
    return { session: nextSession, disposition: { preserved, redo, upcoming }, wait, placement };
  }

  /** 修复后只能重新证明一个阶段：登记单阶段重证结果并给出“从哪里继续”。 */
  reproofStage(bookingId, { phase, atMs = this.clockMs, ok = true, evidence = {}, meterAnalysis = null } = {}) {
    const session = this.sessions.get(bookingId);
    const ph = session.phases.find((p) => p.phase === phase);
    if (!ph) throw new Error(`没有阶段 ${phase}`);
    if (meterAnalysis) this.setMeterAnalysis(meterAnalysis);
    ph.reproof = { atMs, ok, evidence };
    if (ok) {
      if (ph.status === 'paused' || ph.status === 'redo') ph.status = 'resumable';
      session.status = session.status === 'paused' ? 'running' : session.status;
      const incident = this.incidents.filter((i) => i.bookingId === bookingId && i.status === 'open' && i.affectedPhases.includes(phase)).at(-1);
      if (incident) incident.status = 'reproved';
    }
    const view = this.continuationView(bookingId);
    this.event('stage-reproofed', { bookingId, phase, ok, atMs, continueAt: view.current?.phase ?? null });
    return view;
  }

  /** 已开始的组在修复/重证后能看到哪里还能继续。 */
  continuationView(bookingId) {
    const session = this.sessions.get(bookingId);
    if (!session) return null;
    const completed = session.phases.filter((p) => p.status === 'completed' || p.carriedFrom).map((p) => ({ phase: p.phase, status: p.status, surface: p.carriedFrom?.surface ?? session.surface }));
    const current = session.phases.find((p) => ['running', 'paused', 'redo', 'resumable', 'pending'].includes(p.status));
    const remaining = session.phases.filter((p) => !['completed'].includes(p.status)).map((p) => ({ phase: p.phase, status: p.status, zoneSet: p.zoneSet, scheduledStartMs: p.scheduledStartMs, scheduledEndMs: p.scheduledEndMs }));
    return {
      bookingId, surface: session.surface, profile: session.profile,
      status: session.status,
      completedSegments: completed,
      continueAt: current ? { phase: current.phase, status: current.status, zones: current.zoneSet, scheduledStartMs: current.scheduledStartMs } : null,
      remainingPhases: remaining,
      credential: session.credential,
    };
  }

  // ---------- 新批次与倒班交接 ----------
  acceptBatch(request) {
    const booking = normalizeBooking(request);
    if (this.bookings.has(booking.id)) throw new Error(`组别 ${booking.id} 已受理`);
    this.bookings.set(booking.id, booking);
    this.event('batch-accepted', { bookingId: booking.id, exhibit: booking.exhibit, acceptedSurfaces: booking.acceptedSurfaces });
    // 资格与窗口立即排除仍在执行的阶段。
    if (this.diagnosis) this.qualify();
    const windows = {};
    for (const surface of Object.keys(this.contract.surfaces)) windows[surface] = this.windowsFor(surface, { nowMs: this.clockMs });
    return { booking, windows };
  }

  /** 沿同一张凭据解释台面与各段覆盖，并形成倒班交接包。 */
  handover({ fromShift = this.shift, toShift = 'next-shift', atMs = this.clockMs, slot = null } = {}) {
    const bundles = [];
    const slots = slot ? [slot] : [...this.credentials.keys()];
    for (const slotKey of slots) {
      const versions = this.credentials.get(slotKey);
      if (!versions) continue;
      for (const [version, cred] of versions) {
        // 优先按凭据版本匹配它签发时所属的会话（换台后旧版本仍对应旧台面会话）；
        // 找不到再回退到该组当前会话。
        const allSessions = [...this.sessions.values(), ...this.sessionHistory];
        let session = allSessions.find((s) => s.credential?.slot === slotKey && s.credential?.version === version)
          ?? this.sessions.get(cred.bookingId)
          ?? this.sessionHistory.find((s) => s.bookingId === cred.bookingId)
          ?? null;
        const phases = session?.phases?.map((p) => ({
          phase: p.phase, status: p.status, zones: p.zoneSet,
          scheduled: [p.scheduledStartMs, p.scheduledEndMs],
          completedAtMs: p.completedAtMs, carriedFrom: p.carriedFrom ?? null,
          reproof: p.reproof ? { atMs: p.reproof.atMs, ok: p.reproof.ok } : null,
        })) ?? [];
        bundles.push({
          slot: slotKey, version, bookingId: cred.bookingId, group: this.bookings.get(cred.bookingId)?.group ?? cred.bookingId,
          exhibit: this.bookings.get(cred.bookingId)?.exhibit ?? null,
          credential: { location: cred.location, notBefore: cred.notBefore, expires: cred.expires, scan: cred.scan },
          table: session ? { sessionId: session.id, surface: session.surface, profile: session.profile, status: session.status,
            superseded: this.sessionHistory.includes(session),
            actualLoaded: this.loadedVersions[session.surface] ? { profile: this.loadedVersions[session.surface].profile, rev: this.loadedVersions[session.surface].rev ?? null, confirmed: this.loadedVersions[session.surface].confirmed, source: this.loadedVersions[session.surface].source } : null } : null,
          segmentCoverage: phases,
          incidents: this.incidents.filter((i) => i.bookingId === cred.bookingId),
          nextAction: this.nextAction(cred.bookingId),
          windows: {
            press: this.windowsFor('press', { nowMs: atMs }),
            vibe: this.windowsFor('vibe', { nowMs: atMs }),
          },
        });
      }
    }
    this.handoverBundle = { atMs, fromShift, toShift, bundles, ledgerSeq: this.ledger.length };
    this.shift = toShift;
    this.event('shift-handover', { fromShift, toShift, atMs, credentialBundles: bundles.length });
    return this.handoverBundle;
  }

  nextAction(bookingId) {
    const view = this.continuationView(bookingId);
    if (!view) return '无会话';
    if (view.status === 'completed') return '本组体验已完成，可办理离场与下一批';
    if (view.continueAt) {
      return `从 ${view.continueAt.phase} 阶段（${view.continueAt.status}，触区 ${(view.continueAt.zones ?? []).join('+')}）继续；已完成段保留`;
    }
    return '等待排程/换台';
  }

  snapshot() {
    return deepClone({
      clockMs: this.clockMs, shift: this.shift,
      bookings: [...this.bookings.values()],
      maintenance: this.maintenance,
      loadedVersions: this.loadedVersions,
      meter: this.meterAnalysis ? {
        anchor: this.meterAnalysis.anchor, wrapEvents: this.meterAnalysis.wrapEvents,
        contactLoss: this.meterAnalysis.contactLoss, offsetFindings: this.meterAnalysis.offsetFindings,
        conclusions: this.meterAnalysis.conclusions,
        channels: this.meterAnalysis.channels,
      } : null,
      diagnosisFindings: this.diagnosis?.findings.map((f) => ({ id: f.id, kind: f.kind, severity: f.severity, detail: f.detail })) ?? null,
      qualification: this.qualification,
      options: this.options,
      credentials: [...this.credentials.entries()].map(([slot, vs]) => ({ slot, versions: [...vs.values()] })),
      sessions: [...this.sessions.values()].map(serializeSession),
      sessionHistory: this.sessionHistory.map(serializeSession),
      deliveries: [...this.deliveries.entries()].map(([bookingId, d]) => ({ bookingId, ...d })),
      incidents: this.incidents,
      handover: this.handoverBundle,
      windows: {
        press: this.windowsFor('press'), vibe: this.windowsFor('vibe'),
      },
      ledger: this.ledger,
    });
  }
}

function serializeSession(s) {
  return {
    id: s.id, bookingId: s.bookingId, group: s.group, exhibit: s.exhibit,
    surface: s.surface, profile: s.profile, status: s.status,
    zoneSetsByPhase: s.zoneSetsByPhase,
    schedule: s.schedule ? {
      load: s.schedule.load, crewSetup: s.schedule.crewSetup,
      experience: s.schedule.experience, phaseIntervals: s.schedule.phaseIntervals, slackMs: s.schedule.slackMs,
    } : null,
    phases: s.phases,
    credential: s.credential,
    delivery: s.delivery ? { id: s.delivery.id, key: s.delivery.key, confirmed: s.delivery.confirmed, eventStatus: s.delivery.eventStatus, appliedAtMs: s.delivery.appliedAtMs, state: s.delivery.state } : null,
    incidents: undefined,
    switchFrom: s.switchFrom ?? null,
    segmentDisposition: s.segmentDisposition ?? null,
    wait: s.wait ?? null,
    enteredAtMs: s.enteredAtMs ?? null,
    completedAtMs: s.completedAtMs ?? null,
  };
}
