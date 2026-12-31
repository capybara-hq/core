import {
  type DialInKernelFrame,
  type MachineConsent,
  offersLocalObservationV1,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { CallbackQueue, HELLO_TIMEOUT_MS } from "../callback-limits.js";
import type { DialInServing, DialInUnavailable } from "../handlers.js";
import { type ConnectedCallbacks, isolatedConnections } from "../isolated-connections.js";
import {
  deviceLeaseKey,
  deviceReqTopic,
  deviceRevokedTopic,
  deviceStreamCheckTopic,
  deviceTakeoverTopic,
} from "../keys.js";
import type { MachineRevokedMessage } from "../machines.js";
import { leaseDigest } from "../relay.js";
import { publishRestartTransport } from "../restart-transport.js";
import { CLAIM_RETRY_MS, CLAIM_TIMEOUT_MS, closeReason, DEVICE_CLOSE, errMsg } from "./protocol.js";
import { captureRestartOffer } from "./restart-binding.js";
import { captureSessionReadOffer } from "./session-read-binding.js";
import { reconcileEnrollmentDebt, runLegacySettlement } from "./settlement.js";
import type { ConnectionContext, HelloFrame } from "./types.js";

async function subscribeHoldingTopics(conn: ConnectionContext, env: string): Promise<void> {
  await conn.subscribe(deviceStreamCheckTopic(env), () => conn.streams.checkAll());
  await conn.subscribe(deviceReqTopic(env), () => conn.drain());
  await conn.subscribe(deviceRevokedTopic(env), (p) => {
    const message = p as Partial<MachineRevokedMessage> | null;
    if (message?.machineId !== conn.identity.machineId) return;
    // the device signed in from another machine: replaced (the program exits as replaced)
    if (message.reason === "replaced") {
      conn.closeReason = "replaced";
      conn.chain = conn.chain.then(() =>
        conn.close(DEVICE_CLOSE.replaced, "the device signed in from another machine"),
      );
      return;
    }
    const deleted = message.reason === "deleted";
    conn.closeReason = deleted ? "deleted" : "revoked";
    // one more drain first: a stop frame whose nudge was lost still goes out before the close
    conn.drain();
    conn.chain = conn.chain.then(() =>
      conn.close(
        DEVICE_CLOSE.revoked,
        deleted ? "the device was deleted" : "the machine was disconnected",
      ),
    );
  });
}

/**
 * Claims the device's lease; true when this connection holds it. The newest connection
 * wins (ruling R21): when another connection holds the lease, a takeover is published (the
 * holder yields to any takeover) and the lease retried every {@link CLAIM_RETRY_MS} for
 * {@link CLAIM_TIMEOUT_MS}, then 4409 (the program reconnects). A claimer never yields.
 */
async function claimDeviceLease(conn: ConnectionContext): Promise<boolean> {
  const env = conn.deviceId;
  try {
    // subscribed before claiming, so a takeover right after the claim is not missed
    await conn.subscribe(deviceTakeoverTopic(env), (p) => {
      const token = (p as { token?: unknown } | null)?.token;
      if (conn.state === "holding" && token !== conn.token) {
        conn.closeReason = "replaced";
        conn.close(DEVICE_CLOSE.replaced, "replaced by a newer connection");
      }
    });
    if (conn.state !== "claiming") return false;
    const ttl = conn.gw.leaseTtlMs();
    let lease = await conn.gw.locks.hold(deviceLeaseKey(env), conn.token, ttl);
    if (!lease) {
      await conn.gw.bus.publish(deviceTakeoverTopic(env), { token: conn.token });
      const until = Date.now() + CLAIM_TIMEOUT_MS;
      while (!lease && conn.state === "claiming" && Date.now() < until) {
        await new Promise((r) => setTimeout(r, CLAIM_RETRY_MS));
        if (conn.state !== "claiming") break;
        lease = await conn.gw.locks.hold(deviceLeaseKey(env), conn.token, ttl);
      }
    }
    if (conn.state !== "claiming") {
      // closed while claiming (replaced, revoked, shutdown, the machine left)
      await lease?.release();
      return false;
    }
    if (!lease) {
      conn.close(DEVICE_CLOSE.claimTimeout, "the device is held by another connection");
      return false;
    }
    conn.lease = lease;
    conn.state = "holding";
    const onLost = () => conn.close(DEVICE_CLOSE.leaseLost, "lease lost");
    if (lease.lost.aborted) {
      onLost();
      return false;
    }
    lease.lost.addEventListener("abort", onLost, { once: true });
    await subscribeHoldingTopics(conn, env);
    return conn.state === "holding";
  } catch (e) {
    conn.gw.log.warn("could not claim a device connection", {
      deviceId: env,
      error: errMsg(e),
    });
    conn.close(DEVICE_CLOSE.internal, "internal error");
    return false;
  }
}

async function bindIsolatedProvider(
  conn: ConnectionContext,
  original: DialInServing,
): Promise<DialInServing | undefined> {
  const bind = isolatedConnections.get(original.handler);
  if (!bind) return original;
  try {
    conn.isolated = await bind({
      protocol: original.protocol,
      orgId: conn.identity.orgId,
      deviceId: conn.deviceId,
      maxFrameBytes: conn.effectiveCap ?? 0,
      signal: conn.ended.signal,
      connection: {
        machineId: conn.identity.machineId,
        connectionId: conn.connectionId,
        leaseGeneration: leaseDigest(conn.token),
      },
      current: () =>
        conn.inOrg(async () => {
          const now = await conn.gw.handlers.forDevice(conn.deviceId);
          return (
            !("unavailable" in now) &&
            now.handler === original.handler &&
            now.plugin === original.plugin &&
            conn.current(true)
          );
        }),
      ready: () => conn.serving,
      pendingConsent: () => conn.callbackQueue?.pendingConsent === true,
      deferReport: () => {
        conn.deferredReports++;
      },
      ownsLease: () => conn.ownsLease(),
      released: async () =>
        conn.ended.signal.aborted &&
        (await conn.gw.redis.get(deviceLeaseKey(conn.deviceId))) !== conn.token,
      fence: (uncertain) => {
        if (uncertain) void conn.close(1013, "provider unavailable");
        else
          void conn
            .inOrg(async () => {
              // A retired revision need not mean the provider was switched off.
              if (
                await conn.gw.handlers
                  .switchedOff(conn.identity.orgId, conn.provider)
                  .catch(() => false)
              )
                await conn.closeProviderOff();
              else await conn.close(1013, "provider retired");
            })
            .catch(() => conn.close(1013, "provider unavailable"));
      },
    });
    const callbacks = conn.isolated;
    const queue = new CallbackQueue(
      conn.gw.callbackBytes,
      (text, recorded) => conn.inOrg(() => conn.deliverCallback(text, recorded)),
      (code) => {
        void conn.close(code, "provider callback capacity");
      },
      () =>
        conn.gw.log.warn("device service event deferred until retransmission", {
          deviceId: conn.deviceId,
        }),
      async () => {
        await conn.handled;
        await callbacks.resume();
      },
    );
    if (conn.ended.signal.aborted) {
      queue.dispose();
      return undefined;
    }
    conn.callbackQueue = queue;
    return { ...original, handler: conn.isolated.handler };
  } catch {
    await conn.close(1013, "provider unavailable");
    return undefined;
  }
}

/** The provider's answer to the hello body; a throw or the timeout is a refusal. */
async function askProviderHello(
  conn: ConnectionContext,
  serving: DialInServing,
  body: unknown,
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  // abort-any(short): roots are this connection's signal and a 10 s timeout
  const signal = AbortSignal.any([conn.ended.signal, AbortSignal.timeout(HELLO_TIMEOUT_MS)]);
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = conn.inOrg(() =>
      serving.handler.onHello(conn.deviceId, body, signal, conn.info()),
    );
    const r = await Promise.race([
      answer,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the provider did not answer the hello in time")),
          HELLO_TIMEOUT_MS,
        );
      }),
    ]);
    if (r?.ok === true) return { ok: true };
    if (r?.ok === false && typeof r.code === "string")
      return { ok: false, code: r.code, message: String(r.message ?? "") };
    return { ok: false, code: "provider.invalid_answer", message: "no valid answer" };
  } catch (e) {
    conn.gw.log.warn("device provider failed a hello", {
      deviceId: conn.deviceId,
      plugin: serving.plugin,
      error: errMsg(e),
    });
    return { ok: false, code: "provider.failed", message: "the provider failed the hello" };
  } finally {
    clearTimeout(timer);
  }
}

