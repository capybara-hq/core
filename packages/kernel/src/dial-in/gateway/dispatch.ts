import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  cleanupBody,
  type RequestFrame,
  storedResult,
  TRANSPORT_BOUND_MS,
  timedBody,
  timedFrame,
  transitClock,
  wireFrameOf,
} from "../envelope.js";
import { ACCEPT, PUT_BACK, TAKE } from "../gateway-scripts.js";
import {
  DEVICE_TAKEN_PREFIX,
  deviceReqKey,
  deviceResKey,
  deviceResTopic,
  deviceTakenKey,
} from "../keys.js";
import { LIST_TTL_MARGIN_MS } from "../relay.js";
import { takeIsolatedItem } from "./isolated-relay.js";
import { DEVICE_CLOSE, errMsg, probeKey } from "./protocol.js";
import type { ConnectionContext } from "./types.js";

/**
 * Stores one result and announces it (the relay's wire, envelope.ts), only for a request taken
 * for this device (ruling R20); anything else is dropped. `notSent`: the gateway's own refusal
 * of a request it never sent (never a machine's frame).
 */
export async function storeDeviceResult(
  conn: ConnectionContext,
  res: { id: string; body?: unknown },
  notSent?: string,
): Promise<void> {
  if (conn.effectiveCap === undefined) return;
  try {
    const tagged = storedResult(
      res,
      { connectionId: conn.connectionId, maxFrameBytes: conn.effectiveCap },
      notSent,
    );
    const stored = await conn.gw.redis.eval(
      ACCEPT,
      2,
      deviceTakenKey(res.id),
      deviceResKey(res.id),
      conn.deviceId,
      JSON.stringify(tagged),
    );
    if (Number(stored) !== 1) {
      conn.gw.log.warn("dropping a device result for a request not taken for its device", {
        deviceId: conn.deviceId,
      });
      return;
    }
    await conn.gw.bus.publish(deviceResTopic(res.id), tagged);
  } catch (e) {
    conn.gw.log.warn("could not store a device result", {
      deviceId: conn.deviceId,
      error: errMsg(e),
    });
  }
}

/** A delayed pong must never hold up the stop and cancellation lane. */
function probeTimedRequest(
  conn: ConnectionContext,
  req: RequestFrame,
  queuedAt: number | undefined,
  cap: number,
): void {
  const { id } = req;
  const payload = probeKey(id);
  const key = payload.toString("hex");
  const start = performance.now();
  const wall = Date.now();
  const refuse = () =>
    conn.store({ id }, "Unable to establish a fresh service network lease; retry");
  if (queuedAt === undefined || conn.probes.size >= 32 || conn.probes.has(key) || !conn.serving) {
    void refuse();
    return;
  }
  const finish = () => {
    clearTimeout(timer);
    conn.probes.delete(key);
  };
  const cancel = () => {
    finish();
    void refuse();
  };
  const timer = setTimeout(cancel, TRANSPORT_BOUND_MS);
  let consumed = false;
  const dispatch = async () => {
    try {
      const clock = await transitClock(() => conn.gw.redis.time());
      const current = await conn.current(false, req.body);
      if (!conn.probes.has(key)) return;
      const now = Date.now();
      const elapsed = performance.now() - start;
      if (
        !current ||
        elapsed > TRANSPORT_BOUND_MS ||
        now - wall > TRANSPORT_BOUND_MS ||
        now < wall ||
        Math.abs(now - wall - elapsed) > 100 ||
        conn.gw.maxFrameBytes() < cap
      )
        return cancel();
      const text = JSON.stringify(timedFrame(req, queuedAt, clock("end")));
      if (Buffer.byteLength(text) > cap) return cancel();
      finish();
      conn.socket.send(text);
    } catch {
      if (conn.probes.has(key)) cancel();
      else conn.close(DEVICE_CLOSE.internal, "Request delivery failed");
    }
  };
  conn.probes.set(key, {
    cancel,
    pong: () => {
      if (consumed) return;
      consumed = true;
      void conn.inOrg(dispatch);
    },
  });
  try {
    conn.socket.ping(payload);
  } catch {
    cancel();
  }
}

async function dispatchQueuedFrame(
  conn: ConnectionContext,
  key: string,
  raw: string,
  cap: number,
): Promise<boolean> {
  // a request goes out only on the connection it was fenced to, a stop only to its machine,
  // without the kernel-internal fields (envelope.ts)
  const decision = wireFrameOf(raw, {
    connectionId: conn.connectionId,
    maxFrameBytes: cap,
    machineId: conn.identity.machineId,
  });
  if ("drop" in decision) {
    conn.gw.log.warn(`dropping ${decision.drop}`, { deviceId: conn.deviceId });
    return true;
  }
  if ("refuse" in decision) {
    await conn.store({ id: decision.id }, decision.refuse);
    return true;
  }
  const { send, text } = decision;
  if (send.type === "cancel") conn.probes.get(probeKey(send.id).toString("hex"))?.cancel();
  if (send.type === "req" && conn.protocol === DEVICE_DIAL_IN_PROTOCOL && timedBody(send.body)) {
    probeTimedRequest(conn, send, decision.queuedAt, cap);
    return true;
  }
  if (
    send.type === "req" &&
    !(await conn.current(cleanupBody(send.body), send.body).catch(() => false))
  ) {
    await conn.store({ id: send.id }, "Machine is not ready for this request");
    return true;
  }
  const ttlMs =
    conn.gw.graceMs() + (send.type === "req" ? send.deadlineMs : 0) + LIST_TTL_MARGIN_MS;
  if (conn.state !== "holding" || conn.socket.readyState !== conn.socket.OPEN) {
    // closed while popping: back to the head of the list for the next connection
    await conn.gw.redis.eval(PUT_BACK, 1, key, raw, String(ttlMs));
    return false;
  }
  if (send.type === "req" && Buffer.byteLength(text) > cap) {
    await conn.store(
      { id: send.id },
      `The request is larger than the connection's frame limit of ${cap} bytes`,
    );
    return true;
  }
  conn.socket.send(text);
  return true;
}

export async function drainRequestQueue(conn: ConnectionContext): Promise<void> {
  const key = deviceReqKey(conn.deviceId);
  while (conn.state === "holding" && conn.ready && conn.effectiveCap !== undefined) {
    const cap = conn.effectiveCap;
    if (conn.gw.maxFrameBytes() < cap) {
      await conn.close(DEVICE_CLOSE.protocol, "Frame capacity changed; reconnect");
      return;
    }
    // The pop is atomic. Check current authority and the lease again before dispatch.
    const raw = (await conn.gw.redis.eval(
      TAKE,
      1,
      key,
      DEVICE_TAKEN_PREFIX,
      conn.deviceId,
      String(conn.gw.graceMs()),
      String(LIST_TTL_MARGIN_MS),
    )) as string | null;
    if (raw === null) {
      if (conn.fixture && (await takeIsolatedItem(conn, cap))) continue;
      return;
    }
    if (!(await dispatchQueuedFrame(conn, key, raw, cap))) return;
  }
}
