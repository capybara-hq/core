import { type IsolatedCapacity, STANDARD_CAPACITY } from "../../../config/capacity-presets.js";
import {
  type AdmitOptions,
  type CallbackAdmission,
  CallbackScheduler,
  type CallbackSchedulerOptions,
} from "../callback-scheduler.js";
import { laneIngressFactor } from "../child-ingress.js";
import { type DeviceControl, deviceControlFor } from "../child-protocol.js";
import { FairQueue } from "../fair-queue.js";
import { remainingCallMs } from "../lane-config.js";
import { laneSlots, type ServingLaneClass, type WorkKind } from "../lane-groups.js";
import { LoopSaturation } from "../loop-saturation.js";
import type { RejectionReason } from "../metrics.js";
import { type PreflightCause, type PreflightLimit, PreflightSlots } from "../preflight-slots.js";
import { AdaptivePrincipalCap } from "../principal-cap.js";
import { createRpcBudget, IsolatedRpcError, type ReservedRpcSlot, type RpcBudget } from "../rpc.js";
import { UnaryPacing } from "../unary-pacing.js";
import {
  CLEANUP_RETRY_MS,
  CRASH_HISTORY_MS,
  MAX_CLEANUP_RETRY_MS,
  type PendingRemoval,
  type ProcessKind,
  type ProcessLease,
  reservedSlot,
  SERVING_CALLBACKS_PER_EXTENSION,
  type ServingRole,
  type StartBudget,
  type StartKind,
  type UploadWaiter,
} from "./helpers.js";

/**
 * Every peer of this extension draws from a one-second frame and byte allowance. A stream-class
 * frame costs one quarter as much as a standard-class frame, even when the two classes overlap
 * during a revision cutover.
 */
class SharedIngress {
  private frames = 1;
  private bytes = 1;
  private updated = performance.now();
  private readonly uploads = new Set<UploadWaiter>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly limits: () => IsolatedCapacity) {}

  forClass(laneClass: ServingLaneClass, requests = false): RpcBudget {
    const factor = laneIngressFactor(laneClass) / (requests ? 2 : 1);
    const costs = (size: number) => {
      const limits = this.limits();
      return {
        frame: 1 / (limits.ingressFramesPerSecond * factor),
        bytes: size / (limits.ingressBytesPerSecond * factor),
      };
    };
    const charge = (size: number, spend: boolean) => {
      this.refill();
      const cost = costs(size);
      if (cost.bytes > 1 || cost.frame > 1) return Infinity;
      const deficit = Math.max(cost.frame - this.frames, cost.bytes - this.bytes);
      if (deficit > 1e-12) return Math.ceil(deficit * 1_000);
      if (spend) {
        this.frames = Math.max(0, this.frames - cost.frame);
        this.bytes = Math.max(0, this.bytes - cost.bytes);
      }
      return 0;
    };
    return {
      take: (size, upload) => (!upload || this.uploads.size === 0) && charge(size, true) === 0,
      retryAfter: (size) => Math.max(1, charge(size, false)),
      ...(requests && {
        waitForUpload: (size: number, signal: AbortSignal) =>
          costs(size).bytes <= 1
            ? this.enqueue(size, signal, () => charge(size, true))
            : Promise.reject(new IsolatedRpcError("overloaded")),
      }),
    };
  }

  /** One FIFO across all process leases and classes. A waiter retains one decoded
   * frame, capped at a control plus its RPC wrapper. Whole files keep their original
   * separate transfer reservations. An impossible frame cannot stall followers. */
  private enqueue(size: number, signal: AbortSignal, charge: () => number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) throw new IsolatedRpcError("cancelled");
      if (this.uploads.size >= 32 || size > 260 * 1024) throw new IsolatedRpcError("overloaded");
      const cancel = () => {
        waiter.finish(new IsolatedRpcError("cancelled"));
        this.drainUploads();
      };
      const waiter: UploadWaiter = {
        charge,
        finish: (error) => {
          this.uploads.delete(waiter);
          signal.removeEventListener("abort", cancel);
          if (error) reject(error);
          else resolve();
        },
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.uploads.add(waiter);
      if (this.uploads.size === 1) this.drainUploads();
    });
  }

  private drainUploads(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const waiter of this.uploads) {
      const delay = waiter.charge();
      if (!Number.isFinite(delay)) waiter.finish(new IsolatedRpcError("overloaded"));
      else if (delay === 0) waiter.finish();
      else {
        this.timer = setTimeout(() => this.drainUploads(), delay);
        this.timer.unref();
        return;
      }
    }
  }

  private refill(): void {
    const now = performance.now();
    const elapsed = Math.max(0, now - this.updated) / 1_000;
    this.updated = now;
    this.frames = Math.min(1, this.frames + elapsed);
    this.bytes = Math.min(1, this.bytes + elapsed);
  }
}

