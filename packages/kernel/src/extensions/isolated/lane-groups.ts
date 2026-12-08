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

export const SCALE_DOWN_MS = 60_000;
const SCALE_UP_UTILIZATION = 0.7;
const SCALE_DOWN_UTILIZATION = 0.3;

const CPU_SCALE_UP = 0.65;
const THROTTLED_SCALE_UP = 0.05;

export interface LanePressure {
  cpu: number;
  throttled: number;
}

function changeCount(counts: Map<string, number>, principal: string, delta: 1 | -1): void {
  const count = (counts.get(principal) ?? 0) + delta;
  if (count > 0) counts.set(principal, count);
  else counts.delete(principal);
}

export type LaneReservationState = {
  calls: Record<WorkKind, number>;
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
  }

  changeReservation(slot: Slot, work: WorkKind, principal: string, delta: 1 | -1): void {
    slot.calls[work] += delta;
    if (work === "unary") {
      changeCount(slot.unaryByPrincipal, principal, delta);
      changeCount(this.unaryByPrincipal, principal, delta);
      if (!this.unaryByPrincipal.has(principal)) this.dominantPrincipals.delete(principal);
    }
  }

  pickSlot(
    work: WorkKind,
    principal: string,
    ready: boolean,
    limits: IsolatedCapacity,
    laneClass: ServingLaneClass,
    now: number,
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
    // Keep a dominant burst together through brief drops in concurrency. Retain the
    // affinity only while that principal has unary reservations in this group.
    if (work === "unary" && running > 0 && demand >= cap) this.dominantPrincipals.add(principal);
    const dominant = work === "unary" && this.dominantPrincipals.has(principal);
    let preferred: Slot | undefined;
    let affinity = 0;
    let lowest = Infinity;
    for (const slot of this.slots) {
      if (slot.ready !== ready || slot.closing || slot.calls[work] >= capacity[work]) continue;
      const own = slot.unaryByPrincipal.get(principal) ?? 0;
      if (contested && own >= cap) continue;
      const matching = dominant && own > slot.calls.unary - own ? own : 0;
      const pressure = slot.pressure?.(now);
      const score =
        slot.calls.unary / capacity.unary +
        slot.calls.stream / capacity.stream +
        (pressure?.cpu ?? 0) +
        2 * (pressure?.throttled ?? 0);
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
      if (!hot && slot.calls.unary < limit.unary && slot.calls.stream < limit.stream) return false;
      if (hot && slot.calls.unary + slot.calls.stream > 0) busyPressure = true;
    }
    return busyPressure;
  }

  private utilization(slots: readonly Slot[], capacity: Record<WorkKind, number>): number {
    if (slots.length === 0) return 0;
    let unary = 0;
    let streams = 0;
    for (const slot of slots) {
      unary += slot.calls.unary;
      streams += slot.calls.stream;
    }
    return Math.max(
      unary / (slots.length * capacity.unary),
      streams / (slots.length * capacity.stream),
    );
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
    const idle = open.filter((slot) => slot.ready && slot.calls.unary + slot.calls.stream === 0);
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
