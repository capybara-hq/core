import { LOOP_WINDOW_MS, LoopSaturation } from "./loop-saturation.js";
import { IsolatedRpcError } from "./rpc.js";

/** Local attribution only. The RPC error code remains overloaded. */
export class CallbackRefusal extends IsolatedRpcError {
  constructor(
    readonly source:
      | "hard_limit"
      | "principal_queue"
      | "total_queue"
      | "queue_timeout"
      | "principal_limit"
      | "read_quota",
  ) {
    super("overloaded");
  }
}

/**
 * Brokered callback admission for one isolated extension on one replica (plan 2.2h).
 *
 * The kernel event loop is shared by every lane of the replica. One principal's callbacks can
 * keep it busy enough that every other principal's callbacks queue behind them, while the
 * callbacks in flight stay far below the hard limit. So fairness acts on the dispatch rate, and
 * only while the loop is saturated:
 *
 * - Each principal (org and principal key) holds `principalLimit` permits, whatever the
 *   utilization (#1519). A callback within its principal's permits is owed a place: when the
 *   extension is full it waits instead of being refused, and the next freed callback goes to it.
 * - Over its permits a principal may borrow while nobody else waits and the extension keeps
 *   `principalLimit` callbacks free; a waiting principal stops all borrowing, so borrowed
 *   callbacks return to the others as they end. A release hands the freed callback to the next
 *   waiting principal in turn.
 * - Waits for remote bytes (stream reads) take no permit: they hold no loop work, and the
 *   principal's other callbacks must not queue behind them ({@link AdmitOptions.permit}).
 * - Borrowed callbacks and stream reads together stay within `principalLimit` (at most half the
 *   extension), so one principal holds at most twice its permits and the rest of the extension
 *   stays open to the others.
 * - Stream reads may wait without end (an idle event stream), so across all principals they
 *   hold at most half the extension ({@link CallbackScheduler.readQuota}), and one principal at
 *   most half of that: reads of many principals never fill the callbacks every other call needs.
 *   A read over either waits.
 * - Below the event-loop utilization target, a callback within its principal's limit is
 *   dispatched at once.
 * - Above it, while a window dispatched at least {@link CALLBACK_MIN_RATE} callbacks, the
 *   dispatch rate per window follows AIMD on the measured utilization, never below that floor, and
 *   the window's rate is split max-min between principals: a principal asking less than the fair
 *   share is served at once, and the rest wait in per-principal queues drained round robin.
 *
 * All state is in process memory and bounded; utilization is sampled when a callback arrives
 * or a queued one is due, and a timer runs only while callbacks wait.
 */

export const CALLBACK_WINDOW_MS = LOOP_WINDOW_MS;
/** Callbacks of one principal that may wait per extension and replica. */
export const CALLBACK_QUEUE_PER_PRINCIPAL = 64;
/** Callbacks that may wait per extension and replica. */
export const CALLBACK_QUEUE_TOTAL = 256;
/** Longest wait before a queued callback is refused as overloaded. */
export const CALLBACK_MAX_WAIT_MS = 2_000;
const DECREASE = 0.8;
const INCREASE = 0.1;
/** Control stops once utilization falls below this fraction of the target. */
const RELEASE_FRACTION = 0.6;
/** AIMD never cuts below this fraction of the dispatch rate at which control started. */
const MIN_RATE_FRACTION = 0.5;
/**
 * Callbacks per window under which the scheduler never controls the rate, and the lowest rate it
 * sets (#1519). Fewer callbacks than this cannot be what saturates the loop: a short spike from
 * other work (GC, a lane start) once cut members' sequential callbacks to a few per window, each
 * waiting a whole window (222 ms measured with no heavy principal on load2).
 */
export const CALLBACK_MIN_RATE = 16;

