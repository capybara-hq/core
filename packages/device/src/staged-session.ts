import {
  type DialInMachineFrame,
  parseDialInKernelFrame,
  type ServiceNetworkAccess,
} from "@capybara-hq/plugin-sdk";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  type DeviceResponse,
  type DeviceResponseBody,
} from "@capybara-hq/plugin-sdk/device-protocol";
import type WebSocket from "ws";
import { currentBootId, isBootUuid } from "./boot-id.js";
import { DeliveryProofs } from "./deadlines.js";
import type { DebtKeys } from "./debt-keys.js";
import type { MacOperationBackend } from "./exec/mac-operation-backend.js";
import type { StagedOwner } from "./server-ops.js";
import type { ServiceEventMessage } from "./services/host-events.js";
import { DialInStreamBridge, isKernelStreamFrame } from "./services/stream-bridge.js";
import type { ServiceSupervisor } from "./services/supervisor.js";
import { ServiceUploads } from "./services/uploads.js";
import { StagedObservation, type StagedObservationBroker } from "./staged-observation.js";
import { StagedRestart } from "./staged-restart.js";
import {
  activeReductions,
  type HandshakeState,
  handleDebtSettle,
  handleLegacySettle,
  handleRequestEnvelope,
  type SessionDispatchContext,
} from "./staged-session/dispatch.js";
import {
  CONNECTION_FENCED,
  createStagedSessionState,
  drainStagedSession,
  holdAnswer,
  MAX_HELD_ANSWERS,
  PROGRAM_RUN_ID,
  type StagedDrainReport,
  type StagedEvent,
  type StagedHello,
  type StagedMachineControl,
  type StagedProgram,
  type StagedSession,
  type StagedSessionCredential,
  type StagedSessionState,
  StagedSessionStates,
  stagedSessionIdentity,
} from "./staged-session/state.js";
import { type SessionReadOptions, StagedSessionRead } from "./staged-session-read.js";
import type { Credential } from "./state.js";

export {
  createStagedSessionState,
  drainStagedSession,
  MAX_HELD_ANSWERS,
  PROGRAM_RUN_ID,
  type StagedDrainReport,
  type StagedEvent,
  type StagedHello,
  type StagedMachineControl,
  type StagedProgram,
  type StagedSession,
  type StagedSessionCredential,
  type StagedSessionState,
  StagedSessionStates,
  stagedSessionIdentity,
};

/**
 * Serves one authenticated socket with the dial-in envelope: sends the hello (protocol
 * `capybara-device/10`, this run's id, the program facts, the credential's frame capacity and the
 * device protocol body), waits for `ready`, then answers each `req` body with a `res` body and
 * honours `cancel` and the kernel's `stop`. Every frame from the kernel is parsed strictly (the
 * envelope, then the request body) and bounded by the connection's capacity (the credential's
 * until `ready`, then the effective one `ready` names), which every frame sent obeys too; a
 * malformed frame closes the socket with 4400.
 *
 * A socket close fences queued launches and aborts in-flight output reads. Running work
 * remains owned, and an answer produced while no socket is ready waits up to the
 * grace for the next ready socket served with the same `state`. A cancel reaches an operation
 * whichever socket it arrives on.
 */
