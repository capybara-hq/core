import type { Readable, Writable } from "node:stream";
import { linkSignals } from "../../linked-signal.js";
import {
  diagnosticClock,
  type IsolatedChildFrameCodingDiagnostic,
  type IsolatedRpcFrameDiagnostic,
  isolationChildFrameCodingDiagnostics,
  isolationRpcFrameDiagnostics,
  publishStage,
  rpcMethodClass,
} from "./diagnostics.js";
import type { PgAcquireReport } from "./pg-acquire-metrics.js";
import {
  type CancelReason,
  decodeFrame,
  encodeFrame,
  FRAME_CODING_MAX_FRAMES,
  FRAME_CODING_MAX_MS,
  frameError,
  HEADER_BYTES,
  IsolatedRpcError,
  type IsolatedRpcErrorCode,
  isId,
  isMethod,
  pgAcquireDropped,
  type RpcCallbackHops,
  type RpcFrame,
  type RpcFrameCodingReport,
  type RpcRequest,
  type RpcRequestHop,
  type RpcTerminal,
  readFrameHeader,
  sanitizeChildErrorDetail,
  VERSION,
} from "./rpc-frame.js";
import {
  type StreamConsumer,
  type StreamHandler,
  StreamReader,
  StreamWriter,
} from "./rpc-stream.js";

function cancellationCode(reason: unknown): CancelReason {
  if (
    reason instanceof IsolatedRpcError &&
    (reason.code === "draining" || reason.code === "deadline" || reason.code === "refused")
  )
    return reason.code;
  return reason instanceof DOMException && reason.name === "TimeoutError"
    ? "deadline"
    : "cancelled";
}

export {
  childErrorDetail,
  IsolatedRpcError,
  type IsolatedRpcErrorCode,
  RpcByteChunk,
  type RpcTerminal,
  sanitizeChildErrorDetail,
} from "./rpc-frame.js";

export const RPC_CREDENTIAL_BYTES = 32;

/** Consume the one startup credential and leave any following bytes on the stream. */
export function readRpcCredential(input: Readable, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const finish = (credential?: Buffer) => {
      input.off("readable", read);
      input.off("end", fail);
      input.off("close", fail);
      input.off("error", fail);
      signal.removeEventListener("abort", fail);
      if (credential) resolve(credential);
      else reject(new IsolatedRpcError("closed"));
    };
    const fail = () => finish();
    const read = () => {
      const chunk: Buffer | null = input.read(RPC_CREDENTIAL_BYTES);
      if (chunk?.length === RPC_CREDENTIAL_BYTES) {
        const credential = Buffer.from(chunk);
        chunk.fill(0);
        finish(credential);
      } else if (chunk) {
        chunk.fill(0);
        fail();
      }
    };
    if (signal.aborted || input.destroyed || input.readableEnded) {
      fail();
      return;
    }
    input.on("readable", read);
    input.once("end", fail);
    input.once("close", fail);
    input.once("error", fail);
    signal.addEventListener("abort", fail, { once: true });
  });
}

export interface RpcBudget {
  /** Charge a frame before allocating its body or dispatching its method. */
  take(bytes: number, upload?: boolean): boolean;
  /** A finite queue for host-recognized file requests only. Success includes the charge. */
  waitForUpload?(bytes: number, signal: AbortSignal): Promise<void>;
  retryAfter?(bytes: number): number;
}

/** Bound the number and size of frames admitted over time. */
export function createRpcBudget({
  framesPerSecond = 512,
  bytesPerSecond = 4 * 1024 * 1024,
  now = () => performance.now(),
}: {
  framesPerSecond?: number;
  bytesPerSecond?: number;
  now?: () => number;
} = {}): RpcBudget {
  if (!isId(framesPerSecond) || !isId(bytesPerSecond)) throw new IsolatedRpcError("invalid");
  let frames = framesPerSecond;
  let bytes = bytesPerSecond;
  let updated = now();
  return {
    retryAfter(size) {
      if (size > bytesPerSecond) return Infinity;
      return Math.max(
        1,
        Math.ceil(
          Math.max((1 - frames) / framesPerSecond, (size - bytes) / bytesPerSecond) * 1_000,
        ),
      );
    },
    take(size) {
      const current = now();
      const elapsed = Math.max(0, current - updated) / 1_000;
      frames = Math.min(framesPerSecond, frames + elapsed * framesPerSecond);
      bytes = Math.min(bytesPerSecond, bytes + elapsed * bytesPerSecond);
      updated = current;
      if (frames < 1 || bytes < size) return false;
      frames--;
      bytes -= size;
      return true;
    },
  };
}

export interface RpcLimits {
  frameBytes: number;
  inFlight: number;
  timeoutMs: number;
  writeBytes: number;
}