export interface CallbackSchedulerOptions {
  /** In-flight callbacks per extension and replica; above it a callback is refused at once. */
  hardLimit: number;
  /**
   * In-flight callbacks per principal, extension and replica (read at each admission, so a hot
   * change applies at once); a callback over it waits. Without it, only the hard limit applies.
   */
  principalLimit?: () => number;
  /** Event-loop utilization (0–1) above which the dispatch rate is controlled. */
  target: () => number;
  /** Event-loop utilization since the previous call (0–1). */
  utilization?: () => number;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** The utilization windows to follow; built from `target`, `utilization` and `now` if absent. */
  saturation?: LoopSaturation;
}

export interface AdmitOptions {
  /**
   * Whether the callback takes one of its principal's permits (default true). A wait for remote
   * bytes passes false: it still counts against the hard limit and the rate.
   */
  permit?: boolean;
}

export interface CallbackAdmission {
  release: () => void;
  /** Milliseconds the callback waited in the scheduler's queue (0 when dispatched at once). */
  waitedMs: number;
}

interface Waiter {
  principal: string;
  /** Its queue: the principal's, or the principal's stream reads' (`principal\u0001read`). */
  queue: string;
  permit: boolean;
  queuedAt: number;
  expiresAt: number;
  resolve: (admission: CallbackAdmission) => void;
  reject: (error: Error) => void;
  detach: () => void;
}

export class CallbackScheduler {
  private inFlight = 0;
  /** In-flight callbacks per principal; a principal without one has no entry. */
  private readonly held = new Map<string, number>();
  /** In-flight stream reads per principal; a principal without one has no entry. */
  private readonly reads = new Map<string, number>();
  /** In-flight stream reads of every principal. */
  private readsTotal = 0;
  /** Waiting callbacks per principal (both its queues), and the waiting ones of each kind. */
  private readonly waitingOf = new Map<string, number>();
  private readonly waitingPermits = new Map<string, number>();
  private readonly waitingReads = new Map<string, number>();
  private waitingPermitsTotal = 0;
  private waitingReadsTotal = 0;
  /** Dispatches and arrivals per principal in the current window. */
  private dispatched = new Map<string, number>();
  private demand = new Map<string, number>();
  private dispatchedTotal = 0;
  /** Undefined while the loop is below its target: no rate control. */
  private rate: number | undefined;
  /** The lowest rate AIMD may reach in the current control period. */
  private floor = 0;
  /** Max-min fair share per principal for the current window, with control on. */
  private share = Number.POSITIVE_INFINITY;
  private readonly queues = new Map<string, Waiter[]>();
  private queued = 0;
  private timer: unknown;
  private readonly saturation: LoopSaturation;

  constructor(private readonly options: CallbackSchedulerOptions) {
    this.saturation =
      options.saturation ??
      new LoopSaturation({
        target: options.target,
        ...(options.utilization && { utilization: options.utilization }),
        ...(options.now && { now: options.now }),
      });
    this.saturation.onWindow((utilization, target) => this.closeWindow(utilization, target));
  }

  private now(): number {
    return this.saturation.now();
  }

  /** Whether dispatch is rate controlled (for tests and metrics). */
  get controlled(): boolean {
    return this.rate !== undefined;
  }

  get waiting(): number {
    return this.queued;
  }

  /** Permit callbacks of `principal` in flight (for tests and metrics). */
  inFlightOf(principal: string): number {
    return this.held.get(principal) ?? 0;
  }

  /** Stream reads of `principal` in flight (for tests and metrics). */
  readsOf(principal: string): number {
    return this.reads.get(principal) ?? 0;
  }

