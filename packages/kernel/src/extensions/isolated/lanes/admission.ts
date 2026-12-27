import { type IsolatedServingReservation, isolationServingDiagnostics } from "../diagnostics.js";
import { type FairRequest, fairnessKey } from "../fair-queue.js";
import { foregroundSlots, laneSlots, type ServingMode, type WorkKind } from "../lane-groups.js";
import type { AdmissionPath, CallLabels } from "../metrics.js";
import { IsolatedRpcError, type ReservedRpcSlot } from "../rpc.js";
import { type QueueDeadline, REGISTRATION_WAIT_MS, type ServingRole } from "./helpers.js";
import {
  type Admission,
  type ControlAdmission,
  callsOn,
  type Invocation,
  type Lane,
  type LaneSupervisorContext,
  type ServingGroup,
  type ServingLane,
  type ServingReservation,
} from "./types.js";

function selectDeviceControlSlot(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  kind: ReservedRpcSlot,
  pinned?: ServingLane,
): ServingLane | undefined {
  if (pinned) return pinned;
  const candidates = [...group.slots].filter((slot) => !slot.closing);
  const readyFree = candidates.find((slot) => slot.ready && !slot.reserved.has(kind));
  if (readyFree) return readyFree;
  const free = candidates.find((slot) => !slot.reserved.has(kind));
  if (free) return free;
  const leastWaiting = candidates.sort((a, b) => a.controlWaiters.size - b.controlWaiters.size)[0];
  if (leastWaiting) return leastWaiting;
  if (
    !ctx.options.quota.inBackoff(ctx.options.revision) &&
    group.slots.size < ctx.limits().maxLanesPerGroup
  ) {
    return ctx.startServing(group);
  }
  return undefined;
}

/** Each serving lane has one stop/settlement permit and one cancellation permit.
 * Neither the ordinary fair queue nor its in-flight limits can prevent dispatch. */
export function admitDeviceControl(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  kind: ReservedRpcSlot,
  labels: CallLabels,
  signal: AbortSignal,
  deadline: QueueDeadline,
  pinned?: ServingLane,
): Promise<ServingReservation> {
  if (signal.aborted) throw new IsolatedRpcError("cancelled");
  if (performance.now() >= deadline.at) throw ctx.expired(labels, deadline);
  const slot = selectDeviceControlSlot(ctx, group, kind, pinned);
  if (!slot) {
    ctx.forgetEmptyGroup(group);
    throw new IsolatedRpcError("overloaded");
  }
  const reserve = (path: AdmissionPath): ServingReservation => {
    if (callsOn(slot) === 0) slot.busySince = performance.now();
    slot.reserved.add(kind);
    slot.deviceControls++;
    return {
      slot,
      path,
      release: () => {
        slot.reserved.delete(kind);
        slot.deviceControls--;
        for (const wake of slot.controlWaiters) wake();
      },
    };
  };
  if (!slot.reserved.has(kind)) return Promise.resolve(reserve("fast"));
  if (slot.controlWaiters.size >= Math.min(8, ctx.limits().maxQueuedPerLane)) {
    throw ctx.reject(labels, "queue_full");
  }
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const wake = () => {
      const expired = timedOut || performance.now() >= deadline.at;
      if (!expired && !signal.aborted && !slot.closing && slot.reserved.has(kind)) return;
      slot.controlWaiters.delete(wake);
      signal.removeEventListener("abort", wake);
      clearTimeout(timer);
      if (expired) reject(ctx.expired(labels, deadline));
      else if (signal.aborted || slot.closing) {
        reject(new IsolatedRpcError(slot.closing ? "closed" : "cancelled"));
      } else {
        resolve(reserve("queued"));
      }
    };
    const timer = setTimeout(
      () => {
        timedOut = true;
        wake();
      },
      Math.max(1, Math.ceil(deadline.at - performance.now())),
    );
    timer.unref();
    slot.controlWaiters.add(wake);
    signal.addEventListener("abort", wake, { once: true });
  });
}

export function availableSlot(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  request: Pick<FairRequest, "work" | "principal" | "deviceStream">,
  ready: boolean,
): ServingLane | undefined {
  return group.pickSlot(
    request.work,
    request.principal,
    ready,
    ctx.limits(),
    ctx.laneClass,
    performance.now(),
    request.deviceStream === "foreground",
  );
}

