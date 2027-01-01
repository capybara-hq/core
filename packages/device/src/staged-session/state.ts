import { createHash, randomUUID } from "node:crypto";
import type { DialInMachineFrame } from "@capybara-hq/plugin-sdk";
import type {
  DeviceConsentChanged,
  DeviceContainmentChanged,
  DeviceHello,
  DeviceResponse,
  DeviceSettings,
} from "@capybara-hq/plugin-sdk/device-protocol";
import type { MacOperationBackend } from "../exec/mac-operation-backend.js";
import { DrainPendingError } from "../exec/operation-supervisor.js";
import type { ServiceEventMessage } from "../services/host-events.js";
import type { Credential } from "../state.js";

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
  /** Permanent local stop, unlike a machine drain. */
  exiting?: boolean;
  /** Set when a credential change replaced this state: it holds nothing and serves no socket. */
  discarded: boolean;
  settling?: Promise<import("../legacy-settlement.js").SettlementResult>;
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

/**
 * Holds an answer for the next ready socket: expired entries are swept first, and the oldest
 * entries are dropped beyond the limit, so a device that never reconnects stays bounded.
 */
export function holdAnswer(state: StagedSessionState, res: DeviceResponse): void {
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

export const LAUNCHES = new Set(["exec", "backgroundStart", "service.ensure", "service.upload"]);
export const REDUCTIONS = new Set([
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
export const CONNECTION_FENCED = new Set(["backgroundTail"]);
export const REFUSED_WHILE_DRAINING = new Set([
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
export const CONTROLS = new Set(["create", "resume", "suspend", "destroy", "settings"]);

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
