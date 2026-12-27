import { extensionPointRefs } from "@capybara-hq/plugin-sdk";
import type { IsolatedCapacity } from "../../../config/capacity-presets.js";
import { untilAborted } from "../../../until-aborted.js";
import {
  type LaneDemandSample,
  MINUTE_MS,
  type ServingGroupKey,
  warmLaneFloor,
} from "../demand.js";
import { laneSlots, SCALE_DOWN_MS } from "../lane-groups.js";
import type { LaneSnapshot } from "../metrics.js";
import { CRASH_HISTORY_MS, type WarmLaneTarget } from "./helpers.js";
import {
  callsOn,
  type LaneSupervisorContext,
  readyLanes,
  type ServingGroup,
  slotState,
} from "./types.js";

export function configuredWarmFloor(ctx: LaneSupervisorContext, active = true): number {
  const configured = ctx.options.demand?.configuredFloor() ?? (ctx.laneClass === "stream" ? 1 : 0);
  // A cold start can consume the entire policy deadline. Keep one lane for known
  // groups under the same authorization and capacity limits as other demand floors.
  if (extensionPointRefs(ctx.options.manifest.provides ?? []).includes("object-store@1")) {
    return Math.max(1, configured);
  }
  return active && ctx.options.manifest.permissions?.policyHooks?.length
    ? Math.max(1, configured)
    : configured;
}

export function computeWarmFloor(
  ctx: LaneSupervisorContext,
  demand: LaneDemandSample["demand"],
  active = true,
): number {
  const limits = ctx.limits();
  return warmLaneFloor(
    demand,
    laneSlots(limits, ctx.laneClass),
    configuredWarmFloor(ctx, active),
    limits.maxLanesPerGroup,
  );
}

export function getWarmTargets(ctx: LaneSupervisorContext): WarmLaneTarget[] {
  return [...ctx.groups.values()].flatMap((group) => {
    if (group.modelRole && group.modelRole !== ctx.options.modelProvider?.warmRole) return [];
    const count = readyLanes(group);
    return count ? [{ mode: group.mode, orgId: group.orgId, count }] : [];
  });
}

export function computeStartupWarmTargets(
  ctx: LaneSupervisorContext,
  samples: readonly LaneDemandSample[],
  replicas: number,
): WarmLaneTarget[] {
  return samples.map(({ mode, orgId, demand }) => ({
    mode,
    orgId,
    count: computeWarmFloor(ctx, {
      unary: Math.ceil(demand.unary / replicas),
      stream: Math.ceil(demand.stream / replicas),
    }),
  }));
}

export function countWarmStatus(
  ctx: LaneSupervisorContext,
  targets: readonly WarmLaneTarget[],
): number {
  let ready = 0;
  for (const { mode, orgId, count } of targets) {
    const group = ctx.groups.get(ctx.groupKey(mode, orgId));
    if (group) ready += Math.min(count, readyLanes(group));
  }
  return ready;
}

/** Bind the last synchronous admission check to this exact deployment seed. */
export function createStorageCutover(
  ctx: LaneSupervisorContext,
  group: ServingGroupKey,
  owner: AbortSignal,
) {
  const target = ctx.groups.get(ctx.groupKey("deployment", undefined));
  if (!target || group !== target) return;
  const seed = ctx.warming.get(target);
  if (seed?.reason !== "cutover" || seed.owner !== owner) return;
  const current = () =>
    !ctx.isDraining() && !seed.signal.aborted && ctx.warming.get(target) === seed;
  return {
    current,
    fence(confirm: () => boolean) {
      seed.confirm = confirm;
    },
  };
}

export function releaseWarmSeed(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  signal: AbortSignal,
): void {
  const warm = ctx.warming.get(group);
  if (warm?.signal !== signal) return;
  ctx.warming.delete(group);
  ctx.checkingWarm.delete(group);
  const ready = readyLanes(group);
  if (warm.reason === "prewarm") {
    group.startupWarm = Math.max(group.startupWarm, Math.min(ready, group.stagingWarm));
    if (!ready && !group.waiting.length && ![...group.slots].some((slot) => callsOn(slot) > 0)) {
      group.minWarm = configuredWarmFloor(ctx, false);
      if (!group.minWarm && !group.startupWarm) group.demand = undefined;
    }
  }
  group.stagingWarm = 0;
  for (const slot of group.slots) {
    if (slot.seed !== signal) continue;
    slot.seed = undefined;
    if (!slot.ready && !callsOn(slot)) {
      ctx.retire(slot);
      slot.stop.abort();
    }
  }
  ctx.forgetEmptyGroup(group);
}