export function blockedByQuota(
  ctx: LaneSupervisorContext,
  request: Omit<FairRequest, "admit">,
): "principal" | "paced" | "org" | "capacity" | undefined {
  const { quota } = ctx.options;
  const limits = ctx.limits();
  const unary =
    request.work === "unary"
      ? quota.unaryLimit(request, limits.maxUnaryPerPrincipal)
      : limits.maxUnaryPerPrincipal;
  const blocked =
    quota.admission.blockedBy(
      request,
      unary === limits.maxUnaryPerPrincipal ? limits : { ...limits, maxUnaryPerPrincipal: unary },
      limits.servingLanes * laneSlots(limits, ctx.laneClass)[request.work],
      foregroundSlots(laneSlots(limits, ctx.laneClass).stream),
    ) ?? (quota.hasCall(request.work, ctx.laneClass) ? undefined : "capacity");
  if (blocked || request.work !== "unary") return blocked;
  // The dominant principal's starts are spread over the window (#1519): it waits its turn in
  // the fair queue, and the lanes' wake retries it when its pacing interval ends.
  return quota.unaryPaced(request) ? "paced" : undefined;
}

export function buildServingDiagnostic(
  ctx: LaneSupervisorContext,
  slot: ServingLane,
  request: Omit<FairRequest, "admit">,
): IsolatedServingReservation {
  const limits = ctx.limits();
  const laneCapacity = laneSlots(limits, ctx.laneClass)[request.work];
  let ready = 0;
  for (const group of ctx.groups.values()) {
    for (const serving of group.slots) {
      if (serving.ready && !serving.closing) ready++;
    }
  }
  return {
    reservedAt: performance.timeOrigin + performance.now(),
    principalReserved: ctx.options.quota.admission.principalReserved(request),
    laneReserved: slot.calls[request.work],
    laneSlots: laneCapacity,
    readySlots: ready * laneCapacity,
    configuredSlots: limits.servingLanes * laneCapacity,
  };
}

export function claimServingSlot(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  slot: ServingLane,
  request: Omit<FairRequest, "admit">,
  path: AdmissionPath = "fast",
): ServingReservation {
  const { quota } = ctx.options;
  const releaseCall = quota.call(request.work, ctx.laneClass);
  const releaseFair = quota.admission.reserve(request);
  if (request.work === "unary") quota.unaryStarted(request);
  if (callsOn(slot) === 0) slot.busySince = performance.now();
  if (request.deviceStream === "foreground") slot.foreground++;
  group.changeReservation(slot, request.work, request.principal, 1);
  ctx.startDemandHistory(group);
  // A revoked group may begin a new sample history before its old calls finish.
  const demand = group.demand;
  demand?.change(request.work, 1, performance.now());
  slot.lastUsed = ctx.nextSequence();
  return {
    slot,
    path,
    ...(isolationServingDiagnostics.hasSubscribers && {
      diagnostic: buildServingDiagnostic(ctx, slot, request),
    }),
    release: () => {
      if (request.deviceStream === "foreground") slot.foreground--;
      group.changeReservation(slot, request.work, request.principal, -1);
      demand?.change(request.work, -1, performance.now());
      releaseFair();
      releaseCall();
    },
  };
}

export function removeServingAdmission(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  admission: Admission,
  admitted = false,
): void {
  if (!group.remove(admission)) return;
  group.changeWaiting(admission.request.principal, -1);
  admission.demand?.change(admission.work, -1, performance.now());
  if (!admitted) admission.removeFair();
  admission.cleanup();
  ctx.forgetEmptyGroup(group);
}

export function makeRoomForGroup(ctx: LaneSupervisorContext, group: ServingGroup): void {
  let oldest: ServingLane | undefined;
  for (const candidate of ctx.groups.values()) {
    if (candidate === group || candidate.waiting.length > 0) continue;
    for (const slot of candidate.slots) {
      // Wait for a released process charge before reclaiming another idle slot.
      if (slot.closing) return;
      if (slot.ready && callsOn(slot) === 0 && (!oldest || slot.lastUsed < oldest.lastUsed)) {
        oldest = slot;
      }
    }
  }
  // Reclaiming a slot terminates its child. Only a fresh process can initialize for another
  // org or mode, even if this one has finished all its calls.
  if (oldest) ctx.evict(oldest);
}

