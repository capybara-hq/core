import { extensionPointRefs, MODEL_PROVIDER_EXTENSION_POINT_V2 } from "@capybara-hq/plugin-sdk";
import type { IsolatedCapacity } from "../../config/capacity-presets.js";
import { type LinkedSignal, linkSignals } from "../../linked-signal.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import { untilAborted } from "../../until-aborted.js";
import { REVIEWED_SHA512 } from "./codecs/model-transfer.js";
import { type LaneDemandSample, MINUTE_MS, ServingDemand, type ServingGroupKey } from "./demand.js";
import { remainingCallMs } from "./lane-config.js";
import {
  LaneGroup,
  laneClassOf,
  type ServingLaneClass,
  type ServingMode,
  type WorkKind,
} from "./lane-groups.js";
import {
  admitControlQueue,
  admitDeviceControl,
  admitServing,
  openControlLane,
} from "./lanes/admission.js";
import { runInvoke, runWaitForServingLane } from "./lanes/dispatch.js";
import type {
  DeviceExecPin,
  ProcessLease,
  QueueDeadline,
  ServingRole,
  WarmLaneTarget,
} from "./lanes/helpers.js";
import {
  closeAllLanes,
  evictServingLane,
  rejectQueuedAdmissions,
  revokeOrgLanes,
  startRevisionPgMultiplexer,
} from "./lanes/lifecycle.js";
import { startControlProcess, startServingLane } from "./lanes/process.js";
import { IsolatedRejection } from "./lanes/quota.js";
import {
  buildLaneSnapshot,
  computeStartupWarmTargets,
  configuredWarmFloor,
  countWarmStatus,
  createStorageCutover,
  getWarmTargets,
  prewarmLanes,
  reconcileLanes,
  releaseWarmSeed,
} from "./lanes/reconcile.js";
import { runSendInvoke } from "./lanes/send.js";
import { runInvokeOn, runLeaseSession } from "./lanes/session.js";
import {
  type Admission,
  type ControlAdmission,
  type ControlProcess,
  callsOn,
  type ExecPinBinding,
  type Invocation,
  type IsolatedLaneOptions,
  type IsolatedSessionLease,
  type Lane,
  type LaneSupervisorContext,
  type ServingGroup,
  type ServingLane,
  type ServingReservation,
  type WarmingEntry,
} from "./lanes/types.js";
import type { CallLabels, LaneSnapshot, RejectionReason } from "./metrics.js";
import type { PgMultiplexer } from "./pg-multiplexer.js";
import type { UpstreamTarget } from "./pg-upstream.js";
import { IsolatedRpcError, type ReservedRpcSlot } from "./rpc.js";
import { LocalLaneDrain, SupersededBeforeAdmission } from "./rpc-frame.js";

/**
 * The limits below the `extensionHost.capacity` config (task 1.2c) are read from
 * {@link IsolatedExtensionQuota.limits} at admission and lane start.
 */

export { DeviceCleanupAllowance } from "./lanes/cleanup-allowance.js";
export {
  CANCELLATION_GRACE_MS,
  type DeviceExecPin,
  isLaunchLimitRefusal,
  LAUNCH_RETRY_MS,
  launchPriority,
  launchRetryPauseMs,
  MAX_LAUNCH_RETRY_MS,
  NODE_BUDGET_RECHECK_MS,
  pausedValue,
  type ServingRole,
  type WarmLaneTarget,
  warningWindow,
} from "./lanes/helpers.js";
export { IsolatedExtensionQuota, IsolatedRejection } from "./lanes/quota.js";
export type {
  BrokerCall,
  Invocation,
  IsolatedConnectorCallScope,
  IsolatedLaneOptions,
  IsolatedSessionLease,
  ModelLaneCall,
} from "./lanes/types.js";
export { preflightHeadroom } from "./preflight-slots.js";