/** An `overloaded` refusal before the call reached a lane, with its reason for the metrics. */
export class IsolatedRejection extends IsolatedRpcError {
  declare readonly reason: RejectionReason;

  declare readonly retryAfterMs: number;

  /** For `preflight_limit`: whether the org's slots or the principal's share was full. */
  declare readonly limit: PreflightLimit | undefined;
  declare readonly preflightCause: PreflightCause | undefined;

  constructor(
    reason: RejectionReason,
    retryAfterMs = 100,
    limit?: PreflightLimit,
    preflightCause?: PreflightCause,
  ) {
    super("overloaded");
    // Not enumerable: the error still compares equal to a plain `overloaded` error.
    Object.defineProperties(this, {
      reason: { value: reason },
      retryAfterMs: { value: Math.max(1, Math.min(60_000, Math.ceil(retryAfterMs))) },
      limit: { value: limit },
      preflightCause: { value: preflightCause },
    });
  }
}

function startBudget(rate: number): StartBudget {
  return { rate, budget: createRpcBudget({ framesPerSecond: rate, bytesPerSecond: rate }) };
}

export class IsolatedExtensionQuota {
  readonly admission = new FairQueue();
  private readonly processes = { serving: 0, registration: 0, setupCheck: 0 };
  private readonly calls = { unary: 0, stream: 0 };
  private readonly callbacks: CallbackScheduler;
  private readonly preflightSlots: PreflightSlots;
  private readonly principalCap: AdaptivePrincipalCap;
  private readonly pacing: UnaryPacing;
  private readonly pacingNow: () => number;
  private readonly preflights = new Map<string, number>();
  private readonly starts: Record<StartKind, StartBudget>;
  private readonly ingress = new SharedIngress(() => this.limits());
  private readonly requests = new SharedIngress(() => this.limits());
  private readonly available = new Set<() => void>();
  private readonly removals = new Set<PendingRemoval>();
  private readonly crashes = new Map<string, { at: number; count: number; until: number }>();

  /**
   * `limits` is read at every admission and lane start (the hot capacity fields apply at once).
   * Without it the quota uses the `standard` preset.
   */
  constructor(
    readonly limits: () => IsolatedCapacity = () => STANDARD_CAPACITY,
    /** Test seam: the callback scheduler's clock, utilization and timer. */
    callbackTiming?: Pick<
      CallbackSchedulerOptions,
      "now" | "utilization" | "setTimer" | "clearTimer"
    >,
  ) {
    this.preflightSlots = new PreflightSlots(
      (limit, cause) => new IsolatedRejection("preflight_limit", undefined, limit, cause),
      callbackTiming,
    );
    this.callbacks = new CallbackScheduler({
      ...callbackTiming,
      hardLimit: SERVING_CALLBACKS_PER_EXTENSION,
      principalLimit: () => this.limits().callbacksPerPrincipal,
      target: () => this.limits().callbackLoopTargetPercent / 100,
    });
    // Members queue on a loaded replica's event loop before it reaches the callback target, so
    // the cap reads its own, lower target (2.2i). Pacing follows the same windows (#1519).
    const capSaturation = new LoopSaturation({
      target: () => this.limits().adaptiveCapLoopTargetPercent / 100,
      ...(callbackTiming?.utilization && { utilization: callbackTiming.utilization }),
      ...(callbackTiming?.now && { now: callbackTiming.now }),
    });
    this.principalCap = new AdaptivePrincipalCap(capSaturation);
    this.pacingNow = capSaturation.now;
    this.pacing = new UnaryPacing(capSaturation, (principal) =>
      this.principalCap.dominant(principal),
    );
    const current = limits();
    this.starts = {
      serving: startBudget(current.startsPerSecond),
      control: startBudget(current.controlStartsPerSecond),
    };
  }

  private processLimit(kind: ProcessKind, limits = this.limits()): number {
    if (kind === "serving") return limits.servingLanes;
    return kind === "registration" ? 1 : Math.min(2, limits.controlLanes);
  }

  private startRate(kind: StartKind, limits: IsolatedCapacity): number {
    return kind === "serving" ? limits.startsPerSecond : limits.controlStartsPerSecond;
  }

  watch(listener: () => void): () => void {
    this.available.add(listener);
    for (const removal of this.removals) this.scheduleRemoval(removal);
    return () => {
      this.available.delete(listener);
      if (this.available.size !== 0) return;
      for (const removal of this.removals) {
        clearTimeout(removal.timer);
        removal.timer = undefined;
      }
    };
  }

