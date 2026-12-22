import { createHash, randomUUID } from "node:crypto";
import {
  type DialInMachineFrame,
  decodeDialInStreamData,
  type OperationRules,
  parseDialInKernelFrame,
  parseDialInMachineFrame,
  type ServiceNetworkAccess,
} from "@capybara-hq/plugin-sdk";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  type DeviceConsentChanged,
  type DeviceContainmentChanged,
  type DeviceHello,
  type DeviceResponse,
  type DeviceResponseBody,
  type DeviceSettings,
  type KernelRequest,
  parseDeviceFrame,
} from "@capybara-hq/plugin-sdk/device-protocol";
import type WebSocket from "ws";
import { currentBootId } from "./boot-id.js";
import { DeliveryProofs, type ReceiptTiming } from "./deadlines.js";
import type { DebtKeys } from "./debt-keys.js";

import type { MacOperationBackend } from "./exec/mac-operation-backend.js";
import { DrainPendingError } from "./exec/operation-supervisor.js";
import { type StagedOwner, serveOperationV10 } from "./server-ops.js";
import type { ServiceEventMessage } from "./services/host-events.js";
import { isServiceOpBody, type ServiceOpAnswer, serveServiceOp } from "./services/ops.js";
import { DialInStreamBridge, isKernelStreamFrame } from "./services/stream-bridge.js";
import type { ServiceSupervisor } from "./services/supervisor.js";
import { ServiceUploads } from "./services/uploads.js";
import type { Credential } from "./state.js";

/**
 * This process's run of the program, the same on every connection it makes: the results kept for
 * a reconnect live in this process, so a new value tells the kernel that requests sent to the old
 * run will never be answered (it ends their wait at once instead of at their deadline).
 */
export const PROGRAM_RUN_ID = randomUUID();

/** Held answers a session keeps at most while no socket is ready; the oldest is dropped first. */
export const MAX_HELD_ANSWERS = 64;

/**
 * What a staged (protocol 10) program keeps across its sockets, like protocol 2's connection
 * (`client.ts`): the running operations and the answers produced while no socket was ready.
 * One state belongs to one machine credential ({@link StagedSessionStates}); it never serves
 * another credential's sockets.
 */
export interface StagedSessionState {
  readonly graceMs: number;
  /** {@link stagedSessionIdentity} of the credential this state serves; undefined only in tests. */
  readonly identity: string | undefined;
  /** At most this many answers are held while no socket is ready. */
  readonly maxPending: number;
  readonly now: () => number;
  readonly running: Map<string, { op: string; ctl: AbortController; done: Promise<void> }>;
  /**
   * Refuses new admissions: set by {@link drainStagedSession} (for good: a drained device is not
   * reused) and by a machine stop, which a provider-off close right after clears again.
   */
  draining: boolean;
  /** Set when a credential change replaced this state: it holds nothing and serves no socket. */
  discarded: boolean;
  settling?: Promise<import("./legacy-settlement.js").SettlementResult>;
  admitted?: boolean;
  /** Closes each socket this state serves; a discard closes them all. */
  readonly sockets: Set<() => void>;
  /** Answers waiting for the next ready socket, with their expiry. */
  readonly pending: Map<string, { res: DeviceResponse; expires: number }>;
  /** Only the current ready socket may release a queued launch. */
  launches?: AbortController;
  resetNetworks?: () => void;
  /** Delivers on the current ready socket; undefined while none is ready. */
  current: ((res: DeviceResponse) => void) | undefined;
  /**
   * A kernel refused a hello that offered binary stream data (4400 "invalid frame" before
   * `ready`: a kernel older than the offer, whose strict envelope has no such key). Later hellos
   * of this state no longer offer it, so the machine keeps working on JSON stream data.
   */
  binaryStreamDataRefused: boolean;
}

/**
 * `graceMs` is required: production passes the credential's `reconnectGraceSeconds * 1000`
 * ({@link StagedSessionStates}); 0 holds nothing and must be asked for explicitly.
 */
