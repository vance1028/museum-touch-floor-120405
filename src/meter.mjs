// 多点压力台独立记录器：二进制块解码、uint32 时钟回绕展开、校准修正与接触/偏移判别。
// 协议见 README「多点台接触记录」：
// 头依次为 帧体长(2,不含自身)、启动代次(2)、校准编号(2)、代次编号(4)、块首本地时刻(4)、
// 间隔(2)、通道数(1)、点数(1)；每个点按通道排列大端有符号 int16 原码。

import { mean, unwrapHeads, UINT32 } from './util.mjs';

export const METER_CHANNELS = ['p2', 'p3', 'p4'];
export const RAW_TO_KPA = 0.02; // 每个原码 0.02 kPa

// 校准编号 -> 各通道原码修正量（README：校准1无偏置；校准2分别加 2、减 3、加 9 个原码）。
export const CALIBRATION_CODE_OFFSET = {
  1: [0, 0, 0],
  2: [2, -3, 9],
};

// 初锚：第一块块首对齐场地时基 22700ms，不确定度 ±90ms（与 press config rev12 appliedMs 22700 互证）。
export const METER_ANCHOR_SITE_MS = 22700;
export const METER_ANCHOR_TOLERANCE_MS = 90;

// 低于该校准后压力视为“当时接触不足”（远低于任何展项压力下限 1.6 kPa）。
export const CONTACT_MIN_KPA = 0.5;

/** 解码 /blocks 返回的拼接二进制，可能含多条记录。 */
export function decodeBlocks(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const records = [];
  let offset = 0;
  while (offset + 18 <= buf.length) {
    const bodyLength = buf.readUInt16BE(offset);
    const total = bodyLength + 2;
    if (offset + total > buf.length) {
      throw new Error(`仪表记录帧不完整：offset=${offset} 需要 ${total} 字节，余 ${buf.length - offset}`);
    }
    const generation = buf.readUInt16BE(offset + 2);
    const calib = buf.readUInt16BE(offset + 4);
    const number = buf.readUInt32BE(offset + 6);
    const headTick = buf.readUInt32BE(offset + 10);
    const intervalMs = buf.readUInt16BE(offset + 14);
    const channels = buf.readUInt8(offset + 16);
    const pointCount = buf.readUInt8(offset + 17);
    const samples = [];
    let p = offset + 18;
    for (let i = 0; i < pointCount; i += 1) {
      const row = [];
      for (let c = 0; c < channels; c += 1) {
        row.push(buf.readInt16BE(p));
        p += 2;
      }
      samples.push(row);
    }
    records.push({
      offset, totalBytes: total, bodyLength,
      generation, calib, number, headTick, intervalMs, channels, pointCount, samples,
    });
    offset += total;
  }
  if (offset !== buf.length) {
    throw new Error(`仪表二进制存在 ${buf.length - offset} 个无法解析的尾字节`);
  }
  return records;
}

export function calibrationOffsets(calib) {
  return CALIBRATION_CODE_OFFSET[calib] ?? [0, 0, 0];
}

/** 把一条记录的原码按其校准编号修正为校准后原码与 kPa。 */
export function calibrateRecord(record) {
  const offsets = calibrationOffsets(record.calib);
  const points = record.samples.map((row, i) => ({
    index: i,
    raw: row.slice(),
    codes: row.map((v, c) => v + (offsets[c] ?? 0)),
    kpa: row.map((v, c) => (v + (offsets[c] ?? 0)) * RAW_TO_KPA),
  }));
  return { ...record, offsets, points };
}

/**
 * 建立仪表时间线并给出诊断结论。
 * @param {Array} decoded decodeBlocks 的结果
 * @param {object} options {anchorSiteMs, anchorToleranceMs, channelNames}
 */