  retryRemoval(remove: PendingRemoval["remove"], release: ProcessLease["release"]): void {
    // Retain the process charge across revisions. Retry only while a live supervisor can use it.
    const removal = { remove, release, delay: CLEANUP_RETRY_MS, running: false };
    this.removals.add(removal);
    this.scheduleRemoval(removal);
  }

  private scheduleRemoval(removal: PendingRemoval): void {
    if (this.available.size === 0 || removal.running || removal.timer) return;
    removal.timer = setTimeout(() => {
      removal.timer = undefined;
      removal.running = true;
      void Promise.resolve()
        .then(removal.remove)
        .then(
          () => {
            this.removals.delete(removal);
            removal.release();
          },
          () => {
            removal.running = false;
            removal.delay = Math.min(removal.delay * 2, MAX_CLEANUP_RETRY_MS);
            this.scheduleRemoval(removal);
          },
        );
    }, removal.delay);
    removal.timer.unref();
  }

  atCapacity(kind: ProcessKind): boolean {
    return this.processes[kind] >= this.processLimit(kind);
  }

  process(kind: ProcessKind, laneClass: ServingLaneClass = "standard"): ProcessLease | undefined {
    const limits = this.limits();
    if (this.processes[kind] >= this.processLimit(kind, limits)) return;
    const startKind = kind === "serving" ? "serving" : "control";
    const rate = this.startRate(startKind, limits);
    if (this.starts[startKind].rate !== rate) this.starts[startKind] = startBudget(rate);
    const starts = this.starts[startKind];
    if (!starts.budget.take(1)) {
      starts.retryAt = performance.now() + (starts.budget.retryAfter?.(1) ?? 1_000 / rate);
      return;
    }
    starts.retryAt = undefined;
    this.processes[kind]++;
    let released = false;
    return {
      budget: this.ingress.forClass(laneClass),
      requestBudget: this.requests.forClass(laneClass, true),
      release: () => {
        if (released) return;
        released = true;
        this.processes[kind]--;
        for (const listener of this.available) listener();
      },
    };
  }

  nextStart(kind: StartKind, now: number): number {
    const due = this.starts[kind].retryAt;
    return due === undefined ? Infinity : Math.max(now + 1, due);
  }

  hasCall(work: WorkKind, laneClass: ServingLaneClass): boolean {
    const limits = this.limits();
    return this.calls[work] < limits.servingLanes * laneSlots(limits, laneClass)[work];
  }