/** Owns only this revision's authenticated pipes, lanes and live invocation handles. */
export class IsolatedLanes {
  /** The reviewed archive digest of a model provider revision's lanes (see `modelProvider`). */
  readonly modelDigest?: string;
  readonly admissionIdentity = {};

  private readonly shutdown = new AbortController();
  private readonly lifetime: AbortSignal;
  private readonly groups = new Map<string, ServingGroup>();
  private readonly waitingControl: ControlAdmission[] = [];
  private readonly execPins = new WeakMap<DeviceExecPin, ExecPinBinding>();
  private readonly controls = new Set<ControlProcess>();
  private readonly laneClass: ServingLaneClass;
  private readonly warmWaiters = new Set<() => void>();
  private readonly warming = new Map<ServingGroup, WarmingEntry>();
  private readonly checkingWarm = new Map<ServingGroup, Promise<boolean>>();
  private readonly pendingCalls = new Set<LinkedSignal>();
  private readonly dispatched = new Set<LinkedSignal>();
  /** The lanes the live session leases pin (only {@link leaseSession} creates entries). */
  private readonly pinned = new WeakMap<IsolatedSessionLease, Lane>();
  private readonly ctx: LaneSupervisorContext;

  private staged: boolean;
  private scheduled = false;
  private sequence = 0;
  private expected: string | undefined;
  private wake: ReturnType<typeof setTimeout> | undefined;
  /** Until when scale-up starts wait after the node budget refused one (3.1b). */
  private budgetBlockedUntil = 0;
  private closing: Promise<void> | undefined;
  private demandAt = performance.now() + MINUTE_MS;
  /** The revision's PostgreSQL multiplexer, started with its first org lane. */
  private multiplexer: Promise<PgMultiplexer> | undefined;
  private draining: Promise<void> | undefined;
  private resolveDrain?: () => void;
  private drainDeadline = Infinity;
  private drainTimer: ReturnType<typeof setTimeout> | undefined;
  private freeze?: { decision: Promise<void>; release: () => void };

  constructor(private readonly options: IsolatedLaneOptions) {
    const { stagingDir } = options.backend;
    if (stagingDir !== undefined && stagingDir !== options.socketDir) {
      throw new Error("Lane socket directory must match the sandbox staging directory");
    }
    const model = options.modelProvider;
    if (model) {
      const provides = extensionPointRefs(options.manifest.provides ?? []);
      if (
        !REVIEWED_SHA512.test(model.sha512) ||
        provides.length !== 1 ||
        provides[0] !== MODEL_PROVIDER_EXTENSION_POINT_V2
      ) {
        throw new IsolatedRpcError("refused");
      }
      this.modelDigest = model.sha512;
    }
    this.staged = options.staged === true;
    this.laneClass = laneClassOf(options.manifest, options.quota.limits().laneClass);
    // abort-any(cached): built once in the constructor; lives as long as this revision's lanes
    this.lifetime = AbortSignal.any([options.signal, this.shutdown.signal]);
    this.ctx = this.createContext();
    if (!this.lifetime.aborted) {
      const unwatch = options.quota.watch(() => this.schedule());
      const observer = options.observer;
      const unobserve = observer?.observeLanes(() => this.snapshot());
      const uncheckpoint = observer?.onCheckpoint(() => this.checkpointBusy());
      this.lifetime.addEventListener(
        "abort",
        () => {
          this.clearWake();
          rejectQueuedAdmissions(this.ctx);
          this.options.demand?.forget();
          this.warming.clear();
          this.checkingWarm.clear();
          for (const wake of this.warmWaiters) wake();
          unwatch();
          unobserve?.();
          uncheckpoint?.();
        },
        { once: true },
      );
    }
  }