async function retryHelloReport(
  conn: ConnectionContext,
  callbacks: ConnectedCallbacks,
): Promise<"redeliver" | undefined> {
  if (!conn.serving) return;
  const generation = callbacks.pauseGeneration();
  const deferred = conn.deferredReports;
  try {
    await callbacks.refreshReport();
  } catch {
    if (!conn.serving) return;
    if (generation !== callbacks.pauseGeneration() || deferred !== conn.deferredReports)
      return "redeliver";
    await conn.close(1013, "provider report unavailable");
  }
}

/** Publishes the capacity, sends `ready` and drains what was queued meanwhile. */
async function sendReadyFrame(
  conn: ConnectionContext,
  observe: boolean,
  restart: ReturnType<typeof captureRestartOffer>,
  reads: ReturnType<typeof captureSessionReadOffer>,
): Promise<void> {
  // the effective capacity: the smaller of the machine's announced limit and the kernel's
  const ready: DialInKernelFrame = {
    type: "ready",
    ...(conn.protocol === DEVICE_DIAL_IN_PROTOCOL && { machineId: conn.identity.machineId }),
    connectionId: conn.connectionId,
    maxFrameBytes: conn.effectiveCap ?? 0,
    ...(conn.binaryStreamData && { binaryStreamData: true as const }),
    ...(observe && { localObservationV1: true as const }),
    ...(restart && { localRestartV1: true as const }),
    ...(reads && { localSessionReadV1: true as const }),
  };
  const raw = JSON.stringify(ready);
  if (conn.effectiveCap === undefined || Buffer.byteLength(raw) > conn.effectiveCap)
    throw new Error("Check frame limits: ready cannot fit");
  // published before ready: a reader that sees the machine ready also finds its capacity
  if (!(await conn.current(true))) throw new Error("Enrollment changed before ready");
  if (conn.isolated && !(await conn.isolated.confirm()))
    throw new Error("Connection changed before ready");
  await conn.publishCapacity();
  if ((restart || reads) && !(await conn.ownsLease()))
    throw new Error("Connection changed before ready");
  if (conn.state !== "holding") return;
  conn.gw.log.info("device connected", {
    deviceId: conn.deviceId,
    machineId: conn.identity.machineId,
  });
  conn.socket.send(raw);
  conn.ready = true;
  // Only a capability explicitly sent in this ready can create a channel.
  conn.sessionReads = reads?.(ready);
  conn.restart = restart?.(ready);
  if (conn.restart) {
    // A failed hint does not disable ordinary service. The next ping refreshes it.
    void publishRestartTransport(conn).catch(() => {});
    conn.gw.resumeRestart(conn.restart);
  }
  if (observe) conn.startObservations(conn.effectiveCap);
  // what was queued while nobody held the machine
  conn.drain();
}

