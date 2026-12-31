import {
  type DialInKernelFrame,
  type DialInMachineFrame,
  decodeDialInStreamData,
  LOCAL_OBSERVATION_TAG,
  type MachineConsent,
  parseDialInMachineFrame,
  type ServiceNetworkAccess,
} from "@capybara-hq/plugin-sdk";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  type DeviceBodies,
  parseDeviceFrame,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { MAX_EVENTS_IN_FLIGHT } from "../callback-limits.js";
import { isolatedConnections } from "../isolated-connections.js";
import { isStreamFrame } from "../streams.js";
import { handleIsolatedReply } from "./isolated-relay.js";
import {
  DEVICE_CLOSE,
  errMsg,
  helloConsent,
  isMachineSecurityEvent,
  isServiceEvent,
  MAX_ACCESS_IN_FLIGHT,
  rawDataToBuffer,
  withinDeviceLimit,
} from "./protocol.js";
import { routeRestartReply } from "./restart-ingress.js";
import type { ConnectionContext, HelloFrame } from "./types.js";

/**
 * Binary activities and streams negotiate independently. Only stream data reaches the
 * socket stream table. The observation lane charges malformed frames before decoding.
 */
export async function handleBinaryFrame(
  conn: ConnectionContext,
  data: Buffer | ArrayBuffer | Buffer[],
): Promise<void> {
  const bytes = rawDataToBuffer(data);
  if (conn.ready && conn.observations && bytes[0] === LOCAL_OBSERVATION_TAG) {
    // A full or disabled observation lane cannot disrupt requests, stops or streams.
    conn.observations.offer(bytes);
    return;
  }
  if (!conn.ready || !conn.binaryStreamData) {
    conn.close(DEVICE_CLOSE.protocol, "frames are JSON text");
    return;
  }
  let decoded: { streamId: string; data: Uint8Array };
  try {
    if (conn.effectiveCap === undefined || bytes.byteLength > conn.effectiveCap)
      throw new Error(`frame exceeds ${conn.effectiveCap ?? 0} bytes`);
    // like a JSON frame: a capacity lowered since the hello ends the connection
    if (conn.gw.maxFrameBytes() < conn.effectiveCap)
      throw new Error("Frame capacity changed; reconnect");
    decoded = decodeDialInStreamData(
      new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    );
  } catch (e) {
    conn.gw.log.warn("device sent an invalid frame", {
      deviceId: conn.deviceId,
      error: errMsg(e),
    });
    conn.close(DEVICE_CLOSE.protocol, "invalid frame");
    return;
  }
  conn.streams.onData(decoded.streamId, decoded.data);
}

/** A retry can earn the same receipt if delivery failed after the ledger commit. */
async function recordNetworkAccess(
  conn: ConnectionContext,
  event: ServiceNetworkAccess,
): Promise<void> {
  if (!conn.serving) return;
  try {
    // Separate from consent reports. Allow one retry per operation at the ledger cap.
    if (!(await withinDeviceLimit(conn.gw.redis, "network-access", conn.deviceId, 4096))) return;
    if (!(await conn.current(true))) return;
    const committed = await conn.gw.networks.access(conn.identity, event);
    if (!committed || !(await conn.current(true))) return;
    const ack = JSON.stringify({
      ...event,
      type: "service.network.access.ack",
    } satisfies DialInKernelFrame);
    if (Buffer.byteLength(ack) <= Math.min(conn.effectiveCap ?? 0, conn.gw.maxFrameBytes()))
      conn.socket.send(ack);
  } catch {
    // Do not log untrusted device fields or database errors containing audit payloads.
    await conn.close(DEVICE_CLOSE.internal, "network observation unavailable");
  }
}

async function recordSecurityEvent(
  conn: ConnectionContext,
  event: DeviceBodies["event"],
): Promise<boolean> {
  try {
    if (!(await withinDeviceLimit(conn.gw.redis, "report", conn.deviceId, 10))) {
      await conn.close(DEVICE_CLOSE.protocol, "too many device reports");
      return false;
    }
    await conn.whileHolding(async () => {
      if (event.type === "containment") {
        if (!conn.programRunId) throw new Error("Missing program identity");
        await conn.gw.machines.reportProcessGroup(conn.identity, conn.programRunId);
      }
      if (event.type === "consent")
        await conn.gw.consents.record(conn.identity.machineId, event.consent);
    });
    return true;
  } catch (e) {
    conn.gw.log.warn("could not record a device's security event", {
      deviceId: conn.deviceId,
      error: errMsg(e),
    });
    await conn.close(DEVICE_CLOSE.internal, "internal error");
    return false;
  }
}

/**
 * Hands one event body to the provider that accepted the hello (dropped otherwise). A consent
 * report is recorded first ({@link MachineConsents.record}), then forwarded; one the kernel
 * could not record closes the connection (1011) and is not forwarded.
 */