  private createContext(): LaneSupervisorContext {
    return {
      options: this.options,
      modelDigest: this.modelDigest,
      laneClass: this.laneClass,
      lifetime: this.lifetime,
      groups: this.groups,
      waitingControl: this.waitingControl,
      controls: this.controls,
      execPins: this.execPins,
      pinned: this.pinned,
      pendingCalls: this.pendingCalls,
      dispatched: this.dispatched,
      warmWaiters: this.warmWaiters,
      warming: this.warming,
      checkingWarm: this.checkingWarm,
      limits: () => this.limits,
      isFrozen: () => this.frozen,
      isDraining: () => this.draining !== undefined,
      getExpected: () => this.expected,
      nextSequence: () => ++this.sequence,
      getBudgetBlockedUntil: () => this.budgetBlockedUntil,
      setBudgetBlockedUntil: (until) => {
        this.budgetBlockedUntil = until;
      },
      getDemandAt: () => this.demandAt,
      setDemandAt: (at) => {
        this.demandAt = at;
      },
      clearWake: () => this.clearWake(),
      setWake: (timer) => {
        this.wake = timer;
      },
      groupKey: (mode, orgId, role) => this.groupKey(mode, orgId, role),
      getGroup: (mode, orgId, role) => this.getGroup(mode, orgId, role),
      startDemandHistory: (group) => this.startDemandHistory(group),
      forgetEmptyGroup: (group) => this.forgetEmptyGroup(group),
      servingLabels: (mode, role, orgId) => this.servingLabels(mode, role, orgId),
      reject: (labels, reason, retryAfterMs) => this.reject(labels, reason, retryAfterMs),
      expired: (labels, deadline) => this.expired(labels, deadline),
      bookBusy: (slot, until, stillBusy) => this.bookBusy(slot, until, stillBusy),
      retire: (slot) => this.retire(slot),
      evict: (slot, reason) => evictServingLane(this.ctx, slot, reason),
      schedule: () => this.schedule(),
      releaseCall: (call) => this.releaseCall(call),
      endReservation: (reserved) => this.endReservation(reserved),
      pgMultiplexer: (upstream) => this.pgMultiplexer(upstream),
      startServing: (group, warmReason) => startServingLane(this.ctx, group, warmReason),
      startControl: (admission, lease: ProcessLease) =>
        startControlProcess(this.ctx, admission, lease),
      openControl: (mode, orgId, signal) => openControlLane(this.ctx, mode, orgId, signal),
      admitDeviceControl: (group, kind: ReservedRpcSlot, labels, signal, deadline, pinned) =>
        admitDeviceControl(this.ctx, group, kind, labels, signal, deadline, pinned),
      admit: (mode, orgId, role, work: WorkKind, signal, deadline, scope, device) =>
        admitServing(this.ctx, mode, orgId, role, work, signal, deadline, scope, device),
      waitForDecision: (signal, deadline) => this.waitForDecision(signal, deadline),
      assertServing: () => this.assertServing(),
      waitForServingLane: (slot, labels, deadline, signal) =>
        this.waitForServingLane(slot, labels, deadline, signal),
      sendInvoke: (
        lane,
        callback,
        invocation,
        args,
        config,
        call,
        deadlineAt,
        leased,
        onDispatch,
      ) =>
        this.sendInvoke(
          lane,
          callback,
          invocation,
          args,
          config,
          call,
          deadlineAt,
          leased,
          onDispatch,
        ),
    };
  }

  activate(): void {
    this.staged = false;
  }

  freezeDispatch() {
    if (this.freeze) throw new LocalLaneDrain();
    let release!: () => void;
    const decision = new Promise<void>((resolve) => {
      release = resolve;
    });
    const token = { decision, release };
    this.freeze = token;
    return () => {
      if (this.freeze === token) delete this.freeze;
      release();
    };
  }

  get frozen() {
    return !!this.freeze;
  }

  /** Only unbound dispatch may choose the newly published instance. */
  async beforeAdmission(signal?: AbortSignal, deadline?: number) {
    if (!this.freeze) return;
    // A lookup that selected A can finish after its pipes have gone away. Only
    // the host that observed publication can pair this evidence with a live B.
    signal?.throwIfAborted();
    if (this.draining) throw new SupersededBeforeAdmission(this.admissionIdentity, deadline);
    try {
      await this.waitForDecision(signal, deadline);
    } catch (error) {
      if (
        error instanceof LocalLaneDrain &&
        this.draining &&
        !signal?.aborted &&
        !this.lifetime.aborted
      ) {
        throw new SupersededBeforeAdmission(this.admissionIdentity, deadline);
      }
      throw error;
    }
  }

