// 现场凭据核验台 TCP/NDJSON 客户端：store / scan / cancel / audit / state。
// 读头离线也执行 scan 并保留证据；本客户端只负责按行收发与串行关联。
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

export function createReaderClient({ port, host = '127.0.0.1', connectTimeoutMs = 5000 } = {}) {
  let socket = null;
  let rl = null;
  let queue = [];
  let closed = false;
  const waiters = [];

  function connect() {
    if (socket) return Promise.resolve();
    return new Promise((resolve, reject) => {
      socket = createConnection({ host, port });
      const timer = setTimeout(() => reject(new Error('读头连接超时')), connectTimeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        rl = createInterface({ input: socket, crlfDelay: Infinity });
        rl.on('line', (line) => {
          let msg;
          try { msg = JSON.parse(line); } catch { return; }
          const waiter = queue.shift();
          if (waiter) waiter.resolve(msg);
        });
        socket.on('error', (err) => {
          clearTimeout(timer);
          if (!socket.destroyed) reject(err);
          drainError(err);
        });
        socket.on('close', () => {
          drainError(new Error('读头连接关闭'));
        });
        resolve();
      });
    });
  }

  function drainError(err) {
    for (const w of queue.splice(0)) w.reject(err);
    for (const w of waiters.splice(0)) w.reject(err);
  }

  async function request(payload) {
    await connect();
    if (closed) throw new Error('读头客户端已关闭');
    return new Promise((resolve, reject) => {
      queue.push({ resolve, reject });
      socket.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          const idx = queue.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) queue.splice(idx, 1);
          reject(err);
        }
      });
    });
  }

  return {
    async state() { return request({ op: 'state' }); },
    async store({ slot, version, boot, notBefore, expires, location }) {
      return request({ op: 'store', slot, version, boot, notBefore, expires, location });
    },
    async scan({ slot, version, location }) {
      return request({ op: 'scan', slot, version, location });
    },
    async cancel({ slot, version, boot }) {
      return request({ op: 'cancel', slot, version, boot });
    },
    async audit(after = 0) {
      return request({ op: 'audit', after });
    },
    async close() {
      closed = true;
      try { rl?.close(); } catch { /* noop */ }
      socket?.destroy();
      socket = null;
    },
    get connected() { return !!socket && !socket.destroyed; },
  };
}
