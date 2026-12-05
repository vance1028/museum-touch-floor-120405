import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSite } from '../src/site.mjs';
import { startFarm } from '../src/devices/farm.mjs';
import { DispatchService } from '../src/service.mjs';
import { SITE_DIR } from '../src/testing.mjs';

test('真实台架联调：仪表读回→资格→凭据写读头→控制端实际 applied→检票审计', { timeout: 15000 }, async (t) => {
  const site = await loadSite(SITE_DIR);
  const farm = await startFarm(site);
  t.after(() => farm.close());

  for (const line of site.meterInput) farm.meterControl(line);
  const meterReply = await farm.devices.meter.readBlocks({ from: 1, count: 16 });
  assert.equal(meterReply.records.length, 3);

  const service = new DispatchService({ site, devices: farm.devices, nowMs: 18500 });
  service.ingestMeterBuffer(meterReply.buffer);
  service.runDiagnosis();
  service.qualify();

  const session = service.commitPlan('group-stone', {
    surface: 'press', profile: 'stone-c', nowMs: 18500,
    zoneSetsByPhase: { left: ['p2', 'p3'], right: ['p3', 'p4'], whole: ['p2', 'p3', 'p4'] },
  });
  assert.equal(session.withinWindow, true);

  // 凭据真实写入 TCP 读头
  const cred = await service.issueCredential('group-stone', {
    slot: 'group-stone', version: 1, location: 'press', notBefore: 28000, expires: 50000,
  });
  assert.equal(cred.readerResult.result, 'stored');

  // 读头时钟到入场时刻并在线检票
  farm.readerClock(28000);
  const scan = await service.scanEntry('group-stone', { atMs: 28000 });
  assert.equal(scan.result, 'entered');
  const audit = await service.syncReaderAudit();
  assert.ok(audit.some((e) => e.action === 'entered'));

  // 设置真实 POST 控制端，台架时钟推进到装载完成，适配器确认 applied
  farm.controlClock(session.schedule.load.start);
  const delivery = await service.deliverSettings('group-stone', { clockTarget: session.schedule.load.end });
  assert.equal(delivery.confirmed, true);
  assert.equal(delivery.eventStatus, 'applied');
  assert.equal(delivery.appliedAtMs, 26100);
  assert.equal(delivery.state, 'stone-c');

  const state = await farm.devices.control.getState();
  assert.equal(state.state, 'stone-c');

  // 接触段上报后版本核验通过
  service.reportPhase('group-stone', { phase: 'left', status: 'completed', atMs: 32500 });
  const verify = service.verifyContactVersion('group-stone');
  assert.equal(verify.ok, true);
});
