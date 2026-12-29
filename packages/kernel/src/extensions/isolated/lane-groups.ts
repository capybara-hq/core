import { extensionPointRefs, type StaticExtensionManifest } from "@capybara-hq/plugin-sdk";
import type { IsolatedCapacity } from "../../config/capacity-presets.js";
import type { ServingDemand } from "./demand.js";

export type ServingLaneClass = "standard" | "stream";
export type ServingMode = "org" | "deployment";
export type WorkKind = "unary" | "stream";

export function laneClassOf(
  manifest: StaticExtensionManifest,
  configured: IsolatedCapacity["laneClass"],
): ServingLaneClass {
  if (configured !== "auto") return configured;
  return extensionPointRefs(manifest.provides ?? []).some((point) =>
    /^(channel|model-provider)@/.test(point),
  )
    ? "stream"
    : "standard";
}

export function laneSlots(limits: IsolatedCapacity, laneClass: ServingLaneClass) {
  return laneClass === "standard"
    ? { unary: limits.callsPerLane, stream: limits.standardStreamsPerLane }
    : { unary: limits.streamCallsPerLane, stream: limits.streamStreamsPerLane };
}

/**
 * A slot's capacity for `work`: the configured one, never above what its RPC peer was built for
 * when the lane was created (`LaneReservationState.slots`).
 */
export function capOf(
  slot: { slots?: Record<WorkKind, number> },
  capacity: Record<WorkKind, number>,
  work: WorkKind,
): number {
  return Math.min(capacity[work], slot.slots?.[work] ?? Infinity);
}

export const SCALE_DOWN_MS = 60_000;
const SCALE_UP_UTILIZATION = 0.7;
const SCALE_DOWN_UTILIZATION = 0.3;

const CPU_SCALE_UP = 0.65;
/**
 * Throttled time per elapsed time that opens another lane. It replaced 5% of CFS periods
 * throttled, calibrated on 100 ms periods: in 18,435 five-second lane windows on the 4.3
 * reference host with 100 ms periods, windows with 4 to 10% of periods throttled spent a median
 * 2.3 to 3.2% of their time throttled (#1519). A time share keeps that meaning at the 10 ms period.
 */
export const THROTTLED_SCALE_UP = 0.025;
// A throttled time share is about half the throttled-period share it replaced at the scale-up
// threshold (#1519), so it weighs twice the former 2 in a lane's placement score.
const THROTTLED_PLACEMENT_WEIGHT = 4;
// Placement cost of another burst's home lane: as much as one full lane of load.
const HOME_LANE_PENALTY = 1;

export interface LanePressure {
  /** CPU used, as a share of the lane's quota. */
  cpu: number;
  /** The share of elapsed time the lane's cgroup was throttled. */
  throttled: number;
}

function changeCount(counts: Map<string, number>, principal: string, delta: 1 | -1): void {
  const count = (counts.get(principal) ?? 0) + delta;
  if (count > 0) counts.set(principal, count);
  else counts.delete(principal);
}

export function foregroundSlots(streams: number): number {
  return Math.max(1, Math.floor(streams / 2));
}

export type LaneReservationState = {
  foreground?: number;
  deviceControls?: number;
  calls: Record<WorkKind, number>;
  /**
   * The slots the lane's RPC peer was built for (its `inFlight` and `waits` limits), fixed when the
   * lane was created: admission never reserves past them, so raising the hot capacity takes effect
   * on new lanes and never overloads an existing one (#1859 follow-up L1). Absent: no own cap.
   */
  slots?: Record<WorkKind, number>;
  ready: boolean;
  closing: boolean;
  idleSince: number;
  unaryByPrincipal: Map<string, number>;
  pressure?: ((now: number) => LanePressure | undefined) | undefined;
};

export class LaneGroup<Slot extends LaneReservationState, Admission extends { queuedAt: number }> {
  readonly slots = new Set<Slot>();
  readonly waiting: Admission[] = [];
  private readonly waitingByPrincipal = new Map<string, number>();
  private readonly unaryByPrincipal = new Map<string, number>();
  private readonly dominantPrincipals = new Set<string>();
  private readonly homes = new Map<string, Slot>();
  lowSince: number | undefined;
  crashedAt: number | undefined;
  demand: ServingDemand | undefined;
  minWarm = 0;
  stagingWarm = 0;
  startupWarm = 0;

