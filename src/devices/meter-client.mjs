// 独立物理量读取端 HTTP 客户端：/register 与 /blocks 二进制增量读回，处理 410/503。
import { decodeBlocks, analyzeMeter } from '../meter.mjs';

export function createMeterClient({ baseUrl, fetchImpl = globalThis.fetch }) {
  async function register() {
    const res = await fetchImpl(`${baseUrl}/register`);
    if (res.status === 503) return { available: false, status: 503 };
    if (!res.ok) throw new Error(`meter /register HTTP ${res.status}`);
    return { available: true, ...(await res.json()) };
  }

  /** 读取原始块；返回 {ok, buffer, records, analysis?} 或 {ok:false, gone/unavailable}。 */
  async function readBlocks({ from = 1, count = 16, analyze = true, options = {} } = {}) {
    const url = `${baseUrl}/blocks?from=${from}&count=${count}`;
    const res = await fetchImpl(url);
    if (res.status === 503) return { ok: false, unavailable: true, status: 503 };
    if (res.status === 410) {
      const body = await res.json().catch(() => ({}));
      return { ok: false, gone: true, status: 410, ...body };
    }
    if (!res.ok) throw new Error(`meter /blocks HTTP ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    const decoded = decodeBlocks(buffer);
    const analysis = analyze ? analyzeMeter(decoded, options) : null;
    return {
      ok: true,
      buffer,
      blockCountHeader: Number(res.headers.get('x-block-count') ?? decoded.length),
      generationHeader: res.headers.get('x-generation'),
      records: decoded,
      analysis,
    };
  }

  return { register, readBlocks };
}