  /** A bound call can resume on abort only. Never replay a pinned call against a new child. */
  async waitForDecision(signal?: AbortSignal, deadline?: number) {
    const freeze = this.freeze;
    if (!freeze) return;
    const wait = linkSignals([this.lifetime, signal]);
    try {
      wait.deadline(Math.min(5000, deadline === undefined ? 5000 : remainingCallMs(deadline)));
      await untilAborted(freeze.decision, wait.signal);
      this.assertServing();
    } catch (error) {
      if (wait.signal.aborted && !signal?.aborted && !this.lifetime.aborted) {
        throw new IsolatedRpcError("deadline");
      }
      throw error;
    } finally {
      wait.dispose();
    }
  }

  assertServing(): void {
    this.options.profile?.assertFresh();
    if (this.draining || this.freeze) throw new LocalLaneDrain();
    if (this.staged) throw new IsolatedRpcError("refused");
  }

  /** Fence before yielding. A shorter process deadline may supersede a revision deadline. */
  beginDrain(deadlineAt: number): Promise<void> {
    if (!this.draining) {
      this.draining = new Promise<void>((resolve) => {
        this.resolveDrain = resolve;
      });
      // Keep the freeze marker on commit. An org lookup that selected A before
      // publication can reach admission after drain and must still resolve B.
      // Only abort removes the marker to resume dispatch on A.
      this.freeze?.release();
      this.clearWake();
      rejectQueuedAdmissions(this.ctx, "draining");
      for (const call of this.pendingCalls) call.abort(new LocalLaneDrain());
      this.checkingWarm.clear();
      for (const [group, warm] of this.warming) releaseWarmSeed(this.ctx, group, warm.signal);
      for (const wake of this.warmWaiters) wake();
    }
    if (!this.dispatched.size) this.finishDrain();
    else if (deadlineAt < this.drainDeadline) {
      this.drainDeadline = deadlineAt;
      clearTimeout(this.drainTimer);
      this.drainTimer = setTimeout(
        () => this.abortDraining(),
        Math.max(0, Math.ceil(deadlineAt - performance.now())),
      );
      this.drainTimer.unref();
    }
    return this.draining;
  }

  abortDraining(): void {
    if (!this.draining) return;
    for (const call of this.dispatched) call.abort(new LocalLaneDrain());
    // No other generation uses these pipes. Do not add per-call cancellation grace to the deadline.
    this.shutdown.abort(new LocalLaneDrain());
    this.finishDrain();
  }

  private finishDrain(): void {
    clearTimeout(this.drainTimer);
    this.resolveDrain?.();
  }

  private releaseCall(call: LinkedSignal): void {
    this.pendingCalls.delete(call);
    this.dispatched.delete(call);
    if (this.draining && this.dispatched.size === 0) this.finishDrain();
  }

  private get limits(): IsolatedCapacity {
    return this.options.quota.limits();
  }

  /** The multiplexer of this revision's login on this replica, started on first use. */
  private pgMultiplexer(upstream: UpstreamTarget): Promise<PgMultiplexer> {
    if (this.multiplexer) return this.multiplexer;
    const started = startRevisionPgMultiplexer(this.ctx, upstream);
    this.multiplexer = started;
    // a failed start is tried again by the next org lane
    started.catch(() => {
      if (this.multiplexer === started) this.multiplexer = undefined;
    });
    return started;
  }

  // Non-model lanes continue to multiplex roles. Warm targets have no caller context,
  // so seed only the default role and start other model roles on demand.
  private groupKey(mode: ServingMode, orgId: string | undefined, role?: ServingRole) {
    const key = [this.options.revision, mode, orgId];
    if (this.modelDigest) key.push(role ?? this.options.modelProvider?.warmRole);
    return JSON.stringify(key);
  }