async function recordHelloConnect(
  conn: ConnectionContext,
  hello: HelloFrame,
  consent: MachineConsent | undefined,
): Promise<{ ok: false } | { ok: true; canSettleDebt: boolean }> {
  let canSettleDebt = false;
  try {
    if (!(await runLegacySettlement(conn, hello.program.bootId))) {
      await conn.close(DEVICE_CLOSE.internal, "Legacy settlement unconfirmed; reconnect");
      return { ok: false };
    }
    await conn.whileHolding(async () => {
      canSettleDebt = await conn.gw.machines.recordConnect(
        conn.identity.machineId,
        { ...hello.program, runId: hello.programRunId },
        consent,
      );
    });
    return { ok: true, canSettleDebt };
  } catch (e) {
    conn.gw.log.warn("could not record a device connection", {
      deviceId: conn.deviceId,
      error: errMsg(e),
    });
    await conn.close(DEVICE_CLOSE.internal, "internal error");
    return { ok: false };
  }
}

async function resolveServingProvider(conn: ConnectionContext): Promise<DialInServing | undefined> {
  let serving: DialInServing | DialInUnavailable;
  try {
    serving = await conn.gw.handlers.forDevice(conn.deviceId);
  } catch (e) {
    conn.gw.log.warn("could not read a device's dial-in provider", {
      deviceId: conn.deviceId,
      error: errMsg(e),
    });
    await conn.close(DEVICE_CLOSE.internal, "internal error");
    return undefined;
  }
  if ("unavailable" in serving && serving.unavailable === "off") {
    await conn.closeProviderOff();
    return undefined;
  }
  if ("unavailable" in serving || serving.protocol !== conn.protocol) {
    await conn.close(DEVICE_CLOSE.protocol, "the device's provider is unavailable");
    return undefined;
  }
  return bindIsolatedProvider(conn, serving);
}