function principalDeferralReason(
  ctx: LaneSupervisorContext,
  request: FairRequest,
  blocked: "principal" | "paced",
): "paced" | "adaptive" | "fixed" {
  if (blocked === "paced") return "paced";
  const baseLimit = ctx.limits().maxUnaryPerPrincipal;
  const adaptive =
    request.work === "unary" && ctx.options.quota.unaryLimit(request, baseLimit) < baseLimit;
  return adaptive ? "adaptive" : "fixed";
}

function pickOrGrowSlot(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  admission: Admission,
): ServingLane | undefined {
  const ready = availableSlot(ctx, group, admission.request, true);
  if (ready) return ready;
  const backoff = ctx.options.quota.backoffRemaining(ctx.options.revision);
  if (backoff > 0) {
    removeServingAdmission(ctx, group, admission);
    admission.reject(ctx.reject(admission.labels, "crash_backoff", backoff));
    return undefined;
  }
  // A pending lane can already reserve its slots. Only start a new one once those
  // slots are committed, even if the pending lane has taken a while to initialize.
  const pending = availableSlot(ctx, group, admission.request, false);
  if (pending) return pending;
  if (!group.shouldGrow(ctx.limits(), ctx.laneClass, performance.now())) return undefined;
  const started = ctx.startServing(group);
  if (!started && ctx.options.quota.atCapacity("serving")) makeRoomForGroup(ctx, group);
  return started;
}

export function tryServingAdmission(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  admission: Admission,
): boolean {
  const expired = performance.now() >= admission.deadline.at;
  if (admission.signal.aborted || expired) {
    removeServingAdmission(ctx, group, admission);
    admission.reject(
      expired
        ? ctx.expired(admission.labels, admission.deadline)
        : new IsolatedRpcError("cancelled"),
    );
    return false;
  }
  const blocked = blockedByQuota(ctx, admission.request);
  if (blocked) {
    if ((blocked === "principal" || blocked === "paced") && !admission.principalDeferred) {
      admission.principalDeferred = true;
      ctx.options.observer?.principalDeferred(
        admission.labels,
        principalDeferralReason(ctx, admission.request, blocked),
      );
    }
    return false;
  }
  const slot = pickOrGrowSlot(ctx, group, admission);
  if (!slot) return false;
  const reservation = claimServingSlot(ctx, group, slot, admission.request, "queued");
  removeServingAdmission(ctx, group, admission, true);
  admission.resolve(reservation);
  ctx.schedule();
  return true;
}

export function enqueueServing(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  signal: AbortSignal,
  labels: CallLabels,
  deadline: QueueDeadline,
  identity: Omit<FairRequest, "admit">,
  warm: boolean,
): Promise<ServingReservation> {
  return new Promise((resolve, reject) => {
    const remove = (error: IsolatedRpcError) => {
      removeServingAdmission(ctx, group, admission);
      reject(error);
      ctx.schedule();
    };
    const expire = () => ctx.expired(labels, deadline);
    const abort = () =>
      remove(performance.now() >= deadline.at ? expire() : new IsolatedRpcError("cancelled"));
    let pending = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const request: FairRequest = {
      ...identity,
      admit: () => tryServingAdmission(ctx, group, admission),
    };
    ctx.startDemandHistory(group);
    const admission: Admission = {
      demand: group.demand,
      request,
      signal,
      deadline,
      labels,
      principalDeferred: false,
      removeFair: ctx.options.quota.admission.add(request),
      work: identity.work,
      queuedAt: performance.now(),
      resolve,
      reject,
      cleanup: () => {
        pending = false;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      },
    };
    group.waiting.push(admission);
    group.changeWaiting(request.principal, 1);
    admission.demand?.change(admission.work, 1, performance.now());
    // A warm arrival can run the next fair turn immediately. Older eligible
    // work still has its place, and a same-turn reservation needs no timer.
    if (warm && !blockedByQuota(ctx, identity)) ctx.options.quota.admission.admitNext();
    if (!pending) return;
    timer = setTimeout(
      () => remove(expire()),
      Math.max(1, Math.ceil(deadline.at - performance.now())),
    );
    timer.unref();
    signal.addEventListener("abort", abort, { once: true });
    ctx.schedule();
  });
}

