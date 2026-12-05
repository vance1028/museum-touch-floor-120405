// 时间与区间工具：所有业务时刻均使用场地时基的毫秒整数，区间一律前闭后开 [start, end)。

export const UINT32 = 2 ** 32;

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function sum(values) {
  return values.reduce((a, b) => a + b, 0);
}

export function mean(values) {
  return values.length ? sum(values) / values.length : 0;
}

/** 两个半开区间是否相交（端点相接不算占用冲突）。 */
export function intervalsOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

export function intervalOverlap(a, b) {
  return intervalsOverlap(a.start, a.end, b.start, b.end);
}

/**
 * 从繁忙区间列表中求出 [from, to) 内长度至少 minLen 的空闲窗口。
 * busy: Array<{start,end}>，会被复制并排序，不修改入参。
 */
export function freeWindows(busy, from, to, minLen = 0) {
  const merged = [];
  for (const b of busy) {
    if (!Number.isFinite(b.start) || !Number.isFinite(b.end) || b.end <= b.start) continue;
    const s = Math.max(from, b.start);
    const e = Math.min(to, b.end);
    if (e > s) merged.push({ start: s, end: e });
  }
  merged.sort((a, b) => a.start - b.start || a.end - b.end);
  const windows = [];
  let cursor = from;
  for (const b of merged) {
    if (b.start > cursor) {
      const w = { start: cursor, end: b.start, durationMs: b.start - cursor };
      if (w.durationMs >= minLen) windows.push(w);
    }
    cursor = Math.max(cursor, b.end);
    if (cursor >= to) break;
  }
  if (cursor < to) {
    const w = { start: cursor, end: to, durationMs: to - cursor };
    if (w.durationMs >= minLen) windows.push(w);
  }
  return windows;
}

/** 在繁忙区间约束下，求长度 duration 的任务最早可开始时刻（>= earliest）。 */
export function earliestPlaceable(busy, duration, earliest) {
  const wins = freeWindows(busy, earliest, earliest + duration + 10 ** 12, duration);
  if (!wins.length) return null;
  return wins[0].start;
}

/** uint32 回绕下，按编号顺序把各块头时刻展开为连续毫秒（以第一块为 0 基准）。 */
export function unwrapHeads(headTicks) {
  const rel = [];
  let continuous = 0;
  let prev = null;
  for (const head of headTicks) {
    if (prev === null) {
      continuous = 0;
    } else {
      const delta = ((head - prev) % UINT32 + UINT32) % UINT32;
      continuous += delta;
    }
    rel.push(continuous);
    prev = head;
  }
  return rel;
}

export function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function groupBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

export function unique(items) {
  return [...new Set(items)];
}

/** 稳定的短标识。 */
export function slug(text) {
  return String(text).replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
}
