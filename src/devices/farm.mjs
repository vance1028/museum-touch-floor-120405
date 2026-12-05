// 联调设备农场：在进程内启动四个真实台架（控制端 HTTP、独立仪表 HTTP、读头 TCP、接线台 TCP），
// 全部走 127.0.0.1 真实协议；同时暴露台架时钟/断网/重启控制与客户端适配器。
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { controlBench } from '../../tools/control-bench.mjs';
import { meterEndpoint } from '../../tools/sample-meter.mjs';
import { credentialReader } from '../../tools/credential-reader.mjs';
import { startFeed } from '../../tools/device-feed.mjs';
import { createControlAdapter } from './control.mjs';
import { createMeterClient } from './meter-client.mjs';
import { createReaderClient } from './reader.mjs';
import { createFeedClient } from './feed-client.mjs';

const silentSink = new Writable({ write(_chunk, _enc, done) { done(); } });

export async function startFarm(site, { feedOutput = silentSink } = {}) {
  const controlBenchHandle = controlBench(site.actuator, 0);
  const meterBenchHandle = meterEndpoint(site.meterSpec, 0);
  const readerBenchHandle = credentialReader(site.readerConfig, 0);
  const feedBenchHandle = startFeed(0, site.capture, feedOutput);

  await Promise.all([
    once(controlBenchHandle.server, 'listening'),
    once(meterBenchHandle.server, 'listening'),
    once(readerBenchHandle.server, 'listening'),
    once(feedBenchHandle.server, 'listening'),
  ]);

  const controlPort = controlBenchHandle.server.address().port;
  const meterPort = meterBenchHandle.server.address().port;
  const readerPort = readerBenchHandle.server.address().port;
  const feedPort = feedBenchHandle.server.address().port;

  const control = createControlAdapter({
    baseUrl: `http://127.0.0.1:${controlPort}`,
    commands: site.actuator.commands,
    clock: (targetMs) => controlBenchHandle.control(`clock ${Math.round(targetMs)}`),
  });
  const meter = createMeterClient({ baseUrl: `http://127.0.0.1:${meterPort}` });
  const reader = createReaderClient({ port: readerPort });
  const feed = createFeedClient({ port: feedPort });

  return {
    ports: { control: controlPort, meter: meterPort, reader: readerPort, feed: feedPort },
    handles: {
      control: controlBenchHandle, meter: meterBenchHandle,
      reader: readerBenchHandle, feed: feedBenchHandle,
    },
    devices: { control, meter, reader, feed },
    // 台架现场控制
    controlClock: (ms) => controlBenchHandle.control(`clock ${Math.round(ms)}`),
    controlOffline: () => controlBenchHandle.control('offline'),
    controlOnline: () => controlBenchHandle.control('online'),
    controlRestart: () => controlBenchHandle.control('restart'),
    meterControl: (line) => meterBenchHandle.control(typeof line === 'string' ? line : JSON.stringify(line)),
    readerClock: (ms) => readerBenchHandle.control(`clock ${Math.round(ms)}`),
    readerOffline: () => readerBenchHandle.control('offline'),
    readerOnline: () => readerBenchHandle.control('online'),
    readerRestart: () => readerBenchHandle.control('restart'),
    feedStep: (count = 1) => feedBenchHandle.step(count),
    feedSend: (frame) => feedBenchHandle.send(JSON.stringify(frame)),
    async close() {
      await Promise.allSettled([
        reader.close(), feed.close(),
        new Promise((resolve) => controlBenchHandle.server.close(resolve)),
        new Promise((resolve) => meterBenchHandle.server.close(resolve)),
        new Promise((resolve) => readerBenchHandle.server.close(resolve)),
        new Promise((resolve) => feedBenchHandle.server.close(resolve)),
      ]);
    },
  };
}
