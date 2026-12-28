import type { IsolatedRpcFrameDiagnostic } from "../diagnostics.js";
import type { PgAcquireReport } from "../pg-acquire-metrics.js";
import {
  type CancelReason,
  IsolatedRpcError,
  type IsolatedRpcErrorCode,
  isId,
  isMethod,
  type RpcCallbackHops,
  type RpcFrame,
  type RpcRequestHop,
  type RpcTerminal,
} from "../rpc-frame.js";
import type { StreamConsumer, StreamHandler, StreamReader } from "../rpc-stream.js";

export const RPC_CREDENTIAL_BYTES = 32;

export interface RpcBudget {
  /** Charge a frame before allocating its body or dispatching its method. */
  take(bytes: number, upload?: boolean): boolean;
  /** A finite queue for host-recognized file requests only. Success includes the charge. */
  waitForUpload?(bytes: number, signal: AbortSignal): Promise<void>;
  retryAfter?(bytes: number): number;
}

export interface RpcLimits {
  frameBytes: number;
  inFlight: number;
  timeoutMs: number;
  writeBytes: number;
}

export const DEFAULT_RPC_LIMITS: RpcLimits = {
  frameBytes: 256 * 1024,
  inFlight: 32,
  timeoutMs: 60_000,
  writeBytes: 1024 * 1024,
};

/** Ceiling for the largest configured lane (256 unary calls plus 1,024 streams). */
export const MAX_ISOLATED_RPC_IN_FLIGHT = 1_280;

/**
 * Live `ctx.bus` subscriptions made inside calls (request subscriptions: an SSE route's, a
 * tool's) that one isolated lane may hold at once, across its calls (#1519 P3.2). It covers one
 * subscription per stream of a default stream lane (200). The child and the kernel both enforce
 * it. Defined here, beside the wait ceiling it raises; `child-protocol.ts` re-exports it.
 */
export const ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE = 256;

/**
 * Live request subscriptions one call may hold at once, so a single call (a route that subscribes
 * on every event and never unsubscribes) cannot take the whole lane's
 * {@link ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE}. The child and the kernel both enforce it.
 */
export const ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL = 32;

/**
 * Ceiling of the waits counted apart (`IsolatedRpcOptions.waits`): two per stream of the largest
 * lane, plus one per live request bus subscription a lane may hold (`bus.next`, at most one per
 * invocation, so at most {@link ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE}).
 */
export const MAX_ISOLATED_RPC_WAITS = 2_048 + ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE;

export const RPC_LIMIT_CEILINGS: RpcLimits = {
  ...DEFAULT_RPC_LIMITS,
  // a child's outgoing calls include its waits
  inFlight: MAX_ISOLATED_RPC_IN_FLIGHT + MAX_ISOLATED_RPC_WAITS,
};

export type RpcHandler = (
  method: string,
  payload: unknown,
  signal: AbortSignal,
  /** Filled by the handler before it exits; sent on the request's terminal frame, whatever it is. */
  terminal: RpcTerminal,
) => unknown | Promise<unknown>;

export type RpcCloseCause = "transport" | "supervisor" | "grace" | "protocol" | "pressure";

/**
 * A peer's part in call leases (plan task 3.2b; a general capability, reused by 3.2e and 4.2a):
 * `grant` may lease its outgoing calls beyond the unary ceiling and renews them (the kernel);
 * `accept` honours the renewals of its incoming calls (the child). Without it, a lease is refused
 * and a renewal is a protocol error, so a child can never extend anything.
 */
export type RpcLeaseRole = "grant" | "accept";

/** The longest lease a granting peer gives, whatever a caller asks. */
export const MAX_RPC_LEASE_MS = 24 * 60 * 60 * 1000;

export type ReservedRpcSlot = "cancel" | "stop";

/**
 * Which frames a peer stamps (#1519, diagnostics only). The kernel publishes each stamp as a
 * `frame-coding` stage; the child (`report`) sums a traced request's stamps and sends them on its
 * terminal frame (`RpcFrameCodingReport`), which the kernel publishes on the child frame
 * coding channel. `active` is read once per frame before any clock read, so a peer that is not
 * tracing reads no clock.
 */