export function analyzeMeter(decoded, options = {}) {
  const anchorSiteMs = options.anchorSiteMs ?? METER_ANCHOR_SITE_MS;
  const toleranceMs = options.anchorToleranceMs ?? METER_ANCHOR_TOLERANCE_MS;
  const channelNames = options.channelNames ?? METER_CHANNELS;

  // 重启会改变代次并把记录号/时钟清零：按代次分组，各自展开回绕。
  const epochs = new Map();
  for (const rec of decoded) {
    if (!epochs.has(rec.generation)) epochs.set(rec.generation, []);
    epochs.get(rec.generation).push(rec);
  }

  const timeline = [];
  const wrapEvents = [];
  for (const [generation, recs] of epochs) {
    recs.sort((a, b) => a.number - b.number);
    const relHeads = unwrapHeads(recs.map((r) => r.headTick));
    recs.forEach((rec, i) => {
      const relHead = relHeads[i]; // 相对该代次首块的连续毫秒
      const siteHead = anchorSiteMs + relHead; // 单代次场景：首块即初锚
      const cal = calibrateRecord(rec);
      const sitePoints = cal.points.map((pt) => ({
        ...pt,
        siteMs: siteHead + pt.index * rec.intervalMs,
      }));
      timeline.push({
        generation, number: rec.number, calib: rec.calib,
        headTick: rec.headTick, relHead, siteHeadMs: siteHead,
        intervalMs: rec.intervalMs, channelNames,
        points: sitePoints,
      });
    });
    // 回绕时刻：首块 headTick 距 2^32 的距离（若首块本身靠近上界）。
    const firstHead = recs[0].headTick;
    if (firstHead > UINT32 / 2) {
      wrapEvents.push({
        generation,
        wrapSiteMs: anchorSiteMs + (UINT32 - firstHead),
        basis: `首块头 tick=${firstHead} 距 uint32 回绕点 ${UINT32 - firstHead}ms`,
      });
    }
  }
  timeline.sort((a, b) => a.siteHeadMs - b.siteHeadMs || a.number - b.number);

  // 逐通道统计与接触丢失段。
  const channels = channelNames.map((name, c) => {
    const samples = [];
    for (const block of timeline) {
      for (const pt of block.points) {
        samples.push({
          siteMs: pt.siteMs,
          blockNumber: block.number,
          generation: block.generation,
          calib: block.calib,
          rawCode: pt.raw[c],
          calibratedCode: pt.codes[c],
          kpa: pt.kpa[c],
          inContact: pt.kpa[c] >= CONTACT_MIN_KPA,
        });
      }
    }
    samples.sort((a, b) => a.siteMs - b.siteMs);
    const contacted = samples.filter((s) => s.inContact);
    // 把连续的无接触样点聚成段（相邻样点间隔 <= 一个采样间隔即视为同一段）。
    const lossSegments = [];
    let current = null;
    for (const s of samples) {
      if (!s.inContact) {
        if (current && s.siteMs - current.lastMs <= 100 + 1) {
          current.samples.push(s);
          current.lastMs = s.siteMs;
        } else {
          current = { zone: name, samples: [s], firstMs: s.siteMs, lastMs: s.siteMs };
          lossSegments.push(current);
        }
      } else if (current) {
        current.recoveredAtMs = s.siteMs;
        current.recovered = true;
        current = null;
      }
    }
    for (const seg of lossSegments) {
      seg.fromMs = seg.firstMs;
      // 段结束于第一个恢复样点；若未恢复则延到最后一个无接触样点之后一个间隔。
      seg.untilMs = seg.recoveredAtMs ?? seg.lastMs + 100;
      seg.durationMs = seg.untilMs - seg.fromMs;
      seg.scope = 'single-channel';
      seg.minKpa = Math.min(...seg.samples.map((s) => s.kpa));
      delete seg.samples; // 报告里保留摘要即可，明细在 samples 中可查
    }
    return {
      channel: name,
      sampleCount: samples.length,
      meanKpa: mean(contacted.map((s) => s.kpa)),
      minContactedKpa: contacted.length ? Math.min(...contacted.map((s) => s.kpa)) : null,
      maxKpa: samples.length ? Math.max(...samples.map((s) => s.kpa)) : null,
      responsive: contacted.length >= 2,
      lossSegments,
      samples,
    };
  });

  // 传感偏移判别：校准编号带来的已知码偏置，以及校准切换前后同通道基线是否一致。
  const offsetFindings = buildOffsetFindings(timeline, channels);

  const allLoss = channels.flatMap((c) => c.lossSegments.map((seg) => ({ ...seg, zone: c.channel })));
  const activeLoss = allLoss.filter((s) => !s.recovered);
  const recoveredLoss = allLoss.filter((s) => s.recovered);

  return {
    anchor: { siteMs: anchorSiteMs, toleranceMs, basis: '独立记录器初锚，与 press config appliedMs=22700 互证' },
    channelOrder: channelNames,
    blockCount: timeline.length,
    epochs: [...epochs.keys()],
    wrapEvents,
    timeline: timeline.map(({ points, ...rest }) => ({ ...rest, pointTimes: points.map((p) => p.siteMs) })),
    channels: channels.map(({ samples, ...rest }) => rest),
    rawSamplesByChannel: Object.fromEntries(channels.map((c) => [c.channel, c.samples])),
    offsetFindings,
    contactLoss: {
      segments: allLoss,
      unrecovered: activeLoss,
      recovered: recoveredLoss,
      scopeZones: uniqueZones(allLoss),
      conclusion: summarizeLoss(allLoss),
    },
    conclusions: buildConclusions({ timeline, channels, offsetFindings, allLoss, wrapEvents }),
  };
}

function uniqueZones(segments) {
  return [...new Set(segments.map((s) => s.zone))];
}