/** Keeps serving admission independent of staging and respects the shared process quota. */
export async function prewarmLanes(
  ctx: LaneSupervisorContext,
  targets: readonly WarmLaneTarget[],
  signal: AbortSignal,
  reason: "prewarm" | "cutover",
): Promise<boolean> {
  if (ctx.isDraining()) return false;
  if (targets.length === 0) return true;
  // abort-any(rare): once per prewarm at startup or cutover
  const stopped = AbortSignal.any([signal, ctx.lifetime]);
  if (stopped.aborted) return false;
  let denied = false;
  const groups = targets
    .filter(({ count }) => count > 0)
    .map(({ mode, orgId, count }) => {
      const group = ctx.getGroup(mode, orgId);
      group.stagingWarm = Math.min(count, ctx.limits().maxLanesPerGroup);
      ctx.warming.set(group, {
        reason,
        owner: signal,
        signal: stopped,
        deny: () => {
          denied = true;
        },
      });
      return group;
    });
  if (groups.length === 0) return true;
  let check: () => void = () => {};
  const ready = new Promise<boolean>((resolve) => {
    check = () => {
      if (ctx.isDraining()) resolve(false);
      else if (
        groups.some((group) => {
          const warm = ctx.warming.get(group);
          return warm !== undefined && warm.signal !== stopped;
        })
      ) {
        resolve(false);
      } else if (groups.every((group) => readyLanes(group) >= group.stagingWarm)) {
        resolve(!denied);
      }
    };
    ctx.warmWaiters.add(check);
    check();
  });
  try {
    ctx.schedule();
    return await untilAborted(ready, stopped);
  } catch {
    return false;
  } finally {
    ctx.warmWaiters.delete(check);
    for (const group of groups) {
      if (ctx.warming.get(group)?.signal !== stopped) continue;
      releaseWarmSeed(ctx, group, stopped);
    }
    ctx.schedule();
  }
}

export function authorizeWarmGroup(ctx: LaneSupervisorContext, group: ServingGroup): void {
  if (ctx.checkingWarm.has(group)) return;
  const staging = ctx.warming.get(group);
  if (staging?.signal.aborted) return;
  const reason = staging?.reason ?? "prewarm";
  if (!ctx.options.demand) {
    if (staging) ctx.startServing(group, reason);
    return;
  }
  const eligible = ctx.options.demand.authorize(group, staging !== undefined);
  ctx.checkingWarm.set(group, eligible);
  void eligible
    .catch(() => false)
    .then((allowed) => {
      if (ctx.checkingWarm.get(group) !== eligible) return;
      ctx.checkingWarm.delete(group);
      if (ctx.lifetime.aborted || staging?.signal.aborted || ctx.warming.get(group) !== staging) {
        return;
      }
      if (!allowed || staging?.confirm?.() === false) {
        // Fence earlier openings while their seed owner is still available.
        if (staging) {
          staging.deny();
          releaseWarmSeed(ctx, group, staging.signal);
        }
        group.stagingWarm = 0;
        group.minWarm = 0;
        group.startupWarm = 0;
        group.demand = undefined;
        ctx.forgetEmptyGroup(group);
      } else if (!ctx.options.quota.admission.size && !group.waiting.length) {
        const count = [...group.slots].filter((slot) => !slot.closing).length;
        if (count < group.warmFloor(ctx.limits())) ctx.startServing(group, reason);
      }
      ctx.schedule();
    });
}

function sampleGroupDemands(ctx: LaneSupervisorContext, now: number): number {
  if (!ctx.options.demand || ctx.groups.size === 0) return Infinity;
  if (ctx.getDemandAt() <= now) {
    ctx.setDemandAt(now + MINUTE_MS);
    const samples: LaneDemandSample[] = [];
    for (const group of ctx.groups.values()) {
      if (!group.demand) continue;
      const demand = group.demand.percentile(now);
      group.minWarm = computeWarmFloor(ctx, demand, !group.demand.idleForWindow(now));
      // Retain the startup estimate until a complete local demand window replaces it.
      if (group.demand.idleForWindow(now) || group.demand.hasFullWindow(now)) {
        group.startupWarm = 0;
      }
      if (demand.unary || demand.stream) {
        samples.push({ mode: group.mode, orgId: group.orgId, demand });
      }
      ctx.forgetEmptyGroup(group);
    }
    ctx.options.demand.report(samples);
  }
  return ctx.getDemandAt();
}