export interface RpcFrameCoding {
  active(): boolean;
  /** The traced call an incoming request belongs to, by its payload. */
  request(payload: unknown): string | undefined;
  /** `report` only: the traced call this side's own outgoing call is made for, by its payload. */
  outgoing?(payload: unknown): string | undefined;
  report?: true;
}

export interface IsolatedRpcOptions {
  /** The lane id frame diagnostics carry (#1519); diagnostics only. */
  diagnosticLane?: string;
  /** Diagnostics only (#1519): stamps a traced call's frame encodes and decodes. */
  frameCoding?: RpcFrameCoding;
  /** Kernel-only lookup of a live, host-issued invocation. Never trust a class on the wire. */
  reservedCallback?: (method: string, payload: unknown) => ReservedRpcSlot | undefined;
  lease?: RpcLeaseRole;
  /** Trusted stream method to maximum lifetime. Never inferred from a request payload. */
  transfers?: ReadonlyMap<string, number>;
  limits?: Partial<RpcLimits>;
  budget?: RpcBudget;
  requestBudget?: RpcBudget;
  /** The host invocation owning this service file transfer, if eligible to wait. */
  uploadSignal?: (method: string, payload: unknown) => AbortSignal | undefined;
  handle?: RpcHandler;
  /** Streaming handlers are opt-in. No unary method implicitly accepts stream frames. */
  streams?: ReadonlyMap<string, StreamHandler>;
  onClose?: (error: IsolatedRpcError, cause: RpcCloseCause) => void;
  /**
   * An incoming request was answered `overloaded` without dispatch: too many in flight, or the
   * request ingress budget was spent (for the rejection metrics).
   */
  onOverloaded?: (cause: "in_flight" | "budget", method: string) => void;
  /**
   * Incoming requests that may wait long without work (an HTTP route invocation's write credit and
   * socket messages, plan task 3.2b): counted on their own, at most `inFlight` of them, never
   * against `limits.inFlight`, so waiting streams never take the slots of other calls' requests
   * (#1859 L2).
   */
  waits?: { methods: ReadonlySet<string>; inFlight: number };
  /**
   * The child side only: the message of a handler's own error (one that is not an
   * `IsolatedRpcError`), answered as `failed` with this sanitized `detail` for the kernel's warn
   * log. Undefined: no detail (the default).
   */
  errorDetail?: (error: unknown) => string | undefined;
  /**
   * The kernel side only: keep a `failed` reply's detail beside the rejected error
   * (`childErrorDetail`); without it, a detail is dropped.
   */
  acceptErrorDetail?: boolean;
}

export interface RpcCallOptions {
  reservedSlot?: ReservedRpcSlot;
  stream?: StreamConsumer;
  signal?: AbortSignal;
  /** Unary deadline or first lease term. Only a registered transfer may exceed the unary ceiling. */
  timeoutMs?: number;
  /**
   * A granting peer renews when half a renewal term remains. Each renewal is bounded by the
   * unary ceiling and the remaining lifetime. The call expires at `hardMs` from its start, which
   * this peer enforces whatever the other does (at most {@link MAX_RPC_LEASE_MS}).
   *
   * The peer knows nothing of revocation, drain or grant epochs: a leased call ends early only
   * through `signal`. A caller (3.2b's route invocations, 3.2e, 4.2a) must therefore pass a signal
   * linked to the grant's signal, its `authoritySignal`, the lane's lifetime and drain, and the
   * caller's own cancellation, and reserve the call as a stream in lane admission (it holds an
   * in-flight slot for its whole life), as `IsolatedLanes.invoke` does for `Invocation.lease`.
   */
  lease?: { hardMs: number };
  /** Keep the call pending through cancellation until its handler exits or this grace expires. */
  cancelGraceMs?: number;
  /**
   * Takes the connection checkout waits on the call's terminal frame (#1519): an answer, an error
   * or, within `cancelGraceMs`, the error that acknowledges a cancellation or deadline, with how
   * many the child left out (beyond its reservoir, or because the frame with them would not fit
   * the frame limit or the peer's write buffer). Without it, a terminal frame that carries any of
   * them is invalid.
   */
  pgAcquire?: (report: PgAcquireReport) => void;
  /**
   * Diagnostics only (#1519): the traced call this request is made for; its request's encode and
   * its reply's and stream records' decodes are the call's `frame-coding` stages.
   */
  diagnosticCallId?: string;
}