const DEFAULTS: RpcLimits = {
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
const CEILINGS: RpcLimits = {
  ...DEFAULTS,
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

type RpcCloseCause = "transport" | "supervisor" | "grace" | "protocol" | "pressure";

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

interface Pending {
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
interface FrameReceipt {
  receivedAt: number;
  decodedAt: number;
  bytes: number;
}

/** A frame's decode on the host wall clock, stamped only while the stage channel listens. */
interface FrameCoding {
  startedAt: number;
  endedAt: number;
  /** When the chunk that completed the frame arrived (#2307); before a read budget wait. */
  arrivedAt?: number;
}

/**
 * Which frames a peer stamps (#1519, diagnostics only). The kernel publishes each stamp as a
 * `frame-coding` stage; the child (`report`) sums a traced request's stamps and sends them on its
 * terminal frame ({@link RpcFrameCodingReport}), which the kernel publishes on the child frame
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

/** A traced request's frame coding so far, on the reporting side. */
interface CodingTotals {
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
interface CallbackHop {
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
interface WriteStamps {
  encodeAt?: number;
  encodedAt?: number;
  writtenAt?: number;
}

/** One authenticated supervisor pipe. The caller owns higher-level identity and method authority. */
export class IsolatedRpcPeer {
  private readonly limits: RpcLimits;
  private readonly budget: RpcBudget;
  private readonly transfers = new Map<string, number>();
  private readonly transferTerms = new Map<number, { hardAt: number; expiresAt: number }>();
  private readonly writers = new Map<number, StreamWriter>();
  private readonly outgoingControls = new Set<ReservedRpcSlot>();
  private readonly incomingControls = new Set<ReservedRpcSlot>();
  private readonly outgoing = new Map<number, Pending>();
  private readonly incoming = new Map<number, AbortController>();
  /** `frameCoding.report` only: the traced requests being handled, by call (#1519). */
  private readonly coding = new Map<string, CodingTotals>();
  /** The ids of incoming requests counted as waits (`IsolatedRpcOptions.waits`). */
  private readonly waiting = new Set<number>();
  /** The deadline timer of each incoming request (reset by a renewal under `lease: "accept"`). */
  private readonly incomingTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly header = Buffer.alloc(HEADER_BYTES);
  private headerLength = 0;
  private frameHeader: ReturnType<typeof readFrameHeader> | undefined;
  private body: Buffer | undefined;
  private bodyLength = 0;
  private bodyIsBinary = false;
  private lastSent = 0;
  private lastReceived = 0;
  private failure?: IsolatedRpcError;
  private readTimer?: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly options: IsolatedRpcOptions = {},
  ) {
    this.limits = { ...DEFAULTS, ...options.limits };
    for (const key of Object.keys(DEFAULTS) as (keyof RpcLimits)[]) {
      if (!isId(this.limits[key]) || this.limits[key] > CEILINGS[key]) {
        throw new IsolatedRpcError("invalid");
      }
    }
    if (options.transfers) this.registerTransfers(options.transfers, options.streams);
    const waits = options.waits;
    if (waits && (!isId(waits.inFlight) || waits.inFlight > MAX_ISOLATED_RPC_WAITS)) {
      throw new IsolatedRpcError("invalid");
    }
    this.budget = options.budget ?? createRpcBudget();
    input.on("data", (bytes: unknown) => this.read(bytes));
    const disconnected = () => this.terminate(new IsolatedRpcError("closed"), "transport");
    input.on("end", disconnected);
    input.on("close", disconnected);
    input.on("error", disconnected);
    output.on("finish", disconnected);
    output.on("close", disconnected);
    output.on("error", disconnected);
    if (input.destroyed || input.readableEnded || output.destroyed || output.writableEnded) {
      disconnected();
    }
  }

  private accepted?: ReadonlyMap<string, StreamHandler>;

  /** Install trusted child handlers once, after the parent's initialization selects a fixture. */
  acceptTransfers(
    limits: ReadonlyMap<string, number>,
    streams: ReadonlyMap<string, StreamHandler>,
  ) {
    if (
      this.options.lease !== "accept" ||
      this.accepted ||
      this.options.streams ||
      this.transfers.size
    )
      throw new IsolatedRpcError("refused");
    if (!limits.size || limits.size !== streams.size) throw new IsolatedRpcError("invalid");
    this.registerTransfers(limits, streams);
    this.accepted = new Map(streams);
  }

  private registerTransfers(
    limits: ReadonlyMap<string, number>,
    streams?: ReadonlyMap<string, StreamHandler>,
  ) {
    for (const [method, limit] of limits) {
      if (
        !this.options.lease ||
        !isMethod(method) ||
        !isId(limit) ||
        limit > MAX_RPC_LEASE_MS ||
        (this.options.lease === "accept" && typeof streams?.get(method) !== "function")
      )
        throw new IsolatedRpcError("invalid");
    }
    for (const [method, limit] of limits) this.transfers.set(method, limit);
  }

  get closed(): boolean {
    return this.failure !== undefined;
  }

  async call(
    method: string,
    payload: unknown,
    {
      stream,
      signal,
      reservedSlot,
      timeoutMs = this.limits.timeoutMs,
      cancelGraceMs,
      lease,
      pgAcquire,
      diagnosticCallId: tracedCall,
    }: RpcCallOptions = {},
  ): Promise<unknown> {
    if (this.failure) throw this.failure;
    // the child's callbacks name their invocation; only a traced one's totals take the stamps
    const diagnosticCallId =
      tracedCall ??
      (this.options.frameCoding?.report && this.options.frameCoding.active()
        ? this.options.frameCoding.outgoing?.(payload)
        : undefined);
    if (signal?.aborted) throw new IsolatedRpcError(cancellationCode(signal.reason));
    // a reporting peer's unary callback of a request it traces, or the kernel's own traced unary
    // call: where its time goes (#2307, diagnostics only; the clock is read only for such a call)
    const reporting = this.options.frameCoding?.report === true;
    const hop: CallbackHop | undefined =
      diagnosticCallId !== undefined &&
      !stream &&
      (reporting ? this.coding.has(diagnosticCallId) : this.options.frameCoding?.active() === true)
        ? { callId: diagnosticCallId, enteredAt: diagnosticClock() }
        : undefined;
    const transfer = this.transfers.get(method);
    if (
      !isMethod(method) ||
      !isId(timeoutMs) ||
      timeoutMs > (transfer ?? this.limits.timeoutMs) ||
      (transfer !== undefined && (!stream || !lease || lease.hardMs > transfer)) ||
      (cancelGraceMs !== undefined &&
        (!isId(cancelGraceMs) || cancelGraceMs > this.limits.timeoutMs)) ||
      (lease !== undefined &&
        (this.options.lease !== "grant" || !isId(lease.hardMs) || lease.hardMs > MAX_RPC_LEASE_MS))
    ) {
      throw new IsolatedRpcError("invalid");
    }
    if (
      reservedSlot !== undefined
        ? !this.options.reservedCallback || this.outgoingControls.has(reservedSlot)
        : this.outgoing.size - this.outgoingControls.size >= this.limits.inFlight
    )
      throw new IsolatedRpcError("overloaded");
    const id = ++this.lastSent;
    if (!isId(id)) throw new IsolatedRpcError("overloaded");
    // a lease's first term never passes its hard limit
    const term = lease ? Math.min(timeoutMs, lease.hardMs) : timeoutMs;
    // the monotonic clock: a wall clock change neither lengthens nor shortens a lease
    const startedAt = performance.now();
    const hardAt = lease ? startedAt + lease.hardMs : undefined;
    let expiresAt = startedAt + term;
    const answer = new Promise<unknown>((resolve, reject) => {
      const onAbort = () =>
        this.cancelOutgoing(id, cancellationCode(signal?.reason), cancelGraceMs);
      const expire = () => this.cancelOutgoing(id, "deadline", cancelGraceMs);
      // A buffered read or a promise continuation can beat an overdue timeout callback.
      const currentTerm = (now = performance.now()) => {
        if (now < expiresAt) return true;
        expire();
        return false;
      };
      let timer = setTimeout(expire, term);
      let renewal: ReturnType<typeof setTimeout> | undefined;
      // A long first term renews with half a unary term left. Subsequent renewals run at
      // half-term intervals until the last one reaches the hard limit.
      const renewable = Math.min(term, this.limits.timeoutMs);
      const renew = (current: number) => {
        renewal = setTimeout(
          () => {
            if (!this.outgoing.has(id) || hardAt === undefined) return;
            const now = performance.now();
            if (stream && !currentTerm(now)) return;
            const next = Math.min(renewable, Math.floor(hardAt - now));
            if (next < 1) return;
            expiresAt = Math.min(now + next, hardAt);
            clearTimeout(timer);
            timer = setTimeout(expire, next);
            this.writeOrClose({ v: VERSION, t: "renew", id, timeoutMs: next });
            if (next === renewable) renew(next);
          },
          Math.max(1, current - Math.ceil(renewable / 2)),
        );
      };
      const pending: Pending = {
        ...(transfer !== undefined && { transferExpired: () => performance.now() >= expiresAt }),
        ...(pgAcquire && { pgAcquire }),
        ...(diagnosticCallId !== undefined && { diagnosticCallId }),
        ...(hop && { hop }),
        resolve,
        reject,
        cleanup: () => {
          if (reservedSlot) this.outgoingControls.delete(reservedSlot);
          pending.reader?.dispose();
          clearTimeout(timer);
          clearTimeout(renewal);
          clearTimeout(pending.graceTimer);
          signal?.removeEventListener("abort", onAbort);
        },
      };
      if (stream) {
        try {
          pending.reader = new StreamReader(
            stream,
            currentTerm,
            (bytes, events) => this.writeOrClose({ v: VERSION, t: "credit", id, bytes, events }),
            (value) => this.takeOutgoing(id)?.resolve(value),
            () => this.cancelOutgoing(id, "invalid", cancelGraceMs),
          );
        } catch (error) {
          pending.cleanup();
          throw error;
        }
      }
      if (reservedSlot) this.outgoingControls.add(reservedSlot);
      this.outgoing.set(id, pending);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.write(
          {
            v: VERSION,
            t: "request",
            id,
            method,
            payload: payload ?? null,
            timeoutMs: term,
            ...(transfer !== undefined && lease && { hardMs: lease.hardMs }),
          },
          undefined,
          diagnosticCallId,
          hop,
        );
        if (lease && term < lease.hardMs) renew(term);
      } catch (error) {
        this.takeOutgoing(id)?.reject(safeError(error, "invalid"));
      }
    });
    // the caller's continuation closes a traced call's stamps (#2307): its resume
    return hop
      ? answer.then((value) => {
          if (reporting) this.recordHop(hop);
          else publishCallHop(hop);
          return value;
        })
      : answer;
  }

  /** A traced callback got its answer (#2307): its stamps join its request's totals. */
  private recordHop(hop: CallbackHop): void {
    const totals = this.coding.get(hop.callId);
    const { enteredAt, encodeAt, encodedAt, writtenAt, arrivedAt, decodeAt, decodedAt } = hop;
    if (
      !totals ||
      encodeAt === undefined ||
      encodedAt === undefined ||
      writtenAt === undefined ||
      arrivedAt === undefined ||
      decodeAt === undefined ||
      decodedAt === undefined
    )
      return;
    totals.callbacks ??= { count: 0, preMs: 0, writeMs: 0, waitMs: 0, readMs: 0, resumeMs: 0 };
    const sums = totals.callbacks;
    sums.count++;
    sums.preMs += Math.max(0, encodeAt - enteredAt);
    sums.writeMs += Math.max(0, writtenAt - encodedAt);
    sums.waitMs += Math.max(0, arrivedAt - writtenAt);
    sums.readMs += Math.max(0, decodeAt - arrivedAt);
    sums.resumeMs += Math.max(0, diagnosticClock() - decodedAt);
  }

  close(error = new IsolatedRpcError("closed")): void {
    this.terminate(error, "supervisor");
  }

  private terminate(error: IsolatedRpcError, cause: RpcCloseCause): void {
    if (this.failure) return;
    clearTimeout(this.readTimer);
    if (error.code === "refused" || error.code === "draining") {
      for (const id of this.outgoing.keys()) this.cancelOutgoing(id, error.code);
    }
    this.failure = error;
    this.body = undefined;
    for (const pending of this.outgoing.values()) {
      pending.cleanup();
      pending.reject(pending.cancellation ?? error);
    }
    this.outgoing.clear();
    for (const ctrl of this.incoming.values()) ctrl.abort(error);
    this.incoming.clear();
    for (const timer of this.incomingTimers.values()) clearTimeout(timer);
    this.incomingTimers.clear();
    this.input.destroy();
    this.output.destroy();
    try {
      void Promise.resolve(this.options.onClose?.(error, cause)).catch(() => {});
    } catch {
      // A failed supervisor notification cannot reopen the closed channel.
    }
  }

  private takeOutgoing(id: number): Pending | undefined {
    const pending = this.outgoing.get(id);
    if (pending) {
      this.outgoing.delete(id);
      pending.cleanup();
    }
    return pending;
  }

  private cancelOutgoing(id: number, code: CancelReason, graceMs?: number): void {
    const pending = this.outgoing.get(id);
    if (!pending || pending.cancellation) return;
    const cancellation = new IsolatedRpcError(code);
    if (graceMs === undefined || pending.replied) {
      this.takeOutgoing(id);
      pending.reject(cancellation);
    } else {
      pending.cancellation = cancellation;
      pending.cleanup();
      pending.graceTimer = setTimeout(
        () => this.terminate(new IsolatedRpcError("closed"), "grace"),
        graceMs,
      );
      pending.graceTimer.unref();
    }
    if (!pending.replied) this.writeOrClose({ v: VERSION, t: "cancel", id, code });
  }

  private read(chunk: unknown, offset = 0, arrivedAt?: number, codingArrivedAt?: number): void {
    if (this.closed) return;
    // Diagnostics only: when the chunk first arrived, kept across a read budget wait.
    const receivedAt =
      arrivedAt ?? (isolationRpcFrameDiagnostics.hasSubscribers ? diagnosticClock() : undefined);
    // ... and for a traced call's frame coding (#2307): read only while this side stamps frames
    const codingArrival =
      codingArrivedAt ?? (this.options.frameCoding?.active() ? diagnosticClock() : undefined);
    if (!Buffer.isBuffer(chunk)) {
      this.terminate(new IsolatedRpcError("invalid"), "protocol");
      return;
    }
    try {
      while (!this.closed && (offset < chunk.length || this.headerLength === HEADER_BYTES)) {
        if (!this.body) {
          const copied = chunk.copy(
            this.header,
            this.headerLength,
            offset,
            offset + HEADER_BYTES - this.headerLength,
          );
          this.headerLength += copied;
          offset += copied;
          if (this.headerLength < HEADER_BYTES) return;
          this.frameHeader ??= readFrameHeader(this.header);
          const { length, binary } = this.frameHeader;
          this.bodyIsBinary = binary;
          if (length === 0 || length > this.limits.frameBytes)
            throw new IsolatedRpcError("invalid");
          const size = length + HEADER_BYTES;
          if (!this.budget.take(size)) {
            const wait = this.budget.retryAfter?.(size) ?? Infinity;
            if (!Number.isFinite(wait)) {
              this.terminate(new IsolatedRpcError("overloaded"), "pressure");
              return;
            }
            // Keep one unread chunk and let the stream apply backpressure to the attachment.
            this.input.pause();
            this.readTimer = setTimeout(() => {
              this.readTimer = undefined;
              this.read(chunk, offset, receivedAt, codingArrival);
              if (!this.readTimer && !this.closed) this.input.resume();
            }, wait);
            this.readTimer.unref();
            return;
          }
          // Exposed byte views must have an exact-length backing buffer outside Node's slab.
          this.body = this.bodyIsBinary
            ? Buffer.allocUnsafeSlow(length)
            : Buffer.allocUnsafe(length);
          this.bodyLength = 0;
          this.headerLength = 0;
          this.frameHeader = undefined;
        }
        const copied = chunk.copy(
          this.body,
          this.bodyLength,
          offset,
          offset + this.body.length - this.bodyLength,
        );
        this.bodyLength += copied;
        offset += copied;
        if (this.bodyLength === this.body.length) {
          const bytes = this.body.length + HEADER_BYTES;
          // Diagnostics only (#1519): the decode's stamps, for a traced call's frame coding.
          const codingAt = this.options.frameCoding?.active() ? diagnosticClock() : undefined;
          const frame = decodeFrame(
            this.body,
            this.bodyIsBinary,
            this.limits.timeoutMs,
            this.options.lease === "accept" ? this.transfers : undefined,
          );
          const coding =
            codingAt === undefined
              ? undefined
              : {
                  startedAt: codingAt,
                  endedAt: diagnosticClock(),
                  ...(codingArrival !== undefined && { arrivedAt: codingArrival }),
                };
          this.body = undefined;
          this.receive(
            frame,
            bytes,
            receivedAt === undefined
              ? undefined
              : { receivedAt, decodedAt: diagnosticClock(), bytes },
            coding,
          );
        }
      }
    } catch (error) {
      this.terminate(safeError(error, "invalid"), "protocol");
    }
  }

  private receive(
    frame: RpcFrame,
    bytes: number,
    received?: FrameReceipt,
    coding?: FrameCoding,
  ): void {
    // Diagnostics only (#1519): a traced call's frame decode, a request by its payload's call,
    // a reply or stream record by the call this side made. A reporting peer starts a traced
    // request's totals with its decode when it dispatches it.
    const diagnosticCallId = !coding
      ? undefined
      : frame.t === "request"
        ? this.options.frameCoding?.request(frame.payload)
        : frame.t === "reply" || frame.t === "error" || frame.t === "data"
          ? this.outgoing.get(frame.id)?.diagnosticCallId
          : undefined;
    if (coding && frame.t !== "request")
      this.recordCoding(diagnosticCallId, coding.startedAt, coding.endedAt);
    else if (coding && diagnosticCallId !== undefined && !this.options.frameCoding?.report)
      publishStage(diagnosticCallId, "frame-coding", coding.startedAt, coding.endedAt);
    switch (frame.t) {
      case "data": {
        if (frame.id > this.lastSent) throw new IsolatedRpcError("invalid");
        const pending = this.outgoing.get(frame.id);
        if (!pending || pending.cancellation) return;
        if (!pending.reader) throw new IsolatedRpcError("invalid");
        pending.reader.data(frame.payload);
        if (received) this.publishReceived("data", frame.id, received);
        return;
      }
      case "credit": {
        if (frame.id > this.lastReceived) throw new IsolatedRpcError("invalid");
        const ctrl = this.incoming.get(frame.id);
        if (!ctrl || ctrl.signal.aborted) return;
        const writer = this.writers.get(frame.id);
        if (!writer) throw new IsolatedRpcError("invalid");
        writer.credit(frame.bytes, frame.events);
        return;
      }
      case "request": {
        if (frame.id <= this.lastReceived) throw new IsolatedRpcError("invalid");
        this.lastReceived = frame.id;
        const reserved = this.options.reservedCallback?.(frame.method, frame.payload);
        if (
          reserved
            ? this.incomingControls.has(reserved)
            : this.options.waits?.methods.has(frame.method)
              ? this.waiting.size >= this.options.waits.inFlight
              : this.incoming.size - this.waiting.size - this.incomingControls.size >=
                this.limits.inFlight
        ) {
          this.writeOrClose({ v: VERSION, t: "error", id: frame.id, code: "overloaded" });
          this.options.onOverloaded?.("in_flight", frame.method);
          return;
        }
        const upload = this.options.uploadSignal?.(frame.method, frame.payload);
        const budget = this.options.requestBudget;
        if (budget?.take(bytes, !!upload) === false) {
          if (upload && budget.waitForUpload) {
            void this.dispatch(frame, reserved, received, diagnosticCallId, coding, {
              bytes,
              upload,
            });
            return;
          }
          this.writeOrClose({ v: VERSION, t: "error", id: frame.id, code: "overloaded" });
          this.options.onOverloaded?.("budget", frame.method);
          return;
        }
        void this.dispatch(frame, reserved, received, diagnosticCallId, coding);
        return;
      }
      case "cancel":
        if (frame.id > this.lastReceived) throw new IsolatedRpcError("invalid");
        this.incoming.get(frame.id)?.abort(new IsolatedRpcError(frame.code ?? "cancelled"));
        return;
      case "renew": {
        // only a peer that accepts leases honours renewals; any other gets a protocol error
        if (this.options.lease !== "accept" || frame.id > this.lastReceived) {
          throw new IsolatedRpcError("invalid");
        }
        const ctrl = this.incoming.get(frame.id);
        // a renewal racing the call's end is harmless
        if (!ctrl || ctrl.signal.aborted) return;
        const term = this.transferTerms.get(frame.id);
        let duration = frame.timeoutMs;
        if (term) {
          const now = performance.now();
          if (now >= term.expiresAt) {
            ctrl.abort(new IsolatedRpcError("deadline"));
            return;
          }
          term.expiresAt = Math.min(term.hardAt, now + duration);
          duration = Math.ceil(term.expiresAt - now);
        }
        clearTimeout(this.incomingTimers.get(frame.id));
        this.incomingTimers.set(
          frame.id,
          setTimeout(() => ctrl.abort(new IsolatedRpcError("deadline")), duration),
        );
        return;
      }
      case "reply":
      case "error": {
        if (frame.id > this.lastSent) throw new IsolatedRpcError("invalid");
        const live = this.outgoing.get(frame.id);
        if (live?.replied) throw new IsolatedRpcError("invalid");
        // a reporting peer's traced callback: its answer's arrival and decode (#2307)
        if (live?.hop && coding && frame.t === "reply") {
          if (coding.arrivedAt !== undefined) live.hop.arrivedAt = coding.arrivedAt;
          live.hop.decodeAt = coding.startedAt;
          live.hop.decodedAt = coding.endedAt;
        }
        // the child's side of a traced call's frame coding (#1519): published before the call
        // settles; one the kernel did not trace is dropped
        if (frame.frameCoding && live?.diagnosticCallId !== undefined)
          this.publishChildCoding(live.diagnosticCallId, frame.frameCoding);
        if (
          (frame.pgAcquire || frame.pgAcquireFailed || frame.pgAcquireDropped !== undefined) &&
          live
        ) {
          if (!live.pgAcquire) throw new IsolatedRpcError("invalid");
          try {
            live.pgAcquire({
              samples: frame.pgAcquire ?? [],
              failed: frame.pgAcquireFailed ?? [],
              dropped: frame.pgAcquireDropped ?? 0,
            });
          } catch {
            // metrics must leave the call's outcome intact
          }
        }
        if (frame.t === "reply" && live?.reader && !live.cancellation) {
          live.replied = true;
          live.reader.finish(frame.payload);
          if (received) this.publishReply(frame.id, received);
          return;
        }
        // A terminal frame already acknowledges handler exit. Do not send a new cancellation
        // or start grace on a late error. Preserve a cancellation recorded before the frame.
        const pending = this.takeOutgoing(frame.id);
        if (pending?.cancellation) pending.reject(pending.cancellation);
        else if (pending?.transferExpired?.()) pending.reject(new IsolatedRpcError("deadline"));
        else if (frame.t === "reply") pending?.resolve(frame.payload);
        else
          pending?.reject(
            this.options.acceptErrorDetail ? frameError(frame) : new IsolatedRpcError(frame.code),
          );
        if (received && pending) this.publishReply(frame.id, received);
      }
    }
  }

  private publishChildCoding(callId: string, report: RpcFrameCodingReport): void {
    if (this.options.frameCoding?.report || !isolationChildFrameCodingDiagnostics.hasSubscribers)
      return;
    isolationChildFrameCodingDiagnostics.publish({
      callId,
      ms: report.ms,
      frames: report.frames,
      ...(report.firstDataMs !== undefined && { firstDataMs: report.firstDataMs }),
      ...(report.callbacks && { callbacks: report.callbacks }),
      ...(report.request && { request: report.request }),
    } satisfies IsolatedChildFrameCodingDiagnostic);
  }

  /**
   * One frame's encode or decode for a traced call (#1519): a stage on the kernel, a reporting
   * peer's request totals otherwise (only while that request is handled). `record`: a stream
   * record this side wrote, whose first one closes the stream's first-record coding.
   */
  private recordCoding(
    callId: string | undefined,
    startedAt: number,
    endedAt: number,
    record?: boolean,
  ): void {
    if (callId === undefined) return;
    if (!this.options.frameCoding?.report) {
      publishStage(callId, "frame-coding", startedAt, endedAt);
      return;
    }
    const totals = this.coding.get(callId);
    if (!totals) return;
    totals.ms += endedAt - startedAt;
    totals.frames++;
    if (record && totals.firstDataMs === undefined) totals.firstDataMs = totals.ms;
  }

  /**
   * A reporting peer's frame coding of a traced request, its terminal frame's own encode
   * included: that frame is encoded once more to time it, since the report rides on it. Undefined
   * when the frame does not encode; the frame then goes without a report.
   */
  private sealCoding(totals: CodingTotals, terminal: RpcFrame): RpcFrameCodingReport | undefined {
    const at = diagnosticClock();
    try {
      encodeFrame(terminal, this.limits.frameBytes, this.limits.frameBytes);
    } catch {
      return undefined;
    }
    const ms = Math.min(totals.ms + diagnosticClock() - at, FRAME_CODING_MAX_MS);
    return {
      ms,
      frames: Math.min(totals.frames + 1, FRAME_CODING_MAX_FRAMES),
      ...(totals.firstDataMs !== undefined && {
        firstDataMs: Math.min(totals.firstDataMs, FRAME_CODING_MAX_MS),
      }),
      ...(totals.callbacks && { callbacks: boundedHops(totals.callbacks) }),
      ...(totals.request && { request: boundedRequest(totals.request) }),
    };
  }

  /** A reply to this side's call reached its caller (diagnostics only). */
  private publishReply(id: number, received: FrameReceipt): void {
    this.publishReceived("reply", id, received);
  }

  /** A reply or stream record for this side's call reached its caller (diagnostics only). */
  private publishReceived(kind: "reply" | "data", id: number, received: FrameReceipt): void {
    isolationRpcFrameDiagnostics.publish({
      lane: this.options.diagnosticLane ?? null,
      kind,
      id,
      method: null,
      ...received,
      dispatchedAt: null,
      settledAt: diagnosticClock(),
      encodedAt: null,
      writtenAt: null,
    } satisfies IsolatedRpcFrameDiagnostic);
  }

  private async dispatch(
    frame: RpcRequest,
    reserved?: ReservedRpcSlot,
    received?: FrameReceipt,
    diagnosticCallId?: string,
    decoded?: FrameCoding,
    wait?: { bytes: number; upload: AbortSignal },
  ): Promise<void> {
    // a reporting peer's traced request: its totals start with its own decode (#1519)
    const reporting =
      diagnosticCallId !== undefined && decoded && this.options.frameCoding?.report === true;
    if (reporting && decoded)
      this.coding.set(diagnosticCallId, { ms: decoded.endedAt - decoded.startedAt, frames: 1 });
    // the kernel's side of a traced call's brokered callback (#2307, diagnostics only): its
    // chunk's arrival to its decode, its decode to its handler, the handler, and the handler's
    // end to its answer's write; stamped only for a request decoded while stages are listened to
    const kernelHop = !reporting && diagnosticCallId !== undefined ? decoded : undefined;
    const stamped = kernelHop !== undefined || (reporting && decoded?.arrivedAt !== undefined);
    let handleAt: number | undefined;
    let settledAt: number | undefined;
    const publishHop = (written: boolean) => {
      if (!kernelHop || diagnosticCallId === undefined) return;
      publishStage(diagnosticCallId, "callback-read", kernelHop.arrivedAt, kernelHop.startedAt);
      publishStage(diagnosticCallId, "callback-dispatch", kernelHop.endedAt, handleAt);
      if (handleAt !== undefined)
        publishStage(diagnosticCallId, "callback-handle", handleAt, settledAt);
      if (written) publishStage(diagnosticCallId, "callback-reply", settledAt);
    };
    // Diagnostics only: the request's handling and its terminal frame's write.
    const trace: IsolatedRpcFrameDiagnostic | undefined = received && {
      lane: this.options.diagnosticLane ?? null,
      kind: "request",
      id: frame.id,
      method: rpcMethodClass(frame.method),
      ...received,
      dispatchedAt: null,
      settledAt: null,
      encodedAt: null,
      writtenAt: null,
    };
    const ctrl = new AbortController();
    if (frame.hardMs !== undefined) {
      const now = performance.now();
      this.transferTerms.set(frame.id, {
        hardAt: now + frame.hardMs,
        expiresAt: now + frame.timeoutMs,
      });
    }
    this.incomingTimers.set(
      frame.id,
      setTimeout(() => ctrl.abort(new IsolatedRpcError("deadline")), frame.timeoutMs),
    );
    // Every terminal frame acknowledges that the handler has exited.
    const clear = () => {
      clearTimeout(this.incomingTimers.get(frame.id));
      this.incomingTimers.delete(frame.id);
      this.transferTerms.delete(frame.id);
    };
    ctrl.signal.addEventListener("abort", clear, { once: true });
    this.incoming.set(frame.id, ctrl);
    if (reserved) this.incomingControls.add(reserved);
    else if (this.options.waits?.methods.has(frame.method)) this.waiting.add(frame.id);
    let terminal: RpcFrame;
    // what the handler attaches to the terminal frame, whichever it turns out to be
    const attached: RpcTerminal = {};
    if (stamped) handleAt = diagnosticClock();
    try {
      if (wait) {
        // Incoming cancellation, timeout and peer close are already armed. Do not stall
        // reading replies or acquire a serving callback permit until the charge succeeds.
        const life = linkSignals([ctrl.signal, wait.upload]);
        try {
          const budget = this.options.requestBudget;
          if (!budget?.waitForUpload) throw new IsolatedRpcError("overloaded");
          await budget.waitForUpload(wait.bytes, life.signal);
          if (life.signal.aborted) throw new IsolatedRpcError("cancelled");
        } catch (error) {
          if (error instanceof IsolatedRpcError && error.code === "overloaded")
            this.options.onOverloaded?.("budget", frame.method);
          throw error;
        } finally {
          life.dispose();
        }
      }
      const handler = (this.accepted ?? this.options.streams)?.get(frame.method);
      let result: unknown;
      if (handler) {
        const writer = new StreamWriter(ctrl, (payload) =>
          this.write({ v: VERSION, t: "data", id: frame.id, payload }, undefined, diagnosticCallId),
        );
        this.writers.set(frame.id, writer);
        if (trace) trace.dispatchedAt = diagnosticClock();
        try {
          await handler(frame.payload, ctrl.signal, writer);
          result = writer.finish();
        } finally {
          writer.dispose();
          this.writers.delete(frame.id);
        }
      } else {
        if (!this.options.handle) throw new IsolatedRpcError("refused");
        if (trace) trace.dispatchedAt = diagnosticClock();
        result = await this.options.handle(frame.method, frame.payload, ctrl.signal, attached);
      }
      terminal = { v: VERSION, t: "reply", id: frame.id, payload: result ?? null };
    } catch (error) {
      const code = safeError(error, "failed").code;
      // a failed initialize is an IsolatedRpcError already: its cause is the child's to describe
      const detail =
        (code === "failed" && !(error instanceof IsolatedRpcError)) ||
        code === "initialization_failed"
          ? sanitizeChildErrorDetail(this.options.errorDetail?.(error))
          : undefined;
      terminal = {
        v: VERSION,
        t: "error",
        id: frame.id,
        code,
        ...(detail !== undefined && { detail }),
      };
    } finally {
      if (trace) trace.settledAt = diagnosticClock();
      if (stamped) settledAt = diagnosticClock();
      // Check both handler outcomes before clear drops the live term. An earlier abort
      // already removed the term and its reason takes precedence below.
      const term = this.transferTerms.get(frame.id);
      if (term && performance.now() >= term.expiresAt) ctrl.abort(new IsolatedRpcError("deadline"));
      clear();
      this.incoming.delete(frame.id);
      if (reserved) this.incomingControls.delete(reserved);
      this.waiting.delete(frame.id);
    }
    const totals = reporting ? this.coding.get(diagnosticCallId) : undefined;
    if (reporting) this.coding.delete(diagnosticCallId);
    // the request's own way to its handler's end, on the report (#2307)
    if (
      totals &&
      decoded?.arrivedAt !== undefined &&
      handleAt !== undefined &&
      settledAt !== undefined
    ) {
      totals.request = {
        arrivedAt: decoded.arrivedAt,
        readMs: Math.max(0, decoded.startedAt - decoded.arrivedAt),
        decodeMs: Math.max(0, decoded.endedAt - decoded.startedAt),
        dispatchMs: Math.max(0, handleAt - decoded.endedAt),
        handleMs: Math.max(0, settledAt - handleAt),
      };
    }
    if (this.closed) {
      if (trace) isolationRpcFrameDiagnostics.publish(trace);
      publishHop(false);
      return;
    }
    if (ctrl.signal.aborted) {
      terminal = {
        v: VERSION,
        t: "error",
        id: frame.id,
        code: safeError(ctrl.signal.reason, "cancelled").code,
      };
    }
    const { pgAcquire, pgAcquireFailed: failed, pgAcquireDropped: dropped } = attached;
    const waits =
      !!(pgAcquire?.length || failed?.length || dropped !== undefined) &&
      (terminal.t === "reply" || terminal.t === "error");
    // A lost metric must never fail the call. A frame that would not fit with its waits, at
    // the frame limit or under write-buffer pressure (the room left before the peer's write
    // limit), goes without them and counts them as dropped (a few bytes); only if even that
    // does not fit, plain. A traced request's frame coding goes first and is dropped first.
    // an untraced frame without waits allocates nothing here
    let attempts: (RpcTerminal & { frameCoding?: RpcFrameCodingReport })[] | undefined = waits
      ? [
          {
            ...(pgAcquire?.length && { pgAcquire }),
            ...(failed?.length && { pgAcquireFailed: failed }),
            ...(dropped && { pgAcquireDropped: dropped }),
          },
          {
            pgAcquireDropped: pgAcquireDropped(
              (dropped ?? 0) + (pgAcquire?.length ?? 0) + (failed?.length ?? 0),
            ),
          },
        ]
      : undefined;
    const frameCoding = totals && this.sealCoding(totals, { ...terminal, ...attempts?.[0] });
    if (frameCoding) attempts = [{ ...attempts?.[0], frameCoding }, ...(attempts ?? [])];
    if (attempts) {
      for (const fields of attempts) {
        try {
          this.write({ ...terminal, ...fields }, trace, diagnosticCallId);
          if (trace) isolationRpcFrameDiagnostics.publish(trace);
          publishHop(true);
          return;
        } catch {
          // try the smaller frame
        }
      }
    }
    this.writeOrClose(terminal, trace, diagnosticCallId);
    if (trace) isolationRpcFrameDiagnostics.publish(trace);
    publishHop(!this.closed);
  }

  private writeOrClose(
    frame: RpcFrame,
    trace?: IsolatedRpcFrameDiagnostic,
    diagnosticCallId?: string,
  ): void {
    try {
      this.write(frame, trace, diagnosticCallId);
    } catch (error) {
      this.terminate(safeError(error, "failed"), "pressure");
    }
  }

  private write(
    frame: RpcFrame,
    trace?: IsolatedRpcFrameDiagnostic,
    diagnosticCallId?: string,
    stamps?: WriteStamps,
  ): void {
    if (this.failure) throw this.failure;
    const remaining = Math.min(
      this.limits.frameBytes,
      this.limits.writeBytes - this.output.writableLength - HEADER_BYTES,
    );
    if (remaining < 1) throw new IsolatedRpcError("overloaded");
    // Diagnostics only (#1519): a traced call's frame encode.
    const codingAt =
      diagnosticCallId !== undefined && this.options.frameCoding?.active()
        ? diagnosticClock()
        : undefined;
    const encoded = encodeFrame(frame, this.limits.frameBytes, remaining);
    if (codingAt !== undefined) {
      const encodedAt = diagnosticClock();
      this.recordCoding(diagnosticCallId, codingAt, encodedAt, frame.t === "data");
      if (stamps) {
        stamps.encodeAt = codingAt;
        stamps.encodedAt = encodedAt;
      }
    }
    if (trace) trace.encodedAt = diagnosticClock();
    this.output.write(encoded);
    if (trace) trace.writtenAt = diagnosticClock();
    if (stamps && codingAt !== undefined) stamps.writtenAt = diagnosticClock();
    if (isolationRpcFrameDiagnostics.hasSubscribers) {
      // Diagnostics only: every frame this side wrote (#1519 hardware-derived expectations).
      const at = diagnosticClock();
      isolationRpcFrameDiagnostics.publish({
        lane: this.options.diagnosticLane ?? null,
        kind: "sent",
        frame: frame.t,
        id: frame.id,
        method: frame.t === "request" ? rpcMethodClass(frame.method) : null,
        bytes: encoded.length,
        receivedAt: at,
        decodedAt: at,
        dispatchedAt: null,
        settledAt: null,
        encodedAt: at,
        writtenAt: at,
      } satisfies IsolatedRpcFrameDiagnostic);
    }
  }
}

/** A report's callback sums within the bounds its decode checks. */
function boundedHops(hops: RpcCallbackHops): RpcCallbackHops {
  const ms = (value: number) => Math.min(value, FRAME_CODING_MAX_MS);
  return {
    count: Math.min(hops.count, FRAME_CODING_MAX_FRAMES),
    preMs: ms(hops.preMs),
    writeMs: ms(hops.writeMs),
    waitMs: ms(hops.waitMs),
    readMs: ms(hops.readMs),
    resumeMs: ms(hops.resumeMs),
  };
}

/** A report's request stamps within the bounds its decode checks. */
function boundedRequest(hop: RpcRequestHop): RpcRequestHop {
  const ms = (value: number) => Math.min(value, FRAME_CODING_MAX_MS);
  return {
    arrivedAt: hop.arrivedAt,
    readMs: ms(hop.readMs),
    decodeMs: ms(hop.decodeMs),
    dispatchMs: ms(hop.dispatchMs),
    handleMs: ms(hop.handleMs),
  };
}

/**
 * The kernel's own traced unary call settled (#2307): its request's write (from the call, its
 * encode included), its reply's chunk arrival to the decode, and the decode to this continuation.
 */
function publishCallHop(hop: CallbackHop): void {
  const { callId, enteredAt, writtenAt, arrivedAt, decodeAt, decodedAt } = hop;
  if (writtenAt === undefined || arrivedAt === undefined || decodeAt === undefined) return;
  publishStage(callId, "invoke-write", enteredAt, writtenAt);
  publishStage(callId, "reply-read", arrivedAt, decodeAt);
  publishStage(callId, "reply-resume", decodedAt);
}

function safeError(error: unknown, fallback: IsolatedRpcErrorCode): IsolatedRpcError {
  return new IsolatedRpcError(error instanceof IsolatedRpcError ? error.code : fallback);
}