  /**
   * Admits one callback of `principal`. Resolves at once below saturation; otherwise it may
   * wait until `deadlineAt` (performance.now() clock) or the scheduler's maximum wait.
   */
  admit(
    principal: string,
    signals: readonly (AbortSignal | undefined)[] = [],
    deadlineAt?: number,
    options: AdmitOptions = {},
  ): CallbackAdmission | Promise<CallbackAdmission> {
    const permit = options.permit ?? true;
    // The signals are only listened to while the callback waits: no allocation on the fast path.
    if (signals.some((signal) => signal?.aborted)) throw new IsolatedRpcError("cancelled");
    const now = this.now();
    this.saturation.advance(now);
    // A callback within its principal's permits waits for a full extension; any other is refused.
    const owed =
      permit && this.options.principalLimit !== undefined && this.withinPermits(principal);
    if (this.inFlight >= this.options.hardLimit && !owed) throw new CallbackRefusal("hard_limit");
    this.count(this.demand, principal);
    // Another principal's queue never holds up one that is within its own share, and a
    // principal's waiting stream reads never hold up its other callbacks.
    const queue = permit ? principal : `${principal}\u0001read`;
    if (!this.queues.has(queue) && this.allowed(principal, permit))
      return this.dispatch(principal, 0, permit);
    const own = this.queues.get(queue);
    // The principal's bound counts both its queues.
    const ownWaiting = this.waitingOf.get(principal) ?? 0;
    if (ownWaiting >= CALLBACK_QUEUE_PER_PRINCIPAL || this.queued >= CALLBACK_QUEUE_TOTAL)
      throw new CallbackRefusal(
        ownWaiting >= CALLBACK_QUEUE_PER_PRINCIPAL ? "principal_queue" : "total_queue",
      );
    return new Promise<CallbackAdmission>((resolve, reject) => {
      const onAbort = () => {
        if (this.remove(waiter)) reject(new IsolatedRpcError("cancelled"));
      };
      const waiter: Waiter = {
        principal,
        queue,
        permit,
        queuedAt: now,
        expiresAt: Math.min(deadlineAt ?? Number.POSITIVE_INFINITY, now + CALLBACK_MAX_WAIT_MS),
        resolve,
        reject,
        detach: () => {
          for (const signal of signals) signal?.removeEventListener("abort", onAbort);
        },
      };
      for (const signal of signals) signal?.addEventListener("abort", onAbort, { once: true });
      if (own) own.push(waiter);
      else this.queues.set(queue, [waiter]);
      this.queued++;
      this.countWaiting(waiter, 1);
      this.arm();
    });
  }

  private count(map: Map<string, number>, principal: string): void {
    map.set(principal, (map.get(principal) ?? 0) + 1);
  }

  private principalLimit(): number {
    const limit = this.options.principalLimit?.() ?? this.options.hardLimit;
    return Math.max(1, Math.min(this.options.hardLimit, Math.floor(limit)));
  }

  private withinPermits(principal: string): boolean {
    return (this.held.get(principal) ?? 0) < this.principalLimit();
  }

  /** How many callbacks a principal may borrow over its permits plus its stream reads. */
  private principalBound(): number {
    const limit = this.principalLimit();
    return Math.max(1, Math.min(limit, Math.floor(this.options.hardLimit / 2)));
  }

  /** Callbacks of `principal` that count against its bound: borrowed ones and stream reads. */
  private beyondPermits(principal: string): number {
    const borrowed = Math.max(0, (this.held.get(principal) ?? 0) - this.principalLimit());
    return borrowed + (this.reads.get(principal) ?? 0);
  }

  /** Stream reads the extension may hold at once: half its callbacks. */
  get readQuota(): number {
    return Math.max(1, Math.floor(this.options.hardLimit / 2));
  }

  /** Stream reads one principal may hold at once: half the extension's read quota. */
  private principalReads(): number {
    return Math.max(1, Math.floor(this.readQuota / 2));
  }

  /** Whether `principal`'s own limits hold it back (not the rate or the hard limit). */
  private overPermits(principal: string, permit = true): boolean {
    if (permit && this.withinPermits(principal)) return false;
    if (this.beyondPermits(principal) >= this.principalBound()) return true;
    // Stream reads within the bound are the principal's own; they never wait for others.
    if (!permit) return (this.reads.get(principal) ?? 0) >= this.principalReads();
    // Work conserving: a principal alone may borrow while a newcomer still finds `limit` free
    // callbacks; anyone waiting stops borrowing, so freed callbacks go to the waiters.
    return (
      this.othersWaiting(principal) ||
      this.inFlight >= this.options.hardLimit - this.principalLimit()
    );
  }

