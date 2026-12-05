// 测试辅助：用真实仪表台架回放 site/meter-input.ndjson，构造带诊断/资格结论的 DispatchService。
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { loadSite } from './site.mjs';
import { DispatchService } from './service.mjs';
import { meterEndpoint } from '../tools/sample-meter.mjs';
import { createMeterClient } from './devices/meter-client.mjs';

export const SITE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'site');

export async function buildDiagnosedService({ siteDir = SITE_DIR, nowMs = 24000, devices = {} } = {}) {
  const site = await loadSite(siteDir);
  const meterHandle = meterEndpoint(site.meterSpec, 0);
  await once(meterHandle.server, 'listening');
  for (const line of site.meterInput) meterHandle.control(JSON.stringify(line));
  const meterClient = createMeterClient({ baseUrl: `http://127.0.0.1:${meterHandle.server.address().port}` });
  const meterReply = await meterClient.readBlocks({ from: 1, count: 16 });
  const service = new DispatchService({ site, devices, nowMs });
  service.ingestMeterBuffer(meterReply.buffer);
  service.runDiagnosis();
  service.qualify();
  return {
    site, service, meterReply, meterHandle, meterClient,
    close: async () => { await new Promise((r) => meterHandle.server.close(r)); },
  };
}

/** 记录型读头/控制端假适配器（状态机测试用）。 */
export function fakeDevices() {
  const readerCalls = [];
  const controlCalls = [];
  return {
    devices: {
      reader: {
        async state() { return { boot: 1, clock: 0, slots: [] }; },
        async store(ticket) { readerCalls.push(['store', ticket]); return { result: 'stored', event: { action: 'stored', slot: ticket.slot, version: ticket.version } }; },
        async scan(ticket) { readerCalls.push(['scan', ticket]); return { result: 'entered', event: { action: 'entered', ...ticket } }; },
        async audit() { return { boot: 1, clock: 0, events: [{ seq: 1, action: 'entered', slot: 'group-stone', version: 1, clock: 28000, reader: 'surface-check' }] }; },
        async close() {},
      },
      control: {
        async getState() { return { reachable: true, boot: 1, now: 0, state: 'archive-demo', running: null }; },
        async deliver(opts) {
          controlCalls.push(opts);
          return { ok: true, confirmed: true, id: opts.id, key: opts.key, boot: 1, acceptedAtMs: opts.clockTarget ?? 0, durationMs: 7600, appliedAtMs: opts.clockTarget ?? 7600, eventStatus: 'applied', state: opts.key };
        },
      },
    },
    readerCalls, controlCalls,
  };
}
