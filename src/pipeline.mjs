// 构建“当日模型”：载入 site 资料，启动独立仪表台架回放 meter-input 并读出二进制，
// 生成带诊断/资格结论的 DispatchService（不启动控制端/读头/接线台；供 analyze/plan/serve 复用）。
import { once } from 'node:events';
import { loadSite } from './site.mjs';
import { DispatchService } from './service.mjs';
import { meterEndpoint } from '../tools/sample-meter.mjs';
import { createMeterClient } from './devices/meter-client.mjs';

export async function buildDayModel({ siteDir = 'site', nowMs = 24000, devices = {} } = {}) {
  const site = await loadSite(siteDir);
  const meterHandle = meterEndpoint(site.meterSpec, 0);
  await once(meterHandle.server, 'listening');
  for (const line of site.meterInput) meterHandle.control(JSON.stringify(line));
  const baseUrl = `http://127.0.0.1:${meterHandle.server.address().port}`;
  const meterClient = createMeterClient({ baseUrl });
  const meterReply = await meterClient.readBlocks({ from: 1, count: 16 });

  const service = new DispatchService({ site, devices, nowMs });
  service.ingestMeterBuffer(meterReply.buffer);
  service.runDiagnosis();
  service.qualify();

  return {
    site, service, meterReply, meterHandle, meterClient,
    async close() { await new Promise((resolve) => meterHandle.server.close(resolve)); },
  };
}