export function admitServing(
  ctx: LaneSupervisorContext,
  mode: ServingMode,
  orgId: string | undefined,
  role: ServingRole,
  work: WorkKind,
  signal: AbortSignal,
  deadline: QueueDeadline,
  scope: Invocation,
  device = false,
): Promise<ServingReservation> {
  const labels = ctx.servingLabels(mode, role, orgId);
  if (deadline.at <= performance.now()) return Promise.reject(ctx.expired(labels, deadline));
  if (signal.aborted) return Promise.reject(new IsolatedRpcError("cancelled"));
  const key = ctx.groupKey(mode, orgId, role);
  const group = ctx.groups.get(key);
  const fair = ctx.options.quota.admission;
  const identity: Omit<FairRequest, "admit"> = {
    // A new connection does not grant an authenticated device user another stream budget.
    ...fairnessKey(
      orgId,
      device && work === "stream" && scope.admission?.accountId
        ? { accountId: scope.admission.accountId, conversationId: scope.admission.conversationId }
        : scope.admission,
    ),
    ...(device &&
      work === "stream" && {
        deviceStream: scope.deviceWork === "exec" ? "foreground" : "other",
      }),
    work,
    policy: scope.orgAdmissionPolicy,
  };
  const warm = group && availableSlot(ctx, group, identity, true);
  if (group && warm && fair.size === 0 && !blockedByQuota(ctx, identity)) {
    const reservation = claimServingSlot(ctx, group, warm, identity);
    ctx.schedule();
    return Promise.resolve(reservation);
  }
  const limits = ctx.limits();
  if (fair.isFull(identity, limits) || (group?.waiting.length ?? 0) >= limits.maxQueuedPerLane) {
    // Picking the warm lane above may have marked a burst that now never queues or reserves.
    group?.forgetIfDrained(identity.principal);
    return Promise.reject(ctx.reject(labels, "queue_full"));
  }
  return enqueueServing(
    ctx,
    group ?? ctx.getGroup(mode, orgId, role),
    signal,
    labels,
    deadline,
    identity,
    warm !== undefined,
  );
}

export function removeControlAdmission(
  ctx: LaneSupervisorContext,
  admission: ControlAdmission,
): void {
  const index = ctx.waitingControl.indexOf(admission);
  if (index < 0) return;
  ctx.waitingControl.splice(index, 1);
  admission.cleanup();
}

export function openControlLane(
  ctx: LaneSupervisorContext,
  mode: ControlAdmission["mode"],
  orgId?: string,
  signal = ctx.lifetime,
): Promise<Lane> {
  if (ctx.lifetime.aborted) return Promise.reject(new IsolatedRpcError("closed"));
  if (signal.aborted) return Promise.reject(new IsolatedRpcError("cancelled"));
  const limits = ctx.limits();
  const labels: CallLabels = { laneClass: "control", mode, role: "none", orgId };
  if (ctx.waitingControl.length >= limits.controlWaiters) {
    return Promise.reject(ctx.reject(labels, "queue_full"));
  }
  return new Promise<Lane>((resolve, reject) => {
    const stopWaiting = (error: IsolatedRpcError) => {
      removeControlAdmission(ctx, admission);
      reject(error);
      ctx.schedule();
    };
    const abort = () => stopWaiting(new IsolatedRpcError("cancelled"));
    const timer = setTimeout(
      () => stopWaiting(ctx.reject(labels, "deadline")),
      mode === "setupCheck" ? limits.controlWaitMs : REGISTRATION_WAIT_MS,
    );
    timer.unref();
    const admission: ControlAdmission = {
      mode,
      orgId,
      signal,
      resolve,
      reject,
      cleanup: () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      },
    };
    ctx.waitingControl.push(admission);
    signal.addEventListener("abort", abort, { once: true });
    ctx.schedule();
  });
}

export function admitControlQueue(ctx: LaneSupervisorContext): void {
  if (ctx.waitingControl.length === 0 || ctx.lifetime.aborted) return;
  if (ctx.options.quota.inBackoff(ctx.options.revision)) {
    for (const waiting of ctx.waitingControl.splice(0)) {
      waiting.cleanup();
      waiting.reject(
        ctx.reject(
          { laneClass: "control", mode: waiting.mode, role: "none", orgId: waiting.orgId },
          "crash_backoff",
        ),
      );
    }
    return;
  }
  for (const admission of [...ctx.waitingControl]) {
    const lease = ctx.options.quota.process(admission.mode);
    if (lease) {
      removeControlAdmission(ctx, admission);
      ctx.startControl(admission, lease);
    }
  }
}
