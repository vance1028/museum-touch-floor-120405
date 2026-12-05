// 加载 site/ 下的场地契约、接线台录入、柜台来件与各设备资料。
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function readNdjson(path) {
  const text = await readFile(path, 'utf8');
  return text.trimEnd().split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

export async function loadSite(siteDir = 'site') {
  const dir = resolve(siteDir);
  const [contract, capture, deskRequests, actuator, meterSpec, readerConfig, meterInput] = await Promise.all([
    readJson(resolve(dir, 'contract.json')),
    readNdjson(resolve(dir, 'capture.ndjson')),
    readJson(resolve(dir, 'desk-requests.json')),
    readJson(resolve(dir, 'actuator.json')),
    readJson(resolve(dir, 'meter.json')),
    readJson(resolve(dir, 'reader.json')),
    readNdjson(resolve(dir, 'meter-input.ndjson')),
  ]);
  return {
    siteDir: dir,
    contract,
    capture,
    deskRequests,
    actuator,
    meterSpec,
    readerConfig,
    meterInput,
  };
}

/** 柜台来件分成研学预约与检修请求两类。 */
export function splitDeskRequests(requests) {
  const bookings = [];
  const maintenance = [];
  for (const req of requests) {
    if (req.exhibit && req.group) bookings.push(normalizeBooking(req));
    else if (req.requestedPad) maintenance.push(normalizeMaintenance(req));
    else maintenance.push({ kind: 'unknown', raw: req });
  }
  return { bookings, maintenance };
}

export function normalizeBooking(req) {
  return {
    id: req.group,
    group: req.group,
    exhibit: req.exhibit,
    preferred: req.preferred ?? null,
    acceptedSurfaces: [...(req.acceptedSurfaces ?? [req.preferred].filter(Boolean))],
    atMs: req.atMs,
    earliestMs: req.earliestMs,
    waitThroughMs: req.waitThroughMs,
    phaseLengthsMs: [...(req.phaseLengthsMs ?? [])],
  };
}

export function normalizeMaintenance(req) {
  return {
    id: `maint-${req.requestedPad}-${req.zones.join('-')}-${req.atMs}`,
    atMs: req.atMs,
    surface: req.requestedPad,
    zones: [...req.zones],
    priorSetting: req.priorSetting ?? null,
    kind: 'pad-maintenance',
  };
}