  private countWaiting(waiter: Waiter, delta: 1 | -1): void {
    const add = (map: Map<string, number>) => {
      const next = (map.get(waiter.principal) ?? 0) + delta;
      if (next > 0) map.set(waiter.principal, next);
      else map.delete(waiter.principal);
    };
    add(this.waitingOf);
    if (waiter.permit) {
      add(this.waitingPermits);
      this.waitingPermitsTotal += delta;
    } else {
      add(this.waitingReads);
      this.waitingReadsTotal += delta;
    }
  }

  /**
   * Whether another principal waits for a callback a release could hand it (#1519). A waiter held
   * back only by its own principal's limits (a read at its principal's read limit, a callback past
   * its principal's borrow bound) or a read held back by the read quota waits for its own
   * principal's callbacks to end, not for borrowed ones, so it does not stop borrowing. The
   * counters answer the common cases; only then are the waiting principals (at most the queue
   * bound) checked.
   */
  private othersWaiting(principal: string): boolean {
    const permits = this.waitingPermitsTotal - (this.waitingPermits.get(principal) ?? 0);
    const reads =
      this.readsTotal < this.readQuota
        ? this.waitingReadsTotal - (this.waitingReads.get(principal) ?? 0)
        : 0;
    if (permits <= 0 && reads <= 0) return false;
    if (permits > 0) {
      for (const other of this.waitingPermits.keys()) {
        if (other !== principal && this.servable(other, true)) return true;
      }
    }
    if (reads > 0) {
      for (const other of this.waitingReads.keys()) {
        if (other !== principal && this.servable(other, false)) return true;
      }
    }
    return false;
  }

  /** Whether a released callback could serve a waiter of `principal` of this kind. */
  private servable(principal: string, permit: boolean): boolean {
    if (permit && this.withinPermits(principal)) return true;
    if (this.beyondPermits(principal) >= this.principalBound()) return false;
    return permit || (this.reads.get(principal) ?? 0) < this.principalReads();
  }

  private allowed(principal: string, permit = true): boolean {
    if (this.inFlight >= this.options.hardLimit) return false;
    if (!permit && this.readsTotal >= this.readQuota) return false;
    if (this.overPermits(principal, permit)) return false;
    if (this.rate === undefined) return true;
    // A principal within its fair share is never held back: the window's rate only limits the
    // principals asking more than their share.
    // The share never exceeds the rate: when the last window's demand fit under it, no single
    // principal may take more than the whole window.
    if ((this.dispatched.get(principal) ?? 0) < Math.min(this.share, this.rate)) return true;
    return this.dispatchedTotal < this.rate;
  }

  private dispatch(principal: string, waitedMs: number, permit: boolean): CallbackAdmission {
    this.inFlight++;
    this.dispatchedTotal++;
    this.count(this.dispatched, principal);
    this.count(permit ? this.held : this.reads, principal);
    if (!permit) this.readsTotal++;
    let held = true;
    return {
      waitedMs,
      release: () => {
        if (!held) return;
        held = false;
        this.inFlight--;
        if (!permit) this.readsTotal--;
        const counts = permit ? this.held : this.reads;
        const remaining = (counts.get(principal) ?? 1) - 1;
        if (remaining > 0) counts.set(principal, remaining);
        else counts.delete(principal);
        if (this.queued > 0) this.drain(this.now());
      },
    };
  }

  /** At each window's close: adjusts the rate (AIMD) and starts the window's counts. */
  private closeWindow(utilization: number, target: number): void {
    const active = Math.max(1, this.demand.size);
    if (this.rate === undefined) {
      // Control starts only when callbacks are numerous enough to contend (CALLBACK_MIN_RATE).
      if (utilization > target && this.dispatchedTotal >= CALLBACK_MIN_RATE) {
        // Other work on the loop (streams, channels, GC) can keep utilization above the target
        // whatever the callback rate is: never cut below half the rate control started from.
        this.floor = Math.max(
          active,
          CALLBACK_MIN_RATE,
          Math.floor(this.dispatchedTotal * MIN_RATE_FRACTION),
        );
        this.rate = Math.max(this.floor, Math.floor(this.dispatchedTotal * DECREASE));
      }
    } else if (utilization > target) {
      this.rate = Math.max(this.floor, active, Math.floor(this.rate * DECREASE));
    } else if (utilization < target * RELEASE_FRACTION) {
      this.rate = undefined;
    } else {
      this.rate += Math.max(1, Math.ceil(this.rate * INCREASE));
    }
    this.share =
      this.rate === undefined ? Number.POSITIVE_INFINITY : fairShare(this.demand, this.rate);
    this.dispatched = new Map();
    this.demand = new Map();
    this.dispatchedTotal = 0;
    // Callbacks still queued remain demand in the new window.
    for (const waiters of this.queues.values()) {
      const principal = waiters[0]?.principal;
      if (principal !== undefined)
        this.demand.set(principal, (this.demand.get(principal) ?? 0) + waiters.length);
    }
  }