async function finishWelcome(
  conn: ConnectionContext,
  hello: HelloFrame,
  consent: MachineConsent | undefined,
  canSettleDebt: boolean,
  observe: boolean,
  restart: ReturnType<typeof captureRestartOffer>,
  reads: ReturnType<typeof captureSessionReadOffer>,
): Promise<void> {
  try {
    if (canSettleDebt) await reconcileEnrollmentDebt(conn, hello.program);
    if (conn.state !== "holding") return;
    // A clean connection should never enter device-wide drain for a later single stop.
    await conn.current(false);
    await sendReadyFrame(conn, observe, restart, reads);
    const callbacks = conn.isolated;
    if (conn.serving && callbacks && conn.deferredReports > 0) {
      conn.callbackQueue?.queueHelloReport(() =>
        conn.inOrg(() => retryHelloReport(conn, callbacks)),
      );
    }
    if (conn.serving)
      await conn.whileHolding(() =>
        conn.gw.machines.oweConnectedStops(conn.identity, conn.connectionId),
      );
    // Only now can a worker reach the provider and this socket. Pending
    // reductions continue to fence work in dispatchGeneration until acknowledged.
    if (consent && conn.serving)
      await conn.whileHolding(() =>
        conn.gw.machines.oweConnectedReductions(conn.identity, consent.epoch, conn.connectionId),
      );
    // the device's settings follow the ready (best effort: a machine that misses them gets them
    // with its next hello)
    void conn
      .inOrg(() => conn.gw.settings.sendCurrent(conn.identity.orgId, conn.deviceId, conn.protocol))
      .catch((e: unknown) =>
        conn.gw.log.warn("could not send a device its settings", {
          deviceId: conn.deviceId,
          error: errMsg(e),
        }),
      );
  } catch (e) {
    conn.gw.log.warn("could not open a device connection", {
      deviceId: conn.deviceId,
      error: errMsg(e),
    });
    await conn.close(DEVICE_CLOSE.internal, "internal error");
  }
}

/**
 * The accepted hello: claims the lease, records the program facts and the machine's consent,
 * then asks the provider (`onHello`, within {@link HELLO_TIMEOUT_MS}); only an accepted hello
 * gets `ready`. A refusal, a failure or the timeout releases the lease and closes 4400 with the
 * provider's code. A consent the kernel could not record closes the connection (1011): the
 * machine connects again and reports it again, so no admission reads a consent it replaced.
 */
export async function runWelcome(
  conn: ConnectionContext,
  hello: HelloFrame,
  consent: MachineConsent | undefined,
): Promise<void> {
  if (!(await claimDeviceLease(conn))) return;
  const offer = captureRestartOffer(conn, hello);
  const reads = captureSessionReadOffer(conn, hello);
  const pin = hello.program.debtCommitment;
  const returning =
    offer &&
    pin &&
    (await conn.gw.hasRestartPin(conn.identity, pin).catch(() => {
      // No recovery channel without a prior pin. Ordinary enrollment checks still run.
      conn.gw.log.warn("Restart enrollment lookup unavailable");
      return false;
    }));
  if (conn.state !== "holding") return;
  const recorded = await recordHelloConnect(conn, hello, consent);
  if (!recorded.ok) return;
  if (conn.state !== "holding") return;
  if (!(await conn.current(true))) {
    await conn.close(DEVICE_CLOSE.internal, "Enrollment changed");
    return;
  }
  const serving = await resolveServingProvider(conn);
  if (!serving) return;
  // Capture the original transport offer before the provider normalizes hello features.
  const observe =
    serving.plugin === conn.provider && offersLocalObservationV1(conn.provider, hello);
  const restart =
    returning && recorded.canSettleDebt && serving.plugin === conn.provider ? offer : undefined;
  const verdict = await askProviderHello(conn, serving, hello.body);
  if (conn.state !== "holding") return;
  if (!verdict.ok) {
    conn.gw.log.info("device provider refused a hello", {
      deviceId: conn.deviceId,
      plugin: serving.plugin,
      code: verdict.code,
    });
    await conn.close(DEVICE_CLOSE.protocol, closeReason(`${verdict.code}: ${verdict.message}`));
    return;
  }
  conn.accepted = serving;
  await finishWelcome(
    conn,
    hello,
    consent,
    recorded.canSettleDebt,
    observe,
    restart,
    serving.plugin === conn.provider && serving.protocol === conn.protocol ? reads : undefined,
  );
}
