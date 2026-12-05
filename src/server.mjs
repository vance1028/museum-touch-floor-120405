// 柜台 HTTP API：每天受理组别、查看资格/方案/实际窗口、办理承诺/凭据/阶段/换台/重证/交接。
// 默认使用记录型设备端口（真实台架集成见 scripts/demo-day.mjs 与 test/integration-farm.test.mjs）。
import { createServer } from 'node:http';
import { buildDayModel } from './pipeline.mjs';

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createApiServer(service) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    try {
      if (req.method === 'GET' && p === '/api/health') return json(res, 200, { ok: true, service: 'museum-touch-dispatch', clockMs: service.clockMs });

      if (req.method === 'GET' && p === '/api/day') return json(res, 200, service.snapshot());

      if (req.method === 'GET' && p === '/api/qualification') {
        if (!service.qualification) service.qualify();
        return json(res, 200, service.qualification);
      }

      if (req.method === 'GET' && p === '/api/windows') {
        const surface = url.searchParams.get('surface') ?? 'press';
        const nowMs = Number(url.searchParams.get('now') ?? service.clockMs);
        return json(res, 200, { surface, nowMs, windows: service.windowsFor(surface, { nowMs }) });
      }

      if (req.method === 'GET' && p.startsWith('/api/credential/')) {
        const slot = decodeURIComponent(p.slice('/api/credential/'.length));
        const versions = service.credentials.get(slot);
        if (!versions) return json(res, 404, { error: '无此凭据' });
        return json(res, 200, { slot, versions: [...versions.values()] });
      }

      if (req.method === 'POST' && p === '/api/intake') {
        const body = await readBody(req);
        const result = service.acceptBatch(body);
        return json(res, 202, result);
      }

      if (req.method === 'POST' && p === '/api/plan-options') {
        const body = await readBody(req);
        const options = service.planOptions({ nowMs: body.nowMs ?? service.clockMs, deadlineBasis: body.deadlineBasis ?? 'finish', bookingIds: body.bookingIds });
        return json(res, 200, options);
      }

      if (req.method === 'POST' && p === '/api/commit') {
        const body = await readBody(req);
        const session = service.commitPlan(body.bookingId, {
          surface: body.surface, profile: body.profile,
          zoneSetsByPhase: body.zoneSetsByPhase, nowMs: body.nowMs ?? service.clockMs,
          deadlineBasis: body.deadlineBasis ?? 'finish', allowOutsideWindow: body.allowOutsideWindow ?? false,
        });
        return json(res, 201, { ok: true, session: service.snapshot().sessions.find((s) => s.id === session.id) });
      }

      if (req.method === 'POST' && p === '/api/credential') {
        const body = await readBody(req);
        const record = await service.issueCredential(body.bookingId, body);
        return json(res, 201, record);
      }

      if (req.method === 'POST' && p === '/api/scan') {
        const body = await readBody(req);
        const result = await service.scanEntry(body.bookingId, body);
        return json(res, 200, result);
      }

      if (req.method === 'POST' && p === '/api/phase') {
        const body = await readBody(req);
        const phase = service.reportPhase(body.bookingId, body);
        return json(res, 200, phase);
      }

      if (req.method === 'POST' && p === '/api/incident') {
        const body = await readBody(req);
        return json(res, 201, service.raiseIncident(body.bookingId, body));
      }

      if (req.method === 'POST' && p === '/api/switch') {
        const body = await readBody(req);
        const result = service.switchTable(body.bookingId, body);
        return json(res, 200, result);
      }

      if (req.method === 'POST' && p === '/api/reproof') {
        const body = await readBody(req);
        return json(res, 200, service.reproofStage(body.bookingId, body));
      }

      if (req.method === 'POST' && p === '/api/handover') {
        const body = await readBody(req);
        return json(res, 200, service.handover(body));
      }

      return json(res, 404, { error: `无此路由 ${req.method} ${p}` });
    } catch (error) {
      return json(res, 400, { error: error.message, validation: error.validation ?? undefined, reasons: error.reasons ?? undefined });
    }
  });
  return server;
}

/** 以记录型设备启动柜台 API（同时启动仪表台架生成诊断模型）。 */
export async function serveApi({ port = Number(process.env.PORT ?? 8787), siteDir = 'site', nowMs = 24000 } = {}) {
  const model = await buildDayModel({ siteDir, nowMs });
  const server = createApiServer(model.service);
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, model, url: `http://127.0.0.1:${server.address().port}` };
}