function reconcileGroupGrowth(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  limits: IsolatedCapacity,
  now: number,
  canStart: boolean,
): number {
  const quota = ctx.options.quota;
  let next = Infinity;
  if (
    canStart &&
    !quota.atCapacity("serving") &&
    group.shouldGrowForPressure(limits, ctx.laneClass, now)
  ) {
    ctx.startServing(group, "pressure");
    next = Math.min(next, quota.nextStart("serving", now));
  }
  if (canStart && group.shouldGrow(limits, ctx.laneClass, now)) {
    if (group.waiting.length === 0) ctx.startServing(group);
    if (!quota.atCapacity("serving")) next = Math.min(next, quota.nextStart("serving", now));
  }
  if (canStart && group.waiting.length === 0 && quota.admission.size === 0) {
    const count = [...group.slots].filter((slot) => !slot.closing).length;
    if (count < group.warmFloor(limits) && !quota.atCapacity("serving")) {
      const retryAt = quota.nextStart("serving", now);
      if (retryAt <= now + 1 || retryAt === Infinity) {
        authorizeWarmGroup(ctx, group);
      }
      next = Math.min(next, quota.nextStart("serving", now));
    }
  }
  return next;
}

function reconcileGroupReap(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  limits: IsolatedCapacity,
  now: number,
): number {
  const reapAt = group.reapAt(limits, ctx.laneClass, now);
  if (reapAt > now) return reapAt;
  const low = group.lowSince !== undefined && now - group.lowSince >= SCALE_DOWN_MS;
  const idle = [...group.slots]
    .filter(
      (slot) =>
        slot.ready &&
        !slot.closing &&
        callsOn(slot) === 0 &&
        (low || now - slot.idleSince >= limits.idleReapMs),
    )
    .sort((a, b) => a.lastUsed - b.lastUsed)[0];
  if (idle) {
    group.lowSince = now;
    ctx.evict(idle, "idle_reap");
  }
  return Infinity;
}

function reconcileSingleGroup(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  limits: IsolatedCapacity,
  now: number,
  canStart: boolean,
): number {
  let next = Infinity;
  if (group.crashedAt !== undefined) {
    const forgetAt = group.crashedAt + CRASH_HISTORY_MS;
    if (forgetAt > now) next = Math.min(next, forgetAt);
    else {
      group.crashedAt = undefined;
      ctx.forgetEmptyGroup(group);
    }
  }
  next = Math.min(next, reconcileGroupGrowth(ctx, group, limits, now, canStart));
  const oldest = group.waiting[0];
  if (oldest && oldest.queuedAt + limits.scaleUpQueueMs > now) {
    next = Math.min(next, oldest.queuedAt + limits.scaleUpQueueMs);
  }
  return Math.min(next, reconcileGroupReap(ctx, group, limits, now));
}

export function reconcileLanes(ctx: LaneSupervisorContext): void {
  ctx.clearWake();
  const now = performance.now();
  const limits = ctx.limits();
  const quota = ctx.options.quota;
  const backoff = quota.backoffRemaining(ctx.options.revision);
  const backingOff = backoff > 0;
  let next = ctx.waitingControl.some(({ mode }) => !quota.atCapacity(mode))
    ? quota.nextStart("control", now)
    : Infinity;
  // A required store cannot receive demand while unready. Its explicit prewarm needs
  // a wake at backoff expiry even when there are no requests to drive the scheduler.
  if (backingOff && ctx.warming.size) next = Math.min(next, now + backoff);
  // the node budget refused a scale-up start: no growth or warm-up until the recheck
  const budgetBlocked = now < ctx.getBudgetBlockedUntil();
  if (budgetBlocked) next = Math.min(next, ctx.getBudgetBlockedUntil());
  // a paced principal's queued call is retried when its pacing interval ends
  next = Math.min(next, quota.nextPacedStart(now));
  next = Math.min(next, sampleGroupDemands(ctx, now));
  for (const check of ctx.warmWaiters) check();
  const canStart = !backingOff && !budgetBlocked;
  for (const group of ctx.groups.values()) {
    next = Math.min(next, reconcileSingleGroup(ctx, group, limits, now, canStart));
  }
  if (Number.isFinite(next)) {
    const timer = setTimeout(() => ctx.schedule(), Math.max(1, Math.ceil(next - now)));
    timer.unref();
    ctx.setWake(timer);
  }
}

/** The serving and control lanes as the gauges see them. */
export function* buildLaneSnapshot(ctx: LaneSupervisorContext): Iterable<LaneSnapshot> {
  const capacity = laneSlots(ctx.limits(), ctx.laneClass);
  const draining = ctx.isDraining();
  for (const group of ctx.groups.values()) {
    for (const slot of group.slots) {
      const calls = callsOn(slot);
      yield {
        ...ctx.servingLabels(group.mode, "none", slot.orgId),
        state: slotState(draining, slot, calls),
        calls,
        capacity: capacity.unary + capacity.stream,
      };
    }
  }
  for (const control of ctx.controls) {
    yield {
      laneClass: "control",
      mode: control.mode,
      role: "none",
      orgId: control.orgId,
      state: control.started ? "busy" : "starting",
      calls: control.started ? 1 : 0,
      capacity: 1,
    };
  }
}
