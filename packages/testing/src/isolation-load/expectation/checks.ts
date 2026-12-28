import { percentile, summarize } from "../stats.js";
import type { PathStats } from "./calibration.js";
import { componentsOf, type ExpectationKind, type PathComponent, RULES } from "./rules.js";

// ---------------------------------------------------------------------------------------------
// Validity
// ---------------------------------------------------------------------------------------------

/**
 * A step whose idle reap took the lane stop grace or longer (ruling on #2287): the grace the leak
 * check relies on did not hold, so the step is invalid, like a saturated host, and is run again.
 */
export const LANE_STOP_INVALID = "invalid: lane stop over grace";

export interface WindowValidity {
  status: "valid" | "invalid: host saturated" | typeof LANE_STOP_INVALID | "no data";
  controlRise: number | null;
  cpuPressure: number | null;
  reason?: string;
}

/** CPU pressure (`some`) averaged over an interval, from two `total` readings in µs. */
export function averagePressure(
  start: { at: number; totalUs: number } | null,
  end: { at: number; totalUs: number } | null,
): number | null {
  if (!start || !end || !(end.at > start.at)) return null;
  return Math.max(0, end.totalUs - start.totalUs) / ((end.at - start.at) * 1_000);
}

/**
 * A step or window is `invalid: host saturated` when its control member p95 rose more than 20%
 * over the first step's control, or the CPU pressure of its control arm is above its pin. It is
 * {@link LANE_STOP_INVALID} when it is not saturated and an idle reap took the lane stop grace or
 * longer (`laneStopMs`, the longest). Unreadable pressure is no data, judged a miss.
 */
export function windowValidity(input: {
  controlP95: number | null;
  firstControlP95: number | null;
  cpuPressure: number | null;
  /** The step's longest idle reap when it reached the grace; absent when every one was below. */
  laneStopMs?: number;
}): WindowValidity {
  const { controlP95, firstControlP95, cpuPressure } = input;
  const controlRise =
    controlP95 === null || firstControlP95 === null || firstControlP95 <= 0
      ? null
      : controlP95 / firstControlP95 - 1;
  const saturated =
    (controlRise !== null && controlRise > RULES.controlRise) ||
    (cpuPressure !== null && cpuPressure > RULES.cpuPressure);
  if (input.laneStopMs !== undefined && !saturated)
    return {
      status: LANE_STOP_INVALID,
      controlRise,
      cpuPressure,
      reason: `an idle reap took ${input.laneStopMs.toFixed(0)} ms from the reaper's tick to the container gone, not below the ${RULES.laneStopGraceMs / 1000} s grace`,
    };
  if (cpuPressure === null)
    return { status: "no data", controlRise, cpuPressure, reason: "CPU pressure unreadable" };
  if (controlRise === null)
    return { status: "no data", controlRise, cpuPressure, reason: "no control member p95" };
  if (controlRise > RULES.controlRise)
    return {
      status: "invalid: host saturated",
      controlRise,
      cpuPressure,
      reason: `control p95 rose ${(controlRise * 100).toFixed(1)}% over the first step's`,
    };
  if (cpuPressure > RULES.cpuPressure)
    return {
      status: "invalid: host saturated",
      controlRise,
      cpuPressure,
      reason: `control-arm CPU pressure ${(cpuPressure * 100).toFixed(1)}% above its pin`,
    };
  return { status: "valid", controlRise, cpuPressure };
}

// ---------------------------------------------------------------------------------------------
// Leak check & path stages
// ---------------------------------------------------------------------------------------------

/**
 * Resources at the window's start and 30 s after the burst ends; null: not measured. The lanes'
 * heap after GC is report-only (#1519 ruling) and not among them.
 */
export interface LeakMetrics {
  kernelHeapAfterGcBytes: number | null;
  kernelHandles: number | null;
  lanes: number | null;
  pgBackends: number | null;
}

export interface LeakCheck {
  status: "pass" | "leak" | "no data";
  rows: Array<{
    metric: keyof LeakMetrics;
    start: number | null;
    after: number | null;
    over: boolean | null;
    /** Set on a lane-count rise: why it is or is not a leak. */
    note?: string;
  }>;
}

/**
 * What explains a lane-count rise (coordinator ruling on the 4.3a gate round, 2026-12-19): the
 * `pressure` lane starts recorded from the window's start to the leak reading, and the lane count
 * the harness waited for after the load stopped, bounded by the idle reap interval.
 */
export interface LaneRise {
  pressureStarts: number;
  /** The last lane count read while waiting, and when, in ms after the load stopped. */
  reaped: { lanes: number | null; afterMs: number };
  /** The run's `idleReapMs`; the bound is this plus {@link RULES.laneStopGraceMs}. */
  idleReapMs: number;
}

/**
 * How long after the load stopped the harness waits for a risen lane count to come back: the idle
 * reap interval plus the reaper's grace. A harness self-test takes its scale's share, like the leak
 * wait, so it never waits a full reap interval; its expectations are no data anyway.
 */