  private getGroup(
    mode: ServingMode,
    orgId: string | undefined,
    role = this.options.modelProvider?.warmRole,
  ): ServingGroup {
    const key = this.groupKey(mode, orgId, role);
    const existing = this.groups.get(key);
    if (existing) return existing;
    const group = Object.assign(
      new LaneGroup<ServingLane, Admission>(key, mode, orgId),
      this.modelDigest && role ? { modelRole: role } : {},
    );
    this.startDemandHistory(group);
    this.groups.set(key, group);
    return group;
  }

  private startDemandHistory(group: ServingGroup): void {
    if (group.demand) {
      // An idle group can receive a new call before its last slot is reaped.
      if (group.minWarm === 0 && this.options.manifest.permissions?.policyHooks?.length) {
        group.minWarm = configuredWarmFloor(this.ctx);
      }
      return;
    }
    if (
      !this.options.demand ||
      this.groups.size >= this.limits.maxQueued + this.limits.servingLanes
    ) {
      return;
    }
    group.demand = new ServingDemand(performance.now());
    group.minWarm = configuredWarmFloor(this.ctx);
  }

  warmTargets(): WarmLaneTarget[] {
    return getWarmTargets(this.ctx);
  }

  startupWarmTargets(samples: readonly LaneDemandSample[], replicas: number): WarmLaneTarget[] {
    return computeStartupWarmTargets(this.ctx, samples, replicas);
  }

  warmStatus(targets: readonly WarmLaneTarget[]): number {
    return countWarmStatus(this.ctx, targets);
  }

  /** Bind the last synchronous admission check to this exact deployment seed. */
  storageCutover(group: ServingGroupKey, owner: AbortSignal) {
    return createStorageCutover(this.ctx, group, owner);
  }

  /** Keeps serving admission independent of staging and respects the shared process quota. */
  prewarm(
    targets: readonly WarmLaneTarget[],
    signal: AbortSignal,
    reason: "prewarm" | "cutover",
  ): Promise<boolean> {
    return prewarmLanes(this.ctx, targets, signal, reason);
  }

  private snapshot(): Iterable<LaneSnapshot> {
    return buildLaneSnapshot(this.ctx);
  }

  private servingLabels(mode: ServingMode, role: string, orgId?: string): CallLabels {
    return { laneClass: this.laneClass, mode, role, orgId };
  }

  private reject(
    labels: CallLabels,
    reason: RejectionReason,
    retryAfterMs = Math.max(100, this.limits.scaleUpQueueMs),
  ): IsolatedRejection {
    this.options.observer?.rejected(labels, reason);
    return new IsolatedRejection(reason, retryAfterMs);
  }

  private expired(labels: CallLabels, deadline: QueueDeadline): IsolatedRpcError {
    return deadline.caller ? new IsolatedRpcError("deadline") : this.reject(labels, "deadline");
  }

  /** Books the busy time of a lane whose calls just ended, or of every busy lane at a flush. */
  private bookBusy(slot: ServingLane, until = performance.now(), stillBusy = false): void {
    if (slot.busySince === undefined) return;
    this.options.observer?.busy(slot.orgId, until - slot.busySince);
    slot.busySince = stillBusy ? until : undefined;
  }

  private checkpointBusy(): void {
    const now = performance.now();
    for (const group of this.groups.values()) {
      for (const slot of group.slots) {
        if (callsOn(slot) > 0) this.bookBusy(slot, now, true);
      }
    }
  }

  async register(): Promise<unknown> {
    const lane = await openControlLane(this.ctx, "registration");
    try {
      this.expected = canonicalJson(lane.ready);
      return lane.ready;
    } finally {
      await lane.close();
    }
  }

  invoke(
    callback: string,
    args: readonly unknown[] | (() => readonly unknown[]),
    scope: Invocation,
  ): Promise<unknown> {
    return runInvoke(this.ctx, callback, args, scope);
  }