export function serveStagedSession(
  socket: WebSocket,
  report: StagedHello,
  credential: Pick<Credential, "maxFrameBytes">,
  backend: MacOperationBackend,
  /** Required: from {@link StagedSessionStates}, so the grace and the credential are explicit. */
  state: StagedSessionState,
  /** The command log and the list of running operations. */
  owner: StagedOwner,
  /** Serves the machine lifecycle and settings; without it they are unsupported. */
  machine?: StagedMachineControl,
  /**
   * The device's services (browser use spec §5, §6.1): the relay's `service.*` bodies and the
   * dial-in streams to them; without it both are refused.
   */
  services?: ServiceSupervisor,
  proofs = new DeliveryProofs(),
  debtKeys?: DebtKeys,
  observations?: StagedObservationBroker,
  restartPlatform?: NodeJS.Platform,
  sessionReads?: SessionReadOptions,
): StagedSession {
  if (!state || state.discarded)
    throw new Error("Serve the session with the current credential's session state");
  const bootId = report.envelope.program.bootId ?? currentBootId();
  const debt = debtKeys?.open(bootId);
  const cap = credential.maxFrameBytes;
  const launches = new AbortController();
  const uploads = new ServiceUploads(launches.signal);
  // offered unless a kernel already refused the offer (an older kernel: it stays JSON there)
  const offerBinary = !state.binaryStreamDataRefused;
  const hello = {
    type: "hello",
    protocol: DEVICE_DIAL_IN_PROTOCOL,
    programRunId: PROGRAM_RUN_ID,
    program: {
      ...report.envelope.program,
      ...debt?.program,
      // Canonicalize the wire identity only. Local ownership and legacy checks use the OS spelling.
      ...(bootId !== undefined && { bootId: isBootUuid(bootId) ? bootId.toLowerCase() : bootId }),
    },
    // stream data goes binary (no base64) once the kernel's ready agrees
    transport: { maxFrameBytes: cap, ...(offerBinary && { binaryStreamData: true as const }) },
    body: report.body,
  } satisfies DialInMachineFrame;
  const handshake: HandshakeState = { ready: undefined, challenged: false, verified: false };
  const observation = new StagedObservation(
    socket,
    // A missing enrollment session on a real device can mean credentials changed
    // while the report was built. Never reuse the previous socket's machine binding.
    state.draining || (debtKeys && !debt) ? undefined : observations,
    () => state.current === deliverHere && !state.draining && !state.discarded,
    launches.signal,
  );
  const reads = new StagedSessionRead(
    socket,
    debt?.readEnrollment,
    sessionReads,
    () =>
      state.current === deliverHere &&
      state.launches === launches &&
      !state.draining &&
      !state.discarded &&
      !state.settling &&
      activeReductions(state).length === 0,
    launches.signal,
  );
  const restart = new StagedRestart(
    socket,
    debt,
    services,
    restartPlatform,
    launches.signal,
    () => state.current === deliverHere && !state.draining && !state.discarded && !state.settling,
  );
  /** This connection's capacity: the kernel's effective one once ready, the credential's before. */
  const limit = () => handshake.ready?.maxFrameBytes ?? cap;
  /** Sends an event body once the connection is ready; false when it is not or does not fit. */
  const sendEvent = (body: StagedEvent | ServiceNetworkAccess): boolean => {
    if ("type" in body && body.type === "consent") {
      restart.consent(body.consent);
      reads.consent(body.consent);
    }
    if (handshake.ready === undefined || socket.readyState !== socket.OPEN) return false;
    if (
      "type" in body &&
      body.type === "consent" &&
      (!body.consent.hostServices || body.consent.epoch !== report.body.consent.epoch)
    )
      observation.close();
    const raw = JSON.stringify({ type: "event", body });
    if (Buffer.byteLength(raw) > limit()) return false;
    socket.send(raw);
    return true;
  };
  const accessSink = (body: ServiceNetworkAccess) =>
    state.current === deliverHere &&
    report.body.consent.epoch === body.epoch &&
    socket.bufferedAmount < limit() &&
    sendEvent(body);
  const eventSink = (m: ServiceEventMessage) => sendEvent(m);
  const send = (value: unknown) => {
    const raw = JSON.stringify(value);
    if (Buffer.byteLength(raw) > limit())
      throw new Error("Check device and deployment frame limits: control frame cannot fit");
    socket.send(raw);
  };
  const fail = (error: unknown) => socket.close(4400, String(error).slice(0, 100));
  /** The envelope of `res`, or of an error answer when it cannot fit the capacity. */
  const wire = (res: DeviceResponse) => {
    const { type: _type, id, ...body } = res;
    const frame = { type: "res" as const, id, body };
    return Buffer.byteLength(JSON.stringify(frame)) <= limit()
      ? frame
      : {
          type: "res" as const,
          id,
          body: {
            ok: false,
            error: {
              kind: "error",
              message: "Result exceeds negotiated capacity; check frame limits and retry",
            },
          },
        };
  };
  /** `res` itself, or the error answer {@link wire} would send instead. */
  const fit = (res: DeviceResponse): DeviceResponse => {
    const frame = wire(res);
    return { type: "res", id: frame.id, ...(frame.body as DeviceResponseBody) };
  };
  // fitted to this socket's capacity, so a held answer is bounded in bytes as well as in count
  const hold = (res: DeviceResponse) => holdAnswer(state, fit(res));
  const deliverHere = (res: DeviceResponse) => {
    if (handshake.ready === undefined || socket.readyState !== socket.OPEN) {
      hold(res);
      return;
    }
    try {
      send(wire(res));
    } catch (error) {
      fail(error);
    }
  };
  const deliver = (res: DeviceResponse) => {
    if (state.current) state.current(res);
    else hold(res);
  };
  const refuse = (id: string, kind: "denied" | "error", message: string) =>
    deliverHere({ type: "res", id, ok: false, error: { kind, message } });
  // this socket's streams: frames go straight over it, each within its capacity
  const streams = new DialInStreamBridge(
    {
      send(out) {
        if (handshake.ready === undefined || socket.readyState !== socket.OPEN) return false;
        const size = typeof out === "string" ? Buffer.byteLength(out) : out.byteLength;
        if (size > limit()) return false;
        // a Uint8Array is a binary message: the ready agreed on binary stream data
        socket.send(out);
        return true;
      },
      maxFrameBytes: limit,
      binaryStreamData: () => handshake.ready?.binary === true,
    },
    async (body, signal) => {
      if (!services) throw new Error("This device program serves no device streams");
      return services.openStream(body, signal);
    },
  );
  const dispatchCtx: SessionDispatchContext = {
    socket,
    state,
    handshake,
    backend,
    owner,
    machine,
    services,
    proofs,
    debt,
    bootId,
    launches,
    uploads,
    limit,
    send,
    fail,
    wire,
    fit,
    deliverHere,
    deliver,
    refuse,
  };
  socket.on("close", (code, reason) => {
    // an older kernel refuses the unknown offer before its ready: the next hello goes without it
    if (
      code === 4400 &&
      offerBinary &&
      handshake.ready === undefined &&
      String(reason) === "invalid frame"
    )
      state.binaryStreamDataRefused = true;
  });
  const credentialChanged = () => socket.close(4401, "Credential changed; reconnect");
  state.sockets.add(credentialChanged);
  const onReady = (
    envelope: Extract<ReturnType<typeof parseDialInKernelFrame>, { type: "ready" }>,
  ) => {
    reads.validate(envelope);
    if (state.settling || (handshake.challenged && !handshake.verified))
      throw Error("Settlement incomplete");
    // the effective capacity is at most what this program announced
    if (handshake.ready || envelope.maxFrameBytes > cap)
      throw new Error("Invalid ready capacity; reconnect");
    restart.ready(envelope, state.draining);
    state.admitted = true;
    handshake.ready = {
      connectionId: envelope.connectionId,
      maxFrameBytes: envelope.maxFrameBytes,
      binary: envelope.binaryStreamData === true,
    };
    state.resetNetworks?.();
    state.resetNetworks = () => services?.resetNetworks();
    state.launches?.abort();
    state.launches = launches;
    state.current = deliverHere;
    services?.networkAccess.attach(accessSink);
    // host service events go on this connection now, the ones not yet acknowledged first
    services?.setEventSink(eventSink, () =>
      socket.close(1000, "Host service events unacknowledged; reconnecting"),
    );
    // answers produced while no socket was ready, within the grace
    const now = state.now();
    for (const [id, p] of [...state.pending]) {
      state.pending.delete(id);
      if (p.expires > now) deliverHere(p.res);
    }
    observation.ready(envelope.localObservationV1 === true, handshake.ready.maxFrameBytes);
    reads.ready(envelope);
  };
  const onEnvelope = (envelope: ReturnType<typeof parseDialInKernelFrame>) => {
    if (envelope.type === "debt.settle") {
      handleDebtSettle(envelope, dispatchCtx);
      return;
    }
    if (envelope.type === "debt.complete") {
      if (handshake.ready || handshake.challenged) throw Error("Unexpected enrollment completion");
      debt?.complete(envelope);
      return;
    }
    if (envelope.type === "settle") {
      handleLegacySettle(envelope, dispatchCtx);
      return;
    }
    if (envelope.type === "ready") {
      onReady(envelope);
      return;
    }
    if (!handshake.ready || state.current !== deliverHere)
      throw new Error("Wait for ready before sending requests");
    if (envelope.type === "service.network.access.ack") {
      services?.networkAccess.ack(accessSink, envelope);
      return;
    }
    if (envelope.type === "stop") {
      restart.close();
      reads.close();
      // a session served without the machine lifecycle (tests) has nothing to stop
      machine?.kernelStop?.(envelope.reason);
      return;
    }
    if (envelope.type === "cancel") {
      state.pending.delete(envelope.id);
      state.running.get(envelope.id)?.ctl.abort();
      return;
    }
    if (isKernelStreamFrame(envelope)) {
      if (state.exiting && envelope.type === "stream-open") {
        send({
          type: "stream-opened",
          streamId: envelope.streamId,
          ok: false,
          error: "The device is shutting down",
        });
        return;
      }
      streams.onFrame(envelope);
      return;
    }
    if (envelope.type !== "req")
      throw new Error(`Unexpected ${(envelope as { type: string }).type} frame`);
    handleRequestEnvelope(envelope, dispatchCtx);
  };
  socket.on("message", (data, binary) => {
    if (socket.readyState !== socket.OPEN) return;
    // a socket opened before its credential's state was discarded admits nothing more
    if (state.discarded) {
      credentialChanged();
      return;
    }
    try {
      if (binary) {
        observation.binary(data, limit(), handshake.ready?.binary === true, streams);
        return;
      }
      const started = performance.now();
      const wall = Date.now();
      const text = data.toString();
      let frame: ReturnType<typeof parseDialInKernelFrame>;
      try {
        frame = parseDialInKernelFrame(text, limit());
      } catch (error) {
        if (restart.receive(text)) return;
        throw error;
      }
      if (frame.type === "local-session-read") reads.receive(frame.body, started, wall);
      else onEnvelope(frame);
    } catch (error) {
      fail(error);
    }
  });
  socket.on("close", () => {
    launches.abort();
    services?.networkAccess.detach(accessSink);
    services?.clearEventSink(eventSink);
    streams.closeAll("connection closed");
    state.sockets.delete(credentialChanged);
    handshake.ready = undefined;
    if (state.current === deliverHere) {
      state.resetNetworks?.();
      delete state.resetNetworks;
      delete state.launches;
      state.current = undefined;
    }
    for (const { op, ctl } of state.running.values())
      if (CONNECTION_FENCED.has(op)) ctl.abort(new Error("Connection closed; retry the read"));
  });
  try {
    const base = observation.hello(hello);
    send(state.draining || state.settling ? base : reads.hello(restart.hello(base)));
  } catch (error) {
    fail(error);
  }
  return {
    ready: () =>
      handshake.ready && {
        connectionId: handshake.ready.connectionId,
        maxFrameBytes: handshake.ready.maxFrameBytes,
      },
    event: sendEvent,
  };
}