  constructor(
    readonly key: string,
    readonly mode: ServingMode,
    readonly orgId: string | undefined,
  ) {}

  remove(admission: Admission): boolean {
    const index = this.waiting.indexOf(admission);
    if (index === -1) return false;
    this.waiting.splice(index, 1);
    return true;
  }

  changeWaiting(principal: string, delta: 1 | -1): void {
    changeCount(this.waitingByPrincipal, principal, delta);
    this.forgetIfDrained(principal);
  }

  changeReservation(slot: Slot, work: WorkKind, principal: string, delta: 1 | -1): void {
    slot.calls[work] += delta;
    if (work === "unary") {
      changeCount(slot.unaryByPrincipal, principal, delta);
      changeCount(this.unaryByPrincipal, principal, delta);
      this.forgetIfDrained(principal);
    }
  }

  /** A lane leaving the group releases every burst that called it home. */
  forgetSlot(slot: Slot): void {
    for (const [principal, home] of this.homes) if (home === slot) this.homes.delete(principal);
  }

  // A burst keeps its affinity while it has reservations or queued calls in this group. All of
  // its reservations can finish together, e.g. after a kernel event-loop pause, while its next
  // calls still wait; treating that instant as drained would move the burst onto another lane.
  // Also called when a call that was picked a lane is refused before it queued or reserved.
  forgetIfDrained(principal: string): void {
    if (this.unaryByPrincipal.has(principal) || this.waitingByPrincipal.has(principal)) return;
    this.dominantPrincipals.delete(principal);
    this.homes.delete(principal);
  }

  pickSlot(
    work: WorkKind,
    principal: string,
    ready: boolean,
    limits: IsolatedCapacity,
    laneClass: ServingLaneClass,
    now: number,
    foreground = false,
  ): Slot | undefined {
    const capacity = laneSlots(limits, laneClass);
    const cap = Math.max(
      1,
      Math.floor((capacity.unary * limits.maxUnaryPerPrincipalLanePercent) / 100),
    );
    const contested =
      work === "unary" &&
      this.waitingByPrincipal.size > Number(this.waitingByPrincipal.has(principal));
    const running = this.unaryByPrincipal.get(principal) ?? 0;
    const demand = running + Math.max(1, this.waitingByPrincipal.get(principal) ?? 0);
    // A principal whose demand reaches its per-lane share is a burst. It gets one home lane and
    // keeps it until its work in this group drains (forgetIfDrained), so it is neither spread over
    // the group nor moved when its concurrency dips. Other callers avoid home lanes while they can.
    if (work === "unary" && demand >= cap) this.dominantPrincipals.add(principal);
    const dominant = work === "unary" && this.dominantPrincipals.has(principal);
    const eligible = (slot: Slot): boolean =>
      slot.ready === ready &&
      !slot.closing &&
      (!foreground || (slot.foreground ?? 0) < foregroundSlots(capOf(slot, capacity, "stream"))) &&
      slot.calls[work] < capOf(slot, capacity, work) &&
      !(contested && (slot.unaryByPrincipal.get(principal) ?? 0) >= cap);
    let home = dominant ? this.homes.get(principal) : undefined;
    if (home && (!this.slots.has(home) || home.closing)) {
      this.homes.delete(principal);
      home = undefined;
    }
    if (home && eligible(home)) return home;
    const homes = new Set(this.homes.values());
    const preferred = this.bestEligibleSlot(
      eligible,
      principal,
      dominant,
      home,
      homes,
      capacity,
      now,
    );
    // Only a ready lane becomes a home; a burst spilling past its home's share keeps that home.
    if (dominant && preferred && ready && !home) {
      this.homes.set(principal, preferred);
    }
    return preferred;
  }

  private bestEligibleSlot(
    eligible: (slot: Slot) => boolean,
    principal: string,
    dominant: boolean,
    home: Slot | undefined,
    homes: ReadonlySet<Slot>,
    capacity: ReturnType<typeof laneSlots>,
    now: number,
  ): Slot | undefined {
    let preferred: Slot | undefined;
    let affinity = 0;
    let lowest = Infinity;
    for (const slot of this.slots) {
      if (!eligible(slot)) continue;
      const own = slot.unaryByPrincipal.get(principal) ?? 0;
      // A burst without a home adopts the lane where it already holds the majority.
      const matching = dominant && !home && own > slot.calls.unary - own ? own : 0;
      const pressure = slot.pressure?.(now);
      const score =
        slot.calls.unary / capOf(slot, capacity, "unary") +
        slot.calls.stream / capOf(slot, capacity, "stream") +
        (pressure?.cpu ?? 0) +
        THROTTLED_PLACEMENT_WEIGHT * (pressure?.throttled ?? 0) +
        (homes.has(slot) && slot !== home ? HOME_LANE_PENALTY : 0);
      if (matching > affinity || (matching === affinity && score < lowest)) {
        preferred = slot;
        affinity = matching;
        lowest = score;
      }
    }
    return preferred;
  }

