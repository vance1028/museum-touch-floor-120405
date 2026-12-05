// 多点压力台控制器 HTTP 适配器：把设置真正 POST 给控制端，并以设备事件/状态确认“实际启用”。
// 严格遵循 tools/control-bench.mjs 协议：202 受理、applied/restored 实际到位、409 周期/忙/编号冲突、
// 同编号同参数原样重发返回已知状态。

export function createControlAdapter({ baseUrl, commands, clock = null, fetchImpl = globalThis.fetch }) {
  const commandSpec = (key) => commands?.[key] ?? null;

  async function getState() {
    const res = await fetchImpl(`${baseUrl}/state`);
    if (res.status === 503) return { reachable: false, status: 503, body: await res.json().catch(() => ({})) };
    if (!res.ok) throw new Error(`control /state HTTP ${res.status}`);
    return { reachable: true, ...(await res.json()) };
  }

  async function events(after = 0) {
    const res = await fetchImpl(`${baseUrl}/events?after=${after}`);
    if (!res.ok) throw new Error(`control /events HTTP ${res.status}`);
    return res.json();
  }

  async function postCommand({ id, key, expectedBoot }) {
    const res = await fetchImpl(`${baseUrl}/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, key, expectedBoot }),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  /**
   * 交付并等待实际到位。
   * @param clock 可选 (targetMs)=>void，用于驱动台架虚拟时钟完成已受理动作（联调/测试用）。
   */
  async function deliver({ id, key, expectedBoot = null, clockTarget = null, maxPollMs = 1200 }) {
    const spec = commandSpec(key);
    if (!spec) throw new Error(`控制端没有挡位 ${key}`);
    let boot = expectedBoot;
    if (boot == null) {
      const st = await getState();
      boot = st.boot;
    }

    let response = await postCommand({ id, key, expectedBoot: boot });
    let attempts = 0;
    // 设备忙（上一步自行完成中）：推进时钟/等待后用同一编号重试（同编号同参数返回已知状态，安全）。
    while (response.status === 409 && /正在自行完成|busy/.test(response.body?.error ?? '') && attempts < 20) {
      attempts += 1;
      if (clock) await tickClock(clock, clockTarget ?? (Date.now()), 100);
      await sleep(50);
      response = await postCommand({ id, key, expectedBoot: boot });
    }
    // 启动周期改变：以新周期重试一次。
    if (response.status === 409 && /启动周期改变/.test(response.body?.error ?? '')) {
      const st = await getState();
      if (st.reachable) {
        boot = st.boot;
        response = await postCommand({ id, key, expectedBoot: boot });
      }
    }
    if (response.status === 409) {
      return { ok: false, confirmed: false, status: 409, error: response.body?.error ?? '409', boot: response.body?.boot ?? boot, id, key };
    }
    if (response.status !== 202 && response.status !== 200) {
      return { ok: false, confirmed: false, status: response.status, error: response.body?.error ?? '拒绝', id, key };
    }

    const accepted = response.body; // 202 -> accepted 事件；200 -> 已知操作记录
    const acceptedSeq = accepted.seq ?? 0;
    const acceptedTime = accepted.time ?? 0;
    const durationMs = spec.durationMs ?? 0;

    // 有台架时钟驱动时，把时钟推进到动作完成时刻（断网期间也能完成已受理动作）。
    if (clock && durationMs > 0) {
      const target = clockTarget != null ? clockTarget : acceptedTime + durationMs;
      clock(target);
    }

    // 从事件流确认 applied/restored/interrupted。
    const deadline = Date.now() + maxPollMs;
    let appliedEvent = null;
    while (Date.now() <= deadline) {
      const { events: evs } = await events(Math.max(0, acceptedSeq - (response.status === 200 ? 0 : 0)));
      appliedEvent = evs.find((e) => e.id === id && (e.status === 'applied' || e.status === 'restored' || e.status === 'interrupted'));
      if (appliedEvent) break;
      if (!clock) await sleep(40);
      else break; // 时钟已驱动，事件应立即落账
    }
    const state = await getState().catch(() => null);
    const confirmed = !!appliedEvent && (appliedEvent.status === 'applied' || appliedEvent.status === 'restored')
      && (state?.state == null || state.state === spec.state);
    return {
      ok: true,
      confirmed,
      id, key,
      boot: accepted.boot ?? boot,
      acceptedAtMs: acceptedTime,
      durationMs,
      appliedAtMs: appliedEvent?.time ?? null,
      eventStatus: appliedEvent?.status ?? null,
      event: appliedEvent ?? accepted,
      state: state?.state ?? spec.state,
      reachable: state?.reachable ?? true,
    };
  }

  return { getState, events, postCommand, deliver };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tickClock(clock, target, step) {
  clock(target + step);
}