export function laneReapWaitMs(idleReapMs: number, scale = 1): number {
  return (idleReapMs + RULES.laneStopGraceMs) * scale;
}

function evaluateLaneRise(
  start: number,
  after: number,
  rise: LaneRise | undefined,
): LeakCheck["rows"][number] {
  const extra = after - start;
  const bound = (rise?.idleReapMs ?? 0) + RULES.laneStopGraceMs;
  if (!rise) return { metric: "lanes", start, after, over: true, note: "no lane start record" };
  if (extra > rise.pressureStarts)
    return {
      metric: "lanes",
      start,
      after,
      over: true,
      note: `${extra} extra lanes, ${rise.pressureStarts} pressure starts`,
    };
  const { lanes, afterMs } = rise.reaped;
  if (lanes === null || lanes > start || afterMs > bound)
    return {
      metric: "lanes",
      start,
      after,
      over: true,
      note: `not back at ${start} within ${bound / 1000} s of the load stopping (${lanes ?? "unread"} at ${(afterMs / 1000).toFixed(1)} s)`,
    };
  return {
    metric: "lanes",
    start,
    after,
    over: false,
    note: `${extra} pressure lane(s), back at ${lanes} ${(afterMs / 1000).toFixed(1)} s after the load stopped`,
  };
}

/**
 * No leak: every metric 30 s after the burst is at most 10% above the window's start. A lane-count
 * rise above that is no leak only when every extra lane is a recorded pressure start and the count
 * was back at the window's start within the idle reap interval after the load stopped (plus the
 * reaper's grace); heap, handles and PostgreSQL backends have no such exception.
 */
export function leakCheck(start: LeakMetrics, after: LeakMetrics, rise?: LaneRise): LeakCheck {
  const rows = (Object.keys(start) as (keyof LeakMetrics)[]).map((metric) => {
    const a = start[metric];
    const b = after[metric];
    const over = a === null || b === null ? null : b > a * (1 + RULES.leakRise);
    if (metric !== "lanes" || over !== true || a === null || b === null)
      return { metric, start: a, after: b, over };
    return evaluateLaneRise(a, b, rise);
  });
  let status: LeakCheck["status"] = "pass";
  if (rows.some((r) => r.over === null)) status = "no data";
  else if (rows.some((r) => r.over)) status = "leak";
  return { status, rows };
}

export interface PathStageRow {
  component: PathComponent;
  m: number;
  /**
   * Median of T_c over the window's isolated samples of the kind; null when not traced. For the
   * net handler its own work, the upstream's time excluded.
   */
  median: number | null;
  /**
   * The net handler only (ruling on #2287): the median of the upstream's time its T_c excludes,
   * reported as its own external stage so the handler's time still sums; null when not measured.
   */
  externalMedian?: number | null;
  /** L_c = m_c · p99_c. */
  limit: number | null;
  status: "pass" | "above L_c" | "no data";
}

function classifyStageRow(median: number | null, limit: number | null): PathStageRow["status"] {
  if (median === null || limit === null) return "no data";
  return median > limit ? "above L_c" : "pass";
}

/**
 * `T_c` is component `c`'s stage time in one isolated call, its thread's schedstat wait over the
 * stage subtracted; the row misses when the median of `T_c` is above `L_c = m_c · p99_c`.
 */
export function pathStageCheck(
  kind: ExpectationKind,
  stageTimes: Partial<Record<PathComponent, readonly number[]>>,
  path: PathStats,
  netExternal?: readonly number[],
): { status: "pass" | "miss" | "no data"; rows: PathStageRow[] } {
  const medianOf = (times: readonly number[] | undefined) =>
    times && times.length > 0 ? summarize(times).p50 : null;
  const rows = componentsOf(kind).map(([component, m]): PathStageRow => {
    const p99 = path[component]?.p99 ?? null;
    const limit = p99 === null ? null : m * p99;
    const median = medianOf(stageTimes[component]);
    const status = classifyStageRow(median, limit);
    return {
      component,
      m,
      median,
      limit,
      status,
      ...(component === "net-handler" && { externalMedian: medianOf(netExternal) }),
    };
  });
  let status: "pass" | "miss" | "no data" = "pass";
  if (rows.some((r) => r.status === "no data")) status = "no data";
  else if (rows.some((r) => r.status === "above L_c")) status = "miss";
  return { status, rows };
}

// ---------------------------------------------------------------------------------------------
// Tail attribution & lane stop
// ---------------------------------------------------------------------------------------------

export interface Interval {
  start: number;
  end: number;
}

/** The own-time sources, in the spec's fixed order. */
export const OWN_SOURCES = ["gc", "stalls", "throttled", "waits", "path"] as const;
export type OwnSource = (typeof OWN_SOURCES)[number];

/**
 * A source as intervals on the call's clock, or as a duration without a position (the lane's
 * `throttled_usec` delta, a path stage's time above `L_c`). Null: not measured for this call.
 */