  call(
    work: WorkKind,
    laneClass: ServingLaneClass,
    phase: "serving" | "preflight" = "serving",
  ): () => void {
    if (!this.hasCall(work, laneClass)) {
      throw new IsolatedRejection("call_limit");
    }
    this.calls[work]++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      // A preflight only unblocks serving work if it can free a saturated call budget.
      const wake =
        this.admission.size > 0 && (phase === "serving" || !this.hasCall(work, laneClass));
      this.calls[work]--;
      if (wake) {
        for (const listener of this.available) listener();
      }
    };
  }

  /** Before grant checks, each revision reserves stop and cancel capacity separately.
   * The caller releases this permit before lane admission. */
  admitDevicePreflight(
    callback: string,
    work: DeviceControl,
    revision: string,
    orgId: string,
    signal?: AbortSignal,
    deadline?: number,
  ): () => void {
    const kind = reservedSlot(work);
    if (!kind || !orgId || deviceControlFor(callback) !== work)
      throw new IsolatedRpcError("refused");
    if (signal?.aborted) throw new IsolatedRpcError("cancelled");
    if (deadline !== undefined) remainingCallMs(deadline);
    // These are kernel preflights only. Even with one serving lane, leave room for a
    // second org without increasing the process cap or the RPC slots on that lane.
    const cap = Math.max(2, this.limits().servingLanes);
    const total = this.boundedPreflight(`${kind}:${revision}`, cap);
    try {
      const org = this.boundedPreflight(
        `org:${JSON.stringify([kind, revision, orgId])}`,
        Math.ceil(cap / 2),
      );
      return () => {
        org();
        total();
      };
    } catch (error) {
      total();
      throw error;
    }
  }

  /**
   * Admits one preflight. A serving call names its kernel-derived fairness principal
   * (`fairnessKey`): it may wait briefly for a slot, and one principal holds at most the org's
   * limit minus {@link preflightHeadroom} ({@link PreflightSlots}). Setup checks keep their
   * immediate refusal.
   */
  admitPreflight(
    orgId?: string,
    _role?: ServingRole,
    setupCheck = false,
    principal?: string,
    signal?: AbortSignal,
    deadlineAt?: number,
    /**
     * Whether the preflight also holds a call budget. A call on a session lease does not: the
     * lease already holds one for the session (3.2d), so its calls never compete with it.
     */
    callBudget = true,
  ): (() => void) | Promise<() => void> {
    if (!setupCheck) {
      const acquired = this.preflightSlots.acquire(
        JSON.stringify(["serving", orgId]),
        principal ?? "service",
        () => this.limits().preflightsPerOrg,
        signal,
        deadlineAt,
      );
      if (!callBudget) return acquired;
      return acquired instanceof Promise
        ? acquired.then((slot) => this.withCallBudget(slot))
        : this.withCallBudget(acquired);
    }
    return this.boundedPreflight(
      "control",
      this.limits().controlWaiters + this.processLimit("setupCheck"),
    );
  }

  private boundedPreflight(key: `${ReservedRpcSlot | "org"}:${string}` | "control", limit: number) {
    const count = this.preflights.get(key) ?? 0;
    if (count >= limit)
      throw new IsolatedRejection(
        "preflight_limit",
        undefined,
        key === "control" || key.startsWith("org:") ? "org" : undefined,
      );
    this.preflights.set(key, count + 1);
    let holding = true;
    return () => {
      if (!holding) return;
      holding = false;
      const remaining = (this.preflights.get(key) ?? 0) - 1;
      if (remaining <= 0) this.preflights.delete(key);
      else this.preflights.set(key, remaining);
    };
  }

  /** A serving preflight also holds a standard unary call budget while it runs. */
  private withCallBudget(slot: () => void): () => void {
    let release: () => void;
    try {
      release = this.call("unary", "standard", "preflight");
    } catch (error) {
      slot();
      throw error;
    }
    return () => {
      release();
      slot();
    };
  }

  /**
   * The unary in-flight cap for a call's principal: `maxUnaryPerPrincipal`, lowered for the
   * dominant principal while the replica's event loop is saturated (plan 2.2i).
   */
  unaryLimit(call: { org: string | undefined; principal: string }, base: number): number {
    return this.principalCap.limit(
      `${call.org ?? ""}\u0000${call.principal}`,
      base,
      this.admission.principalReserved({
        org: call.org,
        principal: call.principal,
        conversation: undefined,
        work: "unary",
        policy: undefined,
      }),
      this.admission.reserved("unary"),
    );
  }

  /**
   * Whether the call's principal must wait before its next unary start: it is the dominant
   * principal and its last start was under one pacing interval ago ({@link UnaryPacing}).
   * Read after {@link IsolatedExtensionQuota.unaryLimit}, which decides dominance.
   */
  unaryPaced(call: { org: string | undefined; principal: string }): boolean {
    const now = this.pacingNow();
    return this.pacing.eligibleAt(`${call.org ?? ""}\u0000${call.principal}`, now) > now;
  }

  /** Records the start of a unary call for pacing. */
  unaryStarted(call: { org: string | undefined; principal: string }): void {
    this.pacing.started(`${call.org ?? ""}\u0000${call.principal}`, this.pacingNow());
  }

  /**
   * When, on the caller's clock at `now`, a paced principal may start again, or Infinity (the
   * lanes' wake). Pacing reads the saturation clock, a seam tests replace.
   */
  nextPacedStart(now: number): number {
    const at = this.pacingNow();
    return now + (this.pacing.nextDue(at) - at);
  }

  /** Brokered callbacks waiting for dispatch on this replica. */
  get waitingCallbacks(): number {
    return this.callbacks.waiting;
  }

  /** Admits one brokered serving callback of `principal` (plan 2.2h, {@link CallbackScheduler}). */
  servingCallback(
    principal: string,
    signals?: readonly (AbortSignal | undefined)[],
    deadlineAt?: number,
    options?: AdmitOptions,
  ): CallbackAdmission | Promise<CallbackAdmission> {
    return this.callbacks.admit(principal, signals, deadlineAt, options);
  }

  /** Callback permits `principal` holds on this replica (for tests and metrics). */
  callbackPermits(principal: string): number {
    return this.callbacks.inFlightOf(principal);
  }

  backoffRemaining(revision: string): number {
    return Math.max(0, (this.crashes.get(revision)?.until ?? 0) - performance.now());
  }

  inBackoff(revision: string): boolean {
    return this.backoffRemaining(revision) > 0;
  }

  crashed(revision: string): number {
    const now = performance.now();
    for (const [key, crash] of this.crashes) {
      if (now - crash.at >= CRASH_HISTORY_MS) this.crashes.delete(key);
    }
    const count = Math.min(7, (this.crashes.get(revision)?.count ?? 0) + 1);
    const delay = Math.min(60_000, 1_000 * 2 ** (count - 1));
    this.crashes.set(revision, { at: now, count, until: now + delay });
    return delay;
  }
}