export function createStagedSessionState(opts: {
  graceMs: number;
  identity?: string;
  maxPending?: number;
  now?: () => number;
}): StagedSessionState {
  if (!Number.isSafeInteger(opts?.graceMs) || opts.graceMs < 0)
    throw new Error("Pass the reconnect grace in milliseconds (a non-negative integer)");
  const maxPending = opts.maxPending ?? MAX_HELD_ANSWERS;
  if (!Number.isSafeInteger(maxPending) || maxPending < 1)
    throw new Error("Pass a positive held-answer limit");
  return {
    graceMs: opts.graceMs,
    identity: opts.identity,
    maxPending,
    now: opts.now ?? Date.now,
    running: new Map(),
    pending: new Map(),
    current: undefined,
    draining: false,
    discarded: false,
    sockets: new Set(),
    binaryStreamDataRefused: false,
  };
}

/** The credential fields a staged session is keyed by, plus its reconnect grace. */
export type StagedSessionCredential = Pick<
  Credential,
  "url" | "orgId" | "deviceId" | "credential" | "reconnectGraceSeconds"
>;

/** The machine and credential a session state belongs to (never the secret itself). */
export const stagedSessionIdentity = (
  cred: Omit<StagedSessionCredential, "reconnectGraceSeconds">,
) =>
  JSON.stringify([
    cred.url,
    cred.orgId,
    cred.deviceId,
    createHash("sha256").update(cred.credential).digest("hex"),
  ]);

/**
 * The program's session states, one per machine credential (8.1 rereview N2): the same credential
 * gets the same state across reconnects; a different one discards the old state, its held
 * answers included, so no answer produced for one credential reaches another's socket.
 */
export class StagedSessionStates {
  private state: StagedSessionState | undefined;

  for(cred: StagedSessionCredential): StagedSessionState {
    const identity = stagedSessionIdentity(cred);
    if (this.state && this.state.identity === identity) return this.state;
    if (this.state) discardStagedSessionState(this.state);
    this.state = createStagedSessionState({
      graceMs: cred.reconnectGraceSeconds * 1000,
      identity,
    });
    return this.state;
  }
}

function discardStagedSessionState(state: StagedSessionState): void {
  state.discarded = true;
  state.launches?.abort();
  state.resetNetworks?.();
  delete state.resetNetworks;
  state.pending.clear();
  state.current = undefined;
  for (const close of [...state.sockets]) close();
  state.sockets.clear();
}

/**
 * Holds an answer for the next ready socket: expired entries are swept first, and the oldest
 * entries are dropped beyond the limit, so a device that never reconnects stays bounded.
 */
function holdAnswer(state: StagedSessionState, res: DeviceResponse): void {
  if (state.graceMs <= 0 || state.discarded) return;
  const now = state.now();
  for (const [id, p] of state.pending) if (p.expires <= now) state.pending.delete(id);
  state.pending.delete(res.id);
  while (state.pending.size >= state.maxPending) {
    const oldest = state.pending.keys().next();
    if (oldest.done) break;
    state.pending.delete(oldest.value);
  }
  state.pending.set(res.id, { res, expires: now + state.graceMs });
}

const LAUNCHES = new Set(["exec", "backgroundStart", "service.ensure", "service.upload"]);
const REDUCTIONS = new Set([
  "kill",
  "lowerCeiling",
  "stopTree",
  "service.stopHost",
  "service.stop",
]);

/**
 * Operations whose answer is fenced to the connection their request came on: an output read is
 * sized for that connection's capacity and the kernel refuses its answer on another one, so a
 * socket close aborts it (the kernel retries the read from the same offset).
 */
const CONNECTION_FENCED = new Set(["backgroundTail"]);
const REFUSED_WHILE_DRAINING = new Set([
  "create",
  "resume",
  "exec",
  "backgroundStart",
  "writeFile",
  "readFile",
  "stat",
  "list",
  "scan",
]);
const CONTROLS = new Set(["create", "resume", "suspend", "destroy", "settings"]);

/** The events a session sends. */
export type StagedEvent = DeviceConsentChanged | ServiceEventMessage | DeviceContainmentChanged;

/** The instance lifecycle. The envelope's stop and drain apply to the entire connection. */
export interface StagedMachineControl {
  create(signal: AbortSignal): Promise<{ roots: import("@capybara-hq/plugin-sdk").SandboxRoots }>;
  resume(signal: AbortSignal): Promise<{ state: "resumed" | "gone" }>;
  suspend(signal: AbortSignal): Promise<void>;
  destroy(signal: AbortSignal): Promise<void>;
  kernelStop?(reason: "drain" | "stop"): void;
  /** Applies the device's settings (`settings`: keep awake); best effort, never fails a request. */
  settings?(settings: DeviceSettings): void;
}