export type SourceTime = { intervals: Interval[] } | { ms: number } | null;

export interface TailCall {
  id: string;
  start: number;
  end: number;
  sources: Record<OwnSource, SourceTime>;
  /**
   * The upstream's own time the net handler's T_c excludes (ruling on #2287: a model stream's
   * wait for the upstream's headers and its body reads, a connector call's fake MCP server time),
   * reported beside the own-time sources; null when the call has none measured.
   */
  externalMs: number | null;
  /** Time of the call covered by its traced stages. */
  stagesMs: number | null;
}

export interface TailRow {
  id: string;
  durationMs: number;
  excessMs: number;
  own: Record<OwnSource, number | null>;
  ownMs: number | null;
  externalMs: number | null;
  verdict: "external" | "own" | "unattributed";
  note?: string;
}

export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const i of sorted) {
    const last = merged.at(-1);
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else merged.push({ ...i });
  }
  return merged;
}

export const intervalLength = (intervals: readonly Interval[]) =>
  intervals.reduce((sum, i) => sum + (i.end - i.start), 0);

export function clip(intervals: readonly Interval[], window: Interval): Interval[] {
  return intervals.flatMap((i) => {
    const start = Math.max(i.start, window.start);
    const end = Math.min(i.end, window.end);
    return end > start ? [{ start, end }] : [];
  });
}

/**
 * Kernel lock waits and the lanes' heap after GC are report-only, never verdict inputs (#1519
 * ruling). That does not relax the verdict: a tail whose time sits in an unmeasured lock wait is
 * not attributed to a known stage, so its stage coverage falls below 90% and it is unattributed,
 * which still misses the row.
 *
 * Attributes one tail sample. Its own time is the union of the sources within the call, taken in
 * the fixed order: each source counts only time no earlier source covered (a positionless
 * duration counts against the time still uncovered). Own time at least 50% of the excess is our
 * own; stages covering less than 90% of the duration, or a source not measured, is unattributed.
 * Either misses the row.
 */
export function attributeTail(call: TailCall, medianMs: number): TailRow {
  const durationMs = call.end - call.start;
  const excessMs = durationMs - medianMs;
  const window = { start: call.start, end: call.end };
  const own = Object.fromEntries(OWN_SOURCES.map((s) => [s, null])) as Record<
    OwnSource,
    number | null
  >;
  let covered: Interval[] = [];
  let positionless = 0;
  const missing: OwnSource[] = [];
  for (const source of OWN_SOURCES) {
    const time = call.sources[source];
    if (time === null) {
      missing.push(source);
      continue;
    }
    const before = intervalLength(covered) + positionless;
    if ("intervals" in time) {
      covered = mergeIntervals([...covered, ...clip(time.intervals, window)]);
      own[source] = Math.max(0, intervalLength(covered) + positionless - before);
    } else {
      const free = Math.max(0, durationMs - before);
      const add = Math.min(Math.max(0, time.ms), free);
      positionless += add;
      own[source] = add;
    }
  }
  const ownMs = missing.length > 0 ? null : intervalLength(covered) + positionless;
  const base = { id: call.id, durationMs, excessMs, own, ownMs, externalMs: call.externalMs };
  if (missing.length > 0)
    return { ...base, verdict: "unattributed", note: `not measured: ${missing.join(", ")}` };
  if (call.stagesMs === null || call.stagesMs < RULES.stageCoverage * durationMs)
    return {
      ...base,
      verdict: "unattributed",
      note:
        call.stagesMs === null
          ? "stages not traced"
          : `stages cover ${((call.stagesMs / durationMs) * 100).toFixed(1)}%`,
    };
  if (ownMs !== null && excessMs > 0 && ownMs >= RULES.ownShare * excessMs)
    return { ...base, verdict: "own" };
  return { ...base, verdict: "external" };
}

/** The tail samples of an arm in a window: at or above its p99. */
export function tailCut(durations: readonly number[]): number | null {
  return percentile(
    [...durations].sort((a, b) => a - b),
    99,
  );
}

/** The tail samples of each kind (at or above its p99), the traced sub-window's stop condition. */
export function tailCount(durations: readonly number[]): number {
  const cut = tailCut(durations);
  return cut === null ? 0 : durations.filter((ms) => ms >= cut).length;
}

/**
 * The lane stop check of a step (coordinator ruling on #2287): the longest observed idle reap,
 * from the reaper's tick to the container gone, must be below {@link RULES.laneStopGraceMs};
 * otherwise the step is invalid, never silently leak-free. Null when no lane was reaped.
 */
export function laneStopCheck(stops: ReadonlyArray<{ reapedAt: number; goneAt: number }>): {
  maxMs: number | null;
  count: number;
  ok: boolean;
} {
  const durations = stops.map((s) => Math.max(0, s.goneAt - s.reapedAt));
  const maxMs = durations.length === 0 ? null : Math.max(...durations);
  return { maxMs, count: durations.length, ok: maxMs === null || maxMs < RULES.laneStopGraceMs };
}
