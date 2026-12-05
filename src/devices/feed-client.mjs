// 接线台 TCP/NDJSON 消费端：接收接线台转发的业务报文（capture 回放或现场 frame）。
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

export function createFeedClient({ port, host = '127.0.0.1', onMessage: initialOnMessage = null } = {}) {
  let socket = null;
  let rl = null;
  let onMessage = initialOnMessage;
  const inbox = [];
  const waiters = [];
  let closed = false;

  function push(msg) {
    if (onMessage) {
      try { onMessage(msg); } catch { /* 业务回调异常不影响接收 */ }
    }
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else inbox.push(msg);
  }

  function setOnMessage(fn) { onMessage = fn; }

  function connect() {
    return new Promise((resolve, reject) => {
      socket = createConnection({ host, port });
      socket.once('connect', () => {
        rl = createInterface({ input: socket, crlfDelay: Infinity });
        rl.on('line', (line) => {
          try { push(JSON.parse(line)); } catch { push({ raw: line }); }
        });
        socket.on('error', reject);
        resolve();
      });
      socket.once('error', reject);
    });
  }

  /** 取下一条报文（无则等待）。 */
  function next(timeoutMs = 5000) {
    if (inbox.length) return Promise.resolve(inbox.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.resolve === resolve);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error('等待接线台报文超时'));
      }, timeoutMs);
      waiters.push({ resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
    });
  }

  function sendRaw(line) {
    return new Promise((resolve, reject) => socket.write(`${line}\n`, (err) => (err ? reject(err) : resolve())));
  }

  async function close() {
    closed = true;
    try { rl?.close(); } catch { /* noop */ }
    socket?.destroy();
  }

  return { connect, next, sendRaw, close, setOnMessage, get closed() { return closed; } };
}