export interface PendingCall {
  reader?: StreamReader;
  transferExpired?: () => boolean;
  replied?: boolean;
  resolve(value: unknown): void;
  reject(error: IsolatedRpcError): void;
  cleanup(): void;
  cancellation?: IsolatedRpcError;
  graceTimer?: ReturnType<typeof setTimeout>;
  pgAcquire?: (report: PgAcquireReport) => void;
  diagnosticCallId?: string;
  /** A reporting peer's traced callback (#2307). */
  hop?: CallbackHop;
}

/** A frame's receipt, for diagnostics only (#1519). */
export interface FrameReceipt {
  receivedAt: number;
  decodedAt: number;
  bytes: number;
}

/** A frame's decode on the host wall clock, stamped only while the stage channel listens. */
export interface FrameCoding {
  startedAt: number;
  endedAt: number;
  /** When the chunk that completed the frame arrived (#2307); before a read budget wait. */
  arrivedAt?: number;
}

/** A traced request's frame coding so far, on the reporting side. */
export interface CodingTotals {
  ms: number;
  frames: number;
  firstDataMs?: number;
  /** Its brokered callbacks that got an answer, and where their time went (#2307). */
  callbacks?: RpcCallbackHops;
  /** The request's own way to its handler's end (#2307). */
  request?: RpcRequestHop;
}

/**
 * One traced brokered callback's stamps on a reporting peer (#2307, diagnostics only): its entry,
 * its request's encode and write, and its answer's arrival and decode.
 */
export interface CallbackHop {
  callId: string;
  enteredAt: number;
  encodeAt?: number;
  encodedAt?: number;
  writtenAt?: number;
  arrivedAt?: number;
  decodeAt?: number;
  decodedAt?: number;
}

/** The stamps of one frame's write, filled only for a traced call while this side stamps frames. */
export interface WriteStamps {
  encodeAt?: number;
  encodedAt?: number;
  writtenAt?: number;
}

export interface TransferTerm {
  hardAt: number;
  expiresAt: number;
}

export interface UploadWait {
  bytes: number;
  upload: AbortSignal;
}

export type RpcDataFrame = Extract<RpcFrame, { t: "data" }>;
export type RpcCreditFrame = Extract<RpcFrame, { t: "credit" }>;
export type RpcReplyFrame = Extract<RpcFrame, { t: "reply" }>;
export type RpcErrorFrame = Extract<RpcFrame, { t: "error" }>;
export type RpcCancelFrame = Extract<RpcFrame, { t: "cancel" }>;
export type RpcRenewFrame = Extract<RpcFrame, { t: "renew" }>;
export type RpcTerminalFrame = RpcReplyFrame | RpcErrorFrame;

export type RpcWriteFn = (
  frame: RpcFrame,
  trace?: IsolatedRpcFrameDiagnostic,
  diagnosticCallId?: string,
  stamps?: WriteStamps,
) => void;

export type RpcWriteOrCloseFn = (
  frame: RpcFrame,
  trace?: IsolatedRpcFrameDiagnostic,
  diagnosticCallId?: string,
) => void;

export function cancellationCode(reason: unknown): CancelReason {
  if (
    reason instanceof IsolatedRpcError &&
    (reason.code === "draining" || reason.code === "deadline" || reason.code === "refused")
  ) {
    return reason.code;
  }
  return reason instanceof DOMException && reason.name === "TimeoutError"
    ? "deadline"
    : "cancelled";
}

export function safeError(error: unknown, fallback: IsolatedRpcErrorCode): IsolatedRpcError {
  return new IsolatedRpcError(error instanceof IsolatedRpcError ? error.code : fallback);
}

export function registerTransfers(
  transfers: Map<string, number>,
  lease: RpcLeaseRole | undefined,
  limits: ReadonlyMap<string, number>,
  streams?: ReadonlyMap<string, StreamHandler>,
): void {
  for (const [method, limit] of limits) {
    if (
      !lease ||
      !isMethod(method) ||
      !isId(limit) ||
      limit > MAX_RPC_LEASE_MS ||
      (lease === "accept" && typeof streams?.get(method) !== "function")
    ) {
      throw new IsolatedRpcError("invalid");
    }
  }
  for (const [method, limit] of limits) transfers.set(method, limit);
}