  /**
   * Admits a session lease on a serving lane of `scope`'s org (plan task 3.2d): the same admission
   * as a unary call, waiting for a cold lane within `LANE_COLD_START_BUDGET_MS`, but the
   * reserved slot is kept until the lease ends instead of when one call settles. See
   * {@link IsolatedSessionLease}. The caller checks the grant first; each call on the lease is its
   * own invocation ({@link invokeOn}) with its own grant check, deadline and database lease.
   */
  leaseSession(scope: Invocation): Promise<IsolatedSessionLease> {
    return runLeaseSession(this.ctx, scope);
  }

  /** Gives a reservation back, as an invocation's `finally` does. */
  private endReservation(reserved: ServingReservation): void {
    reserved.release();
    const serving = reserved.slot;
    serving.lastUsed = ++this.sequence;
    if (callsOn(serving) === 0) {
      serving.idleSince = performance.now();
      this.bookBusy(serving);
    }
    this.schedule();
  }

  /**
   * One invocation on the lane a session lease pins (plan task 3.2d): bound, sent and cleaned up
   * like {@link invoke}'s, without a new reservation (the lease holds the slot). Fails `closed` when
   * the lease has ended or ends during the call: a session never moves to another lane.
   */
  invokeOn(
    lease: IsolatedSessionLease,
    callback: string,
    args: readonly unknown[] | (() => readonly unknown[]),
    scope: Invocation,
  ): Promise<unknown> {
    return runInvokeOn(this.ctx, lease, callback, args, scope);
  }

  /** Single send point for serving and setup calls, after the invocation is bound to the lane. */
  private sendInvoke(
    lane: Lane,
    callback: string,
    invocation: string,
    args: readonly unknown[] | (() => readonly unknown[]),
    config: unknown,
    call: LinkedSignal,
    deadlineAt: number,
    leased: boolean,
    onDispatch: () => void,
  ): Promise<unknown> {
    return runSendInvoke(
      this.ctx,
      lane,
      callback,
      invocation,
      args,
      config,
      call,
      deadlineAt,
      leased,
      onDispatch,
    );
  }

  private waitForServingLane(
    slot: ServingLane,
    labels: CallLabels,
    deadline: QueueDeadline,
    signal: AbortSignal,
  ): Promise<Lane> {
    return runWaitForServingLane(this.ctx, slot, labels, deadline, signal);
  }

  private forgetEmptyGroup(group: ServingGroup): void {
    if (
      group.slots.size === 0 &&
      group.waiting.length === 0 &&
      group.crashedAt === undefined &&
      group.minWarm === 0 &&
      group.startupWarm === 0 &&
      !this.warming.has(group) &&
      (!group.demand || group.demand.idleForWindow(performance.now()))
    ) {
      this.groups.delete(group.key);
    }
  }

  private clearWake(): void {
    clearTimeout(this.wake);
    this.wake = undefined;
  }

  private schedule(): void {
    if (this.draining || this.scheduled || this.lifetime.aborted) return;
    this.scheduled = true;
    queueMicrotask(() => {
      try {
        if (this.draining || this.lifetime.aborted) return;
        admitControlQueue(this.ctx);
        while (this.options.quota.admission.admitNext()) {
          // Every reservation consumes its organization's scheduling credit.
        }
        reconcileLanes(this.ctx);
      } finally {
        this.scheduled = false;
      }
    });
  }

  private retire(slot: ServingLane): void {
    slot.closing = true;
    for (const wake of slot.controlWaiters) wake();
    this.bookBusy(slot);
  }

  /** Stop the admitted processes and PostgreSQL gates while their grant is revoked. */
  revokeOrg(orgId?: string): void {
    revokeOrgLanes(this.ctx, orgId);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = closeAllLanes(
      this.ctx,
      () => this.shutdown.abort(),
      () => this.multiplexer,
    );
    return this.closing;
  }
}