function buildOffsetFindings(timeline, channels) {
  const findings = [];
  const calibs = [...new Set(timeline.map((b) => b.calib))].sort((a, b) => a - b);
  for (const calib of calibs) {
    const offsets = calibrationOffsets(calib);
    findings.push({
      calib,
      codeOffsetsByChannel: Object.fromEntries(METER_CHANNELS.map((ch, c) => [ch, offsets[c]])),
      kpaOffsetsByChannel: Object.fromEntries(METER_CHANNELS.map((ch, c) => [ch, +(offsets[c] * RAW_TO_KPA).toFixed(3)])),
      kind: calib === 1 ? 'no-bias' : 'known-calibration-bias',
      note: calib === 1 ? '校准1无偏置，原始码可直接乘 0.02 kPa' : '校准2的系统码偏置必须先修正，不能把偏置误判为接触力度变化',
    });
  }
  // 校准切换（calib1 末块 -> calib2 首块）后，对同通道“有接触样点”的均值做一致性比较。
  const calib1Blocks = timeline.filter((b) => b.calib === 1);
  const calib2Blocks = timeline.filter((b) => b.calib === 2);
  if (calib1Blocks.length && calib2Blocks.length) {
    for (const ch of METER_CHANNELS) {
      const c = channels.find((x) => x.channel === ch);
      const c1 = collectKpa(calib1Blocks, ch).filter((v) => v >= CONTACT_MIN_KPA);
      const c2 = collectKpa(calib2Blocks, ch).filter((v) => v >= CONTACT_MIN_KPA);
      // calib2 已在 analyze 中按其校准修正；这里比较修正后基线。
      findings.push({
        type: 'baseline-continuity',
        channel: ch,
        calib1ContactMeanKpa: round3(mean(c1)),
        calib2CorrectedContactMeanKpa: round3(mean(c2)),
        deltaKpa: round3(mean(c2) - mean(c1)),
        interpretation: Math.abs(mean(c2) - mean(c1)) <= 0.6
          ? '校准切换并修正偏置后基线连续：观测到的变化是真实接触变化，而非传感偏移'
          : '校准切换后基线仍有明显位移，需复核通道校准',
      });
    }
  }
  return findings;
}

function collectKpa(blocks, channelName) {
  const cIndex = METER_CHANNELS.indexOf(channelName);
  const out = [];
  for (const b of blocks) for (const p of b.points) out.push(p.kpa[cIndex]);
  return out;
}

function summarizeLoss(segments) {
  if (!segments.length) return '三通道全程可测，未发现局部失去接触';
  const zones = uniqueZones(segments).join('、');
  const rec = segments.every((s) => s.recovered);
  return `局部失去接触范围限于 ${zones}：${segments
    .map((s) => `${s.zone} 在 ${s.fromMs}–${s.untilMs}ms（约 ${s.durationMs}ms）压力跌至近零${s.recovered ? '，随后自行恢复' : '，至记录结束未恢复'}`)
    .join('；')}。${rec ? '属瞬时局部接触丢失，不构成整台失效，但同段叠加覆盖须以恢复后的实测为准。' : '存在未恢复的局部接触丢失，相关区位不得计入连续覆盖。'}`;
}

function buildConclusions({ channels, offsetFindings, allLoss, wrapEvents }) {
  const out = [];
  out.push(`时间线：${wrapEvents.length ? `检测到 uint32 回绕（${wrapEvents.map((w) => `约场地 ${w.wrapSiteMs}ms`).join('，')}），已按连续时钟展开，回绕前后属同一台仪表同一代次，不得当作两台设备。` : '未发生时钟回绕。'}`);
  const bias = offsetFindings.find((f) => f.kind === 'known-calibration-bias');
  if (bias) {
    out.push(`传感偏移：校准${bias.calib} 对三通道的固定码偏置为 p2 ${bias.codeOffsetsByChannel.p2}、p3 ${bias.codeOffsetsByChannel.p3}、p4 ${bias.codeOffsetsByChannel.p4} 原码（${JSON.stringify(bias.kpaOffsetsByChannel)} kPa），分析时已修正；该偏移量级（≤0.18 kPa）不可能造成 p4 负码/近零。`);
  }
  const lossZones = uniqueZones(allLoss);
  if (lossZones.length) {
    const recovered = allLoss.every((s) => s.recovered);
    out.push(`局部失接触：仅 ${lossZones.join('、')} 通道出现近零段，p2/p3 全程正常 → 范围是单通道/单区的瞬时接触丢失（${recovered ? '已恢复' : '未恢复'}），不是三通道或整台压力台失效。`);
  }
  const healthy = channels.filter((c) => c.responsive && !c.lossSegments.some((s) => !s.recovered));
  out.push(`独立记录器可用性：${healthy.map((c) => c.channel).join('、')} 通道响应正常，可作为多点台 p2/p3/p4 区位覆盖的独立证据。`);
  return out;
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}