export async function dispatchProviderEvent(
  conn: ConnectionContext,
  body: unknown,
  event: DeviceBodies["event"] | undefined,
  recorded = false,
): Promise<undefined | "redeliver"> {
  const generation = conn.isolated?.pauseGeneration();
  const deferred = conn.deferredReports;
  if (!recorded && event !== undefined && conn.state === "holding") {
    if (!(await recordSecurityEvent(conn, event))) return;
  }
  if (event?.type === "containment") return;
  if (conn.state === "closed") return;
  const lost = async (isolated = !!conn.isolated): Promise<undefined> => {
    if (isolated && !(event === undefined && isServiceEvent(body)))
      await conn.close(1013, "provider callback unavailable");
  };
  try {
    if (conn.accepted === undefined || !(await conn.current(false))) return lost();
    // read again: a provider switched off (or replaced) since the hello gets no more frames; one
    // switched off closes the machine (a backstop for a lost switch-off notice)
    const serving = await conn.gw.handlers.forDevice(conn.deviceId);
    if ("unavailable" in serving && serving.unavailable === "off") {
      await conn.closeProviderOff();
      return;
    }
    if ("unavailable" in serving) return lost();
    if (!conn.isolated && isolatedConnections.has(serving.handler)) return lost(true);
    if (serving.plugin !== conn.accepted.plugin) return lost();
    const handler = conn.isolated?.handler ?? serving.handler;
    if (!handler.onFrame) return lost();
    await handler.onFrame(conn.deviceId, body, conn.info());
  } catch (e) {
    // Only host observations can request redelivery: the grant check
    // failed or a lifecycle writer blocked the connection report.
    if (
      event?.type === "consent" &&
      conn.isolated &&
      (generation !== conn.isolated.pauseGeneration() || deferred !== conn.deferredReports)
    )
      return "redeliver";
    await lost();
    conn.gw.log.warn("device provider failed a frame", {
      deviceId: conn.deviceId,
      error: errMsg(e),
    });
  }
}

async function handleHelloFrame(
  conn: ConnectionContext,
  frame: HelloFrame,
  text: string,
): Promise<void> {
  if (conn.state !== "hello") {
    conn.close(DEVICE_CLOSE.protocol, "hello sent twice");
    return;
  }
  if (frame.protocol !== conn.protocol) {
    conn.close(DEVICE_CLOSE.protocol, `unsupported protocol; expected ${conn.protocol}`);
    return;
  }
  // the machine's announced limit never raises the kernel's own
  conn.effectiveCap = Math.min(frame.transport.maxFrameBytes, conn.gw.maxFrameBytes());
  conn.binaryStreamData = frame.transport.binaryStreamData === true;
  if (conn.effectiveCap < 1024 || Buffer.byteLength(text) > conn.effectiveCap) {
    conn.close(DEVICE_CLOSE.protocol, "Check frame limits: hello cannot fit");
    return;
  }
  let consent: MachineConsent | undefined;
  try {
    consent = helloConsent(conn.protocol, frame.body);
    if (conn.protocol === DEVICE_DIAL_IN_PROTOCOL) {
      parseDeviceFrame(frame.body, "hello");
    } else if (
      frame.program.debtCommitment !== undefined ||
      frame.program.debtOrigins !== undefined
    ) {
      throw new Error("Settlement requires protocol 10");
    }
  } catch (e) {
    conn.gw.log.warn("device sent an invalid hello", {
      deviceId: conn.deviceId,
      error: errMsg(e),
    });
    conn.close(DEVICE_CLOSE.protocol, "invalid hello");
    return;
  }
  clearTimeout(conn.helloTimer);
  conn.programRunId = frame.programRunId;
  conn.helloEpoch = consent?.epoch;
  conn.state = "claiming";
  // set before the first await: an event that follows is handled after the hello
  conn.handled = conn.welcome(frame, consent);
  await conn.handled;
}

function parseSecurityEvent(
  conn: ConnectionContext,
  body: unknown,
  text: string,
): { ok: true; event: DeviceBodies["event"] | undefined } | { ok: false } {
  if (!isMachineSecurityEvent(body)) return { ok: true, event: undefined };
  try {
    const event = parseDeviceFrame(body, "event");
    if (event.type === "containment" && conn.protocol !== DEVICE_DIAL_IN_PROTOCOL)
      throw new Error("Unexpected containment report");
    if (
      event.type === "service.network.access" &&
      (conn.protocol !== DEVICE_DIAL_IN_PROTOCOL || Buffer.byteLength(text) > 2048)
    )
      throw new Error("Invalid access report envelope");
    return { ok: true, event };
  } catch (e) {
    conn.gw.log.warn("device sent an invalid security event", {
      deviceId: conn.deviceId,
      error: errMsg(e),
    });
    conn.close(DEVICE_CLOSE.protocol, "invalid security event");
    return { ok: false };
  }
}