/** A served socket: its `ready` state and the sender of unsolicited events. */
export interface StagedSession {
  /** The kernel's `ready`, with the connection's effective frame capacity; undefined before. */
  ready(): { connectionId: string; maxFrameBytes: number } | undefined;
  /**
   * Sends an event body on this connection once it is ready. False when it is not ready or the
   * frame does not fit the connection's capacity (nothing is sent).
   */
  event(body: StagedEvent): boolean;
}

/** The program facts a hello's envelope carries (`DialInMachineFrame`'s `program`). */
export type StagedProgram = Extract<DialInMachineFrame, { type: "hello" }>["program"];

/**
 * What a socket's hello says (`StagedDevice.report`): the program facts of the dial-in envelope
 * and the device protocol body. The session adds the protocol, this run's id and the capacity.
 */
export interface StagedHello {
  envelope: { program: StagedProgram };
  body: DeviceHello;
}

async function serveMachineControl(
  machine: StagedMachineControl | undefined,
  req: { id: string; op: string; args: Readonly<Record<string, unknown>> },
  signal: AbortSignal,
): Promise<DeviceResponse> {
  const sdk = await import("@capybara-hq/plugin-sdk");
  const proto = await import("@capybara-hq/plugin-sdk/device-protocol");
  try {
    if (!machine)
      throw new Error("This program cannot serve the machine lifecycle; update capybara-device");
    if (req.op === "settings") {
      machine.settings?.(req.args as unknown as DeviceSettings);
      return { type: "res", id: req.id, ok: true, result: null };
    }
    if (
      (req.op === "create" || req.op === "resume") &&
      (req.args.rules as OperationRules).privateHosts.length
    )
      throw new sdk.SandboxScopeDeniedError("This device has no baseline private host approvals");
    if (req.op === "create" || req.op === "resume")
      return {
        type: "res",
        id: req.id,
        ok: true,
        result: proto.parseOpResult(req.op, await machine[req.op](signal)),
      };
    if (req.op !== "suspend" && req.op !== "destroy")
      throw new proto.DeviceProtocolError("Unknown control");
    await machine[req.op](signal);
    return { type: "res", id: req.id, ok: true, result: null };
  } catch (error) {
    return {
      type: "res",
      id: req.id,
      ok: false,
      error: {
        kind: sdk.isFileSystemGoneError(error)
          ? "fs_gone"
          : sdk.isSandboxWorkUnsettledError(error)
            ? "unsettled"
            : sdk.isSandboxScopeDeniedError(error)
              ? "denied"
              : "error",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export type StagedDrainReport =
  | { drained: true }
  | {
      drained: false;
      pending: { requests: number } & ReturnType<MacOperationBackend["lifecycle"]["ownership"]>;
    };

/**
 * Graceful drain (permission runtime cutover phase 8.4): new admissions are refused at once;
 * status, reads, tails, stops, reconciliation and recovery of admitted ids continue. It resolves
 * `drained` only when the in-flight requests and everything the backend owns (acknowledged tasks
 * whose start RPC already ended, collectors, pending exact cancellations, deferred persistence)
 * have settled. When `signal` aborts first it reports what is pending; the session stays draining
 * and is never reused. The caller disconnects after a drained report.
 */
export async function drainStagedSession(
  state: StagedSessionState,
  backend: Pick<MacOperationBackend, "lifecycle">,
  signal: AbortSignal,
): Promise<StagedDrainReport> {
  state.draining = true;
  state.launches?.abort();
  backend.lifecycle.beginDrain();
  const aborted = new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const idle = () => {
    const o = backend.lifecycle.ownership();
    return (
      state.running.size === 0 && o.workers + o.cancellations + o.collectors + o.persistence === 0
    );
  };
  // Status and output reads keep arriving while draining: wait for both the request table and
  // the owned work, again, until both are empty at once. Only the signal ends it as pending.
  while (!signal.aborted) {
    while (state.running.size > 0 && !signal.aborted)
      await Promise.race([
        Promise.allSettled([...state.running.values()].map((r) => r.done)),
        aborted,
      ]);
    if (signal.aborted) break;
    try {
      await backend.lifecycle.settle(signal);
    } catch (error) {
      // Only the drain timeout is "still pending"; any other failure is a real error.
      if (!(error instanceof DrainPendingError)) throw error;
      break; // aborted: reported below with what is still owned
    }
    if (idle()) return { drained: true };
  }
  return {
    drained: false,
    pending: { requests: state.running.size, ...backend.lifecycle.ownership() },
  };
}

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
      // the host's OS boot identity: the deployment's evidence that the host restarted (8.5)
      ...(bootId !== undefined && { bootId }),
    },
    // stream data goes binary (no base64) once the kernel's ready agrees
    transport: { maxFrameBytes: cap, ...(offerBinary && { binaryStreamData: true as const }) },
    body: report.body,
  } satisfies DialInMachineFrame;
  let ready: { connectionId: string; maxFrameBytes: number; binary: boolean } | undefined;
  /** Sends an event body once the connection is ready; false when it is not or does not fit. */
  const sendEvent = (body: StagedEvent | ServiceNetworkAccess): boolean => {
    if (ready === undefined || socket.readyState !== socket.OPEN) return false;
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
  /** This connection's capacity: the kernel's effective one once ready, the credential's before. */
  const limit = () => ready?.maxFrameBytes ?? cap;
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
  const deliverHere = (res: DeviceResponse) => {
    if (ready === undefined || socket.readyState !== socket.OPEN) {
      hold(res);
      return;
    }
    try {
      send(wire(res));
    } catch (error) {
      fail(error);
    }
  };
  // fitted to this socket's capacity, so a held answer is bounded in bytes as well as in count
  const hold = (res: DeviceResponse) => holdAnswer(state, fit(res));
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
        if (ready === undefined || socket.readyState !== socket.OPEN) return false;
        const size = typeof out === "string" ? Buffer.byteLength(out) : out.byteLength;
        if (size > limit()) return false;
        // a Uint8Array is a binary message: only stream data, once the ready agreed
        socket.send(out);
        return true;
      },
      maxFrameBytes: limit,
      binaryStreamData: () => ready?.binary === true,
    },
    async (body, signal) => {
      if (!services) throw new Error("This device program serves no device streams");
      return services.openStream(body, signal);
    },
  );
  socket.on("close", (code, reason) => {
    // an older kernel refuses the unknown offer before its ready: the next hello goes without it
    if (code === 4400 && offerBinary && ready === undefined && String(reason) === "invalid frame")
      state.binaryStreamDataRefused = true;
  });
  const credentialChanged = () => socket.close(4401, "Credential changed; reconnect");
  state.sockets.add(credentialChanged);
  let challenged = false,
    verified = false;
  socket.on("message", (data, binary) => {
    if (socket.readyState !== socket.OPEN) return;
    // a socket opened before its credential's state was discarded admits nothing more
    if (state.discarded) {
      credentialChanged();
      return;
    }
    try {
      if (binary) {
        // binary messages carry only stream data, after a ready that agreed on it
        if (ready?.binary !== true) throw new Error("Use JSON text frames");
        const bytes = Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(data);
        if (bytes.byteLength > limit()) throw new Error("Frame exceeds the negotiated capacity");
        const m = decodeDialInStreamData(
          new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        );
        streams.onData(m.streamId, m.data);
        return;
      }
      const envelope = parseDialInKernelFrame(data.toString(), limit());
      if (envelope.type === "debt.settle") {
        if (ready || challenged) throw Error("Unexpected enrollment settlement");
        const { attempt, machineId } = envelope;
        const no = { type: "debt.settled", attempt, machineId, ok: false } as const;
        if (!debt) {
          send(no);
          return;
        }
        void debt
          .settle(envelope, async (id, work) => {
            const tags = work.some((w) => "tag" in w)
              ? await backend.lifecycle.debtExits(id).catch(() => new Set<string>())
              : new Set<string>();
            if (ready || state.discarded || socket.readyState !== socket.OPEN) return [];
            return work.filter((w) => {
              try {
                return "tag" in w ? tags.has(w.tag) : services?.debtExit(id, w) === true;
              } catch {
                return false;
              }
            });
          })
          .then((receipt) => {
            if (!ready && !state.discarded && socket.readyState === socket.OPEN)
              send(Buffer.byteLength(JSON.stringify(receipt)) <= limit() ? receipt : no);
          })
          .catch(fail);
        return;
      }
      if (envelope.type === "debt.complete") {
        if (ready || challenged) throw Error("Unexpected enrollment completion");
        debt?.complete(envelope);
        return;
      }
      if (envelope.type === "settle") {
        if (ready || challenged || state.admitted || state.current)
          throw Error("Unexpected settlement");
        challenged = true;
        const { fence, challenge } = envelope;
        if (state.settling) throw Error("Settlement already in progress");
        state.settling = Promise.resolve()
          .then(async () => {
            if (state.discarded || state.admitted || state.running.size || !owner.settle)
              return false;
            if (!bootId || bootId !== currentBootId()) return false as const;
            return owner.settle(envelope);
          })
          .catch(() => false as const);
        const task = state.settling;
        void task
          .then((result) => {
            if (state.settling === task) delete state.settling;
            if (state.discarded || state.admitted || socket.readyState !== socket.OPEN) return;
            verified = !!result;
            send({
              type: "settled",
              fence,
              challenge,
              ...(result ? { ok: true, ...result } : { ok: false }),
            });
          })
          .catch(fail);
        return;
      }
      if (envelope.type === "ready") {
        if (state.settling || (challenged && !verified)) throw Error("Settlement incomplete");
        state.admitted = true;
        // the effective capacity is at most what this program announced
        if (ready || envelope.maxFrameBytes > cap)
          throw new Error("Invalid ready capacity; reconnect");
        debt?.ready(envelope.machineId);
        ready = {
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
        return;
      }
      if (!ready || state.current !== deliverHere)
        throw new Error("Wait for ready before sending requests");
      if (envelope.type === "service.network.access.ack") {
        services?.networkAccess.ack(accessSink, envelope);
        return;
      }
      if (envelope.type === "stop") {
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
        streams.onFrame(envelope);
        return;
      }
      if (envelope.type !== "req")
        throw new Error(`Unexpected ${(envelope as { type: string }).type} frame`);
      const request = envelope.body as {
        op?: string;
        admission?: { action?: { kind?: unknown } };
      } | null;
      const signedAnswer =
        request?.op === "service.request" && request.admission?.action?.kind === "answer";
      const reductions = () => [...state.running.values()].filter(({ op }) => REDUCTIONS.has(op));
      // Only tree admissions need the launch fence. Ordinary requests can still
      // answer or stop an existing session while new work is blocked.
      const launch =
        request?.op &&
        (LAUNCHES.has(request.op) ||
          (request.op === "service.request" && request.admission !== undefined));
      if (
        launch &&
        !signedAnswer &&
        (state.draining || launches.signal.aborted || reductions().length > 0)
      ) {
        refuse(
          envelope.id,
          "denied",
          "The device is draining or reconciling controls. Retry when ready.",
        );
        return;
      }
      let timing: ReceiptTiming | undefined;
      if (request?.op === "service.network") {
        try {
          timing = proofs.consume(envelope.id, envelope.transportBoundMs);
        } catch {
          refuse(envelope.id, "denied", "Missing or stale delivery proof");
          return;
        }
      }
      // a device service body (`service.*`, the device-local provider's): answered like an
      // operation, with a typed error for a malformed one
      if (isServiceOpBody(envelope.body)) {
        const id = envelope.id;
        if (state.running.has(id)) {
          refuse(id, "error", "Duplicate request; use a fresh request id");
          return;
        }
        const ctl = new AbortController();
        const timer = setTimeout(
          () => ctl.abort(new Error("Request deadline elapsed; retry the request")),
          envelope.deadlineMs,
        );
        // always answered, an elapsed deadline as a typed error: a request's own wait ends
        // before the deadline (clamped), so the kernel hears why instead of nothing
        const dispatch = async (): Promise<ServiceOpAnswer> => {
          // A signed answer can resume a turn. Keep it on this socket behind
          // outstanding stops, bounded by the original RPC deadline. A stop
          // admitted during the wait also has to finish before dispatch.
          if (signedAnswer) {
            const signal = AbortSignal.any([ctl.signal, launches.signal]);
            let controls = reductions();
            while (controls.length && !signal.aborted && !state.draining) {
              let cancel!: () => void;
              const cancelled = new Promise<void>((resolve) => {
                cancel = resolve;
              });
              signal.addEventListener("abort", cancel, { once: true });
              try {
                await Promise.race([cancelled, Promise.all(controls.map((c) => c.done))]);
              } finally {
                signal.removeEventListener("abort", cancel);
              }
              controls = reductions();
            }
            const currentSocket =
              socket.readyState === socket.OPEN && state.current === deliverHere;
            if (signal.aborted || !currentSocket || state.draining)
              return {
                ok: false,
                error: {
                  // Only the original live connection can certify non-delivery.
                  kind: currentSocket ? "answer_not_sent" : "denied",
                  message: "The answer was cancelled before dispatch.",
                },
              };
          }
          return serveServiceOp(services, envelope.body, ctl.signal, {
            uploads,
            ...(timing && { timing }),
            ...(launch && { launchSignal: launches.signal }),
            deadlineMs: envelope.deadlineMs,
          });
        };
        const done = dispatch()
          .then((answer) => {
            if (request?.op === "service.network" || request?.op === "service.upload") {
              // An ack for an old socket can never certify the replacement connection.
              if (state.current === deliverHere && ready && socket.readyState === socket.OPEN)
                send(wire({ type: "res", id, ...answer } as DeviceResponse));
              return;
            }
            deliver({ type: "res", id, ...answer } as DeviceResponse);
          })
          .catch(fail)
          .finally(() => {
            clearTimeout(timer);
            state.running.delete(id);
          });
        state.running.set(id, { op: (envelope.body as { op: string }).op, ctl, done });
        return;
      }
      // a body this protocol does not define (a removed or unknown operation, an unscoped read)
      // is a protocol error like a malformed envelope: the socket closes with 4400
      const body = parseDeviceFrame(envelope.body, "req");
      const frame: KernelRequest = {
        type: "req",
        id: envelope.id,
        op: body.op,
        args: body.args,
        deadlineMs: envelope.deadlineMs,
      };
      // per-request problems get a typed answer; the socket and its other requests carry on
      if (state.running.has(frame.id)) {
        refuse(frame.id, "error", "Duplicate request; use a fresh request id");
        return;
      }
      if (state.draining && REFUSED_WHILE_DRAINING.has(frame.op)) {
        refuse(frame.id, "denied", "The device is draining; retry after it reconnects");
        return;
      }
      const ctl = new AbortController();
      let overdue = false;
      const timer = setTimeout(() => {
        ctl.abort(new Error("Request deadline elapsed; retry the request"));
        // answered now, whatever the work does with its signal: the kernel hears that the
        // deadline passed instead of waiting in silence

        overdue = true;
        deliver({
          type: "res",
          id: frame.id,
          ok: false,
          error: {
            kind: "unknown",
            message: `The machine did not finish ${frame.op} within its deadline of ${Math.ceil(frame.deadlineMs / 1000)} s; its outcome is unknown, check the device and retry`,
          },
        });
      }, frame.deadlineMs);
      const done = (
        CONTROLS.has(frame.op)
          ? serveMachineControl(machine, frame, ctl.signal)
          : serveOperationV10(backend, frame, ctl.signal, owner, services, launches.signal)
      )
        .then((res) => {
          if (overdue || ctl.signal.aborted) return;
          // Only the durable acknowledgments are required. A full batch can fit
          // inbound yet exceed the negotiated limit when live tags appear twice.
          if (frame.op === "kill" && res.ok && !fit(res).ok) {
            const { stopped } = res.result as { stopped: string[] };
            deliver({ ...res, result: { killed: [], stopped } });
            return;
          }
          deliver(res);
        })
        // work that fails after its overdue answer went out has nothing left to tell
        .catch((error: unknown) => {
          if (!overdue) fail(error);
        })
        .finally(() => {
          clearTimeout(timer);
          state.running.delete(frame.id);
        });
      state.running.set(frame.id, { op: frame.op, ctl, done });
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
    ready = undefined;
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
    // the hello as the kernel and the provider will read it: the envelope, then the body
    // The advertised array also bounds which origins this socket may prove.
    const origins = hello.program.debtOrigins;
    while (origins?.length && Buffer.byteLength(JSON.stringify(hello)) > cap) origins.pop();
    if (origins?.length === 0) delete hello.program.debtOrigins;
    const text = JSON.stringify(hello);
    parseDialInMachineFrame(text, cap);
    parseDeviceFrame(hello.body, "hello");
    send(hello);
  } catch (error) {
    fail(error);
  }
  return {
    ready: () => ready && { connectionId: ready.connectionId, maxFrameBytes: ready.maxFrameBytes },
    event: sendEvent,
  };
}