  private expiryReason(
    principal: string,
    permit: boolean,
  ): "principal_limit" | "read_quota" | "queue_timeout" {
    if (this.overPermits(principal, permit)) return "principal_limit";
    if (!permit && this.readsTotal >= this.readQuota) return "read_quota";
    return "queue_timeout";
  }

  private stepQueue(queue: string, now: number): boolean {
    const waiter = this.queues.get(queue)?.[0];
    if (!waiter) return false;
    const { principal } = waiter;
    if (now >= waiter.expiresAt) {
      this.remove(waiter);
      // Attributed to the permits when they, not the rate, still hold the principal back.
      waiter.reject(new CallbackRefusal(this.expiryReason(principal, waiter.permit)));
      return true;
    }
    if (!this.allowed(principal, waiter.permit)) return false;
    this.remove(waiter);
    // The served principal moves to the back, so the next turn starts with the one after it.
    const rest = this.queues.get(queue);
    if (rest) {
      this.queues.delete(queue);
      this.queues.set(queue, rest);
    }
    waiter.resolve(this.dispatch(principal, now - waiter.queuedAt, waiter.permit));
    return true;
  }

  /** Dispatches queued callbacks round robin by principal while the window allows. */
  private drain(now: number): void {
    this.saturation.advance(now);
    let progress = true;
    while (this.queued > 0 && progress) {
      progress = false;
      for (const queue of [...this.queues.keys()]) {
        if (this.stepQueue(queue, now)) progress = true;
      }
    }
    this.arm();
  }

  private remove(waiter: Waiter): boolean {
    const waiters = this.queues.get(waiter.queue);
    const index = waiters?.indexOf(waiter) ?? -1;
    if (!waiters || index === -1) return false;
    waiters.splice(index, 1);
    if (waiters.length === 0) this.queues.delete(waiter.queue);
    this.queued--;
    this.countWaiting(waiter, -1);
    waiter.detach();
    if (this.queued === 0) this.disarm();
    return true;
  }

  /** A timer wakes the queue at the next window or the next expiry, only while callbacks wait. */
  private arm(): void {
    this.disarm();
    if (this.queued === 0) return;
    const now = this.now();
    let next = this.saturation.windowStart + CALLBACK_WINDOW_MS;
    for (const waiters of this.queues.values()) {
      const first = waiters[0];
      if (first) next = Math.min(next, first.expiresAt);
    }
    const set = this.options.setTimer ?? ((run, ms) => setTimeout(run, ms).unref());
    this.timer = set(
      () => {
        this.timer = undefined;
        this.drain(this.now());
      },
      Math.max(0, next - now),
    );
  }

  private disarm(): void {
    if (this.timer === undefined) return;
    (this.options.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
  }
}

/**
 * The max-min fair share of `rate` among the demands: principals asking less than the share
 * get their demand, and the share is what each of the rest may use.
 */
export function fairShare(demand: ReadonlyMap<string, number>, rate: number): number {
  const asks = [...demand.values()].sort((a, b) => a - b);
  let remaining = rate;
  for (let index = 0; index < asks.length; index++) {
    const share = remaining / (asks.length - index);
    const ask = asks[index] as number;
    if (ask >= share) return Math.max(1, Math.floor(share));
    remaining -= ask;
  }
  return Number.POSITIVE_INFINITY;
}