  /** Advisory pressure can open spare capacity in this group, never reclaim another group's lane. */
  shouldGrowForPressure(
    limits: IsolatedCapacity,
    laneClass: ServingLaneClass,
    now: number,
  ): boolean {
    if (this.slots.size >= limits.maxLanesPerGroup) return false;
    const limit = laneSlots(limits, laneClass);
    let busyPressure = false;
    for (const slot of this.slots) {
      if (slot.closing || !slot.ready) return false;
      const pressure = slot.pressure?.(now);
      const hot =
        pressure !== undefined &&
        (pressure.cpu >= CPU_SCALE_UP || pressure.throttled >= THROTTLED_SCALE_UP);
      if (
        !hot &&
        slot.calls.unary < capOf(slot, limit, "unary") &&
        slot.calls.stream < capOf(slot, limit, "stream")
      )
        return false;
      if (hot && slot.calls.unary + slot.calls.stream > 0) busyPressure = true;
    }
    return busyPressure;
  }

  /** The share of the slots' capacity in use, each slot counted at its own cap ({@link capOf}). */
  private utilization(slots: readonly Slot[], capacity: Record<WorkKind, number>): number {
    if (slots.length === 0) return 0;
    let unary = 0;
    let streams = 0;
    let unaryCap = 0;
    let streamCap = 0;
    for (const slot of slots) {
      unary += slot.calls.unary;
      streams += slot.calls.stream;
      unaryCap += capOf(slot, capacity, "unary");
      streamCap += capOf(slot, capacity, "stream");
    }
    return Math.max(unary / unaryCap, streams / streamCap);
  }

  shouldGrow(limits: IsolatedCapacity, laneClass: ServingLaneClass, now: number): boolean {
    if (this.slots.size >= limits.maxLanesPerGroup) return false;
    const running = [...this.slots].filter((slot) => !slot.closing);
    if (running.length === 0) return this.waiting.length > 0;
    // Pending processes already add projected capacity. A queue timeout cannot launch repeatedly
    // while another process is still initializing.
    const ready = running.every((slot) => slot.ready);
    if (!ready && this.waiting.length === 0) return false;
    const oldest = this.waiting[0];
    return (
      this.utilization(running, laneSlots(limits, laneClass)) > SCALE_UP_UTILIZATION ||
      (ready && oldest !== undefined && now - oldest.queuedAt >= limits.scaleUpQueueMs)
    );
  }

  warmFloor(limits: IsolatedCapacity): number {
    return Math.min(
      limits.maxLanesPerGroup,
      Math.max(this.minWarm, this.stagingWarm, this.startupWarm),
    );
  }

  reapAt(limits: IsolatedCapacity, laneClass: ServingLaneClass, now: number): number {
    if (this.waiting.length > 0) {
      this.lowSince = undefined;
      return Infinity;
    }
    const open = [...this.slots].filter((slot) => !slot.closing);
    const floor = this.warmFloor(limits);
    if (open.length <= floor) {
      this.lowSince = undefined;
      return Infinity;
    }
    const idle = open.filter(
      (slot) =>
        slot.ready && slot.calls.unary + slot.calls.stream + (slot.deviceControls ?? 0) === 0,
    );
    // Preserve the last warm process until its own idle timeout. The short reap window
    // only runs while the group has spare ready capacity throughout.
    const canShrink =
      open.length > 1 &&
      idle.length > 0 &&
      open.every((slot) => slot.ready) &&
      this.utilization(open, laneSlots(limits, laneClass)) < SCALE_DOWN_UTILIZATION;
    this.lowSince = canShrink ? (this.lowSince ?? now) : undefined;
    let due = this.lowSince === undefined ? Infinity : this.lowSince + SCALE_DOWN_MS;
    for (const slot of idle) due = Math.min(due, slot.idleSince + limits.idleReapMs);
    return due;
  }
}