function enqueueEventFrame(
  conn: ConnectionContext,
  body: unknown,
  event: DeviceBodies["event"] | undefined,
  text: string,
): Promise<void> | undefined {
  if (event?.type === "service.network.access") {
    // Validate even when full. A blocked ledger must not consume the control queue.
    if (conn.accessInFlight >= MAX_ACCESS_IN_FLIGHT) return;
    const report = event;
    conn.accessInFlight++;
    conn.accessWrites = conn.accessWrites
      .then(() => recordNetworkAccess(conn, report))
      .finally(() => {
        conn.accessInFlight--;
      });
    return conn.accessWrites;
  }
  if (conn.isolated) {
    const replay = event === undefined && isServiceEvent(body);
    if (replay && conn.isolated.paused()) return;
    const consent = event?.type === "consent";
    if (!conn.callbackQueue) return conn.close(1013, "provider callback unavailable");
    conn.callbackQueue.push(
      consent ? JSON.stringify({ type: "event", body: event }) : text,
      replay,
      consent,
    );
    return;
  }
  if (conn.eventsInFlight >= MAX_EVENTS_IN_FLIGHT) {
    if (isServiceEvent(body)) {
      // the device keeps it until acknowledged and sends it again: dropping loses nothing
      if (!conn.serviceEventDropWarned) {
        conn.serviceEventDropWarned = true;
        conn.gw.log.warn("device sent more host service events than its provider handles", {
          deviceId: conn.deviceId,
        });
      }
      return;
    }
    conn.gw.log.warn("device sent more events than its provider handles", {
      deviceId: conn.deviceId,
    });
    conn.close(DEVICE_CLOSE.protocol, "too many events in flight; slow down and reconnect");
    return;
  }
  conn.eventsInFlight++;
  // after the hello and the earlier events, in the order they came
  conn.handled = conn.handled
    .then(async () => {
      await dispatchProviderEvent(conn, body, event);
    })
    .finally(() => {
      conn.eventsInFlight--;
    });
  return conn.handled;
}

async function handleEventFrame(
  conn: ConnectionContext,
  body: unknown,
  text: string,
): Promise<void> {
  if (conn.state === "hello" || (!conn.ready && conn.protocol === DEVICE_DIAL_IN_PROTOCOL)) {
    conn.close(DEVICE_CLOSE.protocol, "hello expected");
    return;
  }
  // Validate security reports before recording or forwarding them.
  const parsed = parseSecurityEvent(conn, body, text);
  if (!parsed.ok) return;
  const pending = enqueueEventFrame(conn, body, parsed.event, text);
  if (pending) await pending;
}

async function handlePostReadyFrame(
  conn: ConnectionContext,
  frame: Exclude<DialInMachineFrame, { type: "debt.settled" | "settled" | "hello" | "event" }>,
): Promise<void> {
  if (conn.state === "hello" || !conn.ready) {
    conn.close(DEVICE_CLOSE.protocol, "hello expected");
    return;
  }
  if (frame.type === "local-session-read") {
    if (conn.sessionReads && frame.body.kind === "ready") {
      conn.sessionReads.register(frame.body);
      return;
    }
    if (frame.body.kind !== "ready" && conn.sessionReads?.receive(frame.body)) return;
    await conn.close(DEVICE_CLOSE.protocol, "Unexpected session read frame");
    return;
  }
  // stream frames go to this socket's stream table, never through shared state
  if (isStreamFrame(frame)) {
    conn.streams.onFrame(frame);
    return;
  }
  // results are stored in any state after ready: the program sends those it kept while
  // disconnected right after its ready
  if (conn.fixture && (await handleIsolatedReply(conn, frame))) return;
  await conn.store(frame);
}

export async function handleTextFrame(conn: ConnectionContext, text: string): Promise<void> {
  if (conn.isolated && Buffer.byteLength(text) > (conn.effectiveCap ?? conn.gw.maxFrameBytes())) {
    await conn.close(1009, "frame too large");
    return;
  }
  let frame: DialInMachineFrame;
  try {
    // the envelope only (the body is the provider's), bounded by the negotiated capacity once
    // the hello set it, by the kernel's own limit before
    frame = parseDialInMachineFrame(text, conn.effectiveCap ?? conn.gw.maxFrameBytes());
    if (conn.effectiveCap !== undefined && conn.gw.maxFrameBytes() < conn.effectiveCap)
      throw new Error("Frame capacity changed; reconnect");
  } catch {
    const reply = routeRestartReply(conn, text);
    if (reply) return reply;
    conn.gw.log.warn("device sent an invalid frame", { deviceId: conn.deviceId });
    conn.close(DEVICE_CLOSE.protocol, "invalid frame");
    return;
  }
  if (frame.type === "debt.settled") {
    // A late or replayed receipt has no outstanding matching socket attempt.
    if (conn.protocol !== DEVICE_DIAL_IN_PROTOCOL || conn.state === "hello") {
      await conn.close(DEVICE_CLOSE.protocol, "Unexpected debt receipt");
      return;
    }
    conn.debtReceipt?.(frame);
    return;
  }
  if (frame.type === "settled") {
    if (!conn.receipt) {
      await conn.close(DEVICE_CLOSE.protocol, "Unexpected settlement receipt");
      return;
    }
    conn.receipt(frame);
    return;
  }
  if (frame.type === "hello") return handleHelloFrame(conn, frame, text);
  if (frame.type === "event") return handleEventFrame(conn, frame.body, text);
  return handlePostReadyFrame(conn, frame);
}
