import { round } from "../stats.js";
import {
  type BucketSummary,
  bucketSummary,
  groupSum,
  type HostSnapshot,
  histogram,
  type MetricPoint,
  matches,
  minusHistogram,
  sumOf,
  type WindowBoundaries,
} from "./types.js";

interface PreflightRefusalCount {
  replica: number | null;
  limit: "org" | "principal" | "unknown";
  cause: "full" | "timeout" | "unknown";
  count: number;
}

type RefusalSeries = { attributes: MetricPoint["attributes"]; baseline: number; value: number };

function collectMonotonicRefusals(
  frames: readonly HostSnapshot[],
): Map<string, RefusalSeries> | null {
  let previous = new Map<string, RefusalSeries>();
  for (const [index, frame] of frames.toSorted((a, b) => a.at - b.at).entries()) {
    const current = new Map<string, RefusalSeries>();
    for (const { name, attributes, value } of frame.points) {
      if (name !== "capybara.isolation.rejections" || attributes.reason !== "preflight_limit")
        continue;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
      // Keep the full label set local until each series has passed the monotonicity check.
      const id = JSON.stringify(Object.entries(attributes).sort(([a], [b]) => a.localeCompare(b)));
      const prior = previous.get(id);
      if (current.has(id) || (prior && value < prior.value)) return null;
      current.set(id, {
        attributes,
        baseline: prior?.baseline ?? (index === 0 ? value : 0),
        value,
      });
      previous.delete(id);
    }
    // A cumulative series cannot disappear after its first observation.
    if (previous.size) return null;
    previous = current;
  }
  return previous;
}

/** Validate every observed cumulative series before grouping its window delta. */
function preflightRefusals(frames: readonly HostSnapshot[]): PreflightRefusalCount[] | null {
  const series = collectMonotonicRefusals(frames);
  if (!series) return null;

  const rows = new Map<string, PreflightRefusalCount>();
  for (const { attributes, baseline, value } of series.values()) {
    const count = value - baseline;
    if (!count) continue;
    const { limit, cause, "harness.replica": tag } = attributes;
    const replica = Number(tag);
    const row: PreflightRefusalCount = {
      replica:
        Number.isSafeInteger(replica) && replica >= 0 && String(replica) === tag ? replica : null,
      limit: limit === "org" || limit === "principal" ? limit : "unknown",
      cause: cause === "full" || cause === "timeout" ? cause : "unknown",
      count,
    };
    const group = JSON.stringify([row.replica, row.limit, row.cause]);
    const existing = rows.get(group);
    if (existing) existing.count += count;
    else rows.set(group, row);
  }
  return [...rows.values()].sort(
    (a, b) =>
      (a.replica ?? Infinity) - (b.replica ?? Infinity) ||
      a.limit.localeCompare(b.limit) ||
      a.cause.localeCompare(b.cause),
  );
}

export interface HostMetricsReport {
  /** Admission wait (`capybara.isolation.queue_seconds`), all lane groups. */
  queue: BucketSummary;
  queueByPath: { fast: BucketSummary; queued: BucketSummary };
  /** Kernel-side time before the frame reaches the lane (`call_overhead_seconds`). */
  overhead: { warm: BucketSummary; cold: BucketSummary };
  /**
   * Lane starts (`lane_starts`) by reason and their admission-to-initialize time, from the arm's
   * first snapshot for cold summaries, or between explicit boundaries for ramp windows.
   */
  laneStarts: { total: number; byReason: Record<string, number>; seconds: BucketSummary };
  /** Lane exits (`lane_exits`) and failed starts (`lane_start_failures`) by reason, whole arm. */
  laneExits: Record<string, number>;
  laneStartFailures: Record<string, number>;
  /** Calls that waited on a lane start over calls admitted to a serving lane. */
  coldWait: { calls: number; total: number; ratio: number | null };
  /** `overloaded` refusals before a lane, by reason. */
  callbackPressure?: Record<string, number>;
  rejections: { total: number; byReason: Record<string, number> };
  /** Null when the counter series cannot be differenced reliably. */
  preflightRefusals: PreflightRefusalCount[] | null;
  /** Per plugin: lanes by state and utilization over the window's gauge samples. */
  saturation: Record<
    string,
    {
      peakLanes: number;
      meanLanes: number;
      peakBusyLanes: number;
      peakUtilization: number;
      meanUtilization: number;
    }
  >;
  streamFrames: number;
  channelStreams: { frames: number | null; peakOpen: number | null };
}

/** Number of calls to one plugin deferred by the principal cap in this window. */
export function principalDeferrals(
  snapshots: readonly HostSnapshot[],
  window: { start: number; end: number },
  plugin: string,
  /** `adaptive`: only deferrals under the saturation-adaptive cap (plan 2.2i). */
  cap?: "fixed" | "adaptive",
): number | null {
  const inside = snapshots.filter(({ at }) => at >= window.start && at <= window.end);
  const first = inside[0];
  const last = inside.at(-1);
  if (!first || !last || first === last) return null;
  const name = "capybara.isolation.principal_deferrals";
  const match = cap === undefined ? { plugin } : { plugin, cap };
  return sumOf(last.points, name, match) - sumOf(first.points, name, match);
}

function positiveGroupDelta(
  afterPoints: MetricPoint[],
  beforePoints: MetricPoint[],
  name: string,
  by: string,
): Record<string, number> {
  const after = groupSum(afterPoints, name, by);
  const before = groupSum(beforePoints, name, by);
  const out = new Map<string, number>();
  for (const [key, value] of after) {
    const moved = value - (before.get(key) ?? 0);
    if (moved > 0) out.set(key, moved);
  }
  return Object.fromEntries(out);
}

function computeSaturation(inside: readonly HostSnapshot[]): HostMetricsReport["saturation"] {
  const mean = (values: number[]) =>
    values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
  const plugins = new Set(
    inside.flatMap((s) =>
      s.points
        .filter((p) => p.name === "capybara.isolation.lanes")
        .map((p) => p.attributes.plugin ?? "unknown"),
    ),
  );
  const entries: Array<[string, HostMetricsReport["saturation"][string]]> = [];
  for (const plugin of plugins) {
    const lanes = inside.map((s) =>
      sumOf(s.points, "capybara.isolation.lanes", { plugin, lane_class: "standard" }),
    );
    const busy = inside.map((s) =>
      sumOf(s.points, "capybara.isolation.lanes", {
        plugin,
        lane_class: "standard",
        state: "busy",
      }),
    );
    const utilization = inside.map((s) => {
      const values = s.points
        .filter((p) =>
          matches(p, "capybara.isolation.lane_utilization", { plugin, lane_class: "standard" }),
        )
        .map((p) => p.value as number);
      return values.length === 0 ? 0 : Math.max(...values);
    });
    entries.push([
      plugin,
      {
        peakLanes: Math.max(0, ...lanes),
        meanLanes: round(mean(lanes)) ?? 0,
        peakBusyLanes: Math.max(0, ...busy),
        peakUtilization: round(Math.max(0, ...utilization)) ?? 0,
        meanUtilization: round(mean(utilization)) ?? 0,
      },
    ]);
  }
  return Object.fromEntries(entries);
}

function computeChannelStreams(
  inside: readonly HostSnapshot[],
  first: HostSnapshot,
  last: HostSnapshot,
): HostMetricsReport["channelStreams"] {
  const channelSeries = (snapshot: HostSnapshot, name: string) => {
    const match = { plugin: "isolation-load-channel" };
    return snapshot.points.some((p) => matches(p, name, match) && typeof p.value === "number")
      ? sumOf(snapshot.points, name, match)
      : null;
  };
  const beforeFrames = channelSeries(first, "capybara.isolation.stream_frames");
  const afterFrames = channelSeries(last, "capybara.isolation.stream_frames");
  const observed = inside
    .map((s) => channelSeries(s, "capybara.isolation.streams"))
    .filter((v) => v !== null);
  return {
    frames:
      beforeFrames === null || afterFrames === null || afterFrames < beforeFrames
        ? null
        : afterFrames - beforeFrames,
    peakOpen: observed.length ? Math.max(...observed) : null,
  };
}

/** The window's view of the host metrics, or undefined when no snapshot falls inside it. */
export function hostMetricsReport(
  snapshots: readonly HostSnapshot[],
  window: { start: number; end: number },
  boundaries?: WindowBoundaries,
): HostMetricsReport | undefined {
  const inside = boundaries
    ? [
        { at: window.start, points: boundaries.start },
        ...snapshots.filter((s) => s.at > window.start && s.at < window.end),
        { at: window.end, points: boundaries.end },
      ]
    : snapshots.filter((s) => s.at >= window.start && s.at <= window.end);
  const first = inside[0];
  const last = inside.at(-1);
  if (!first || !last || first === last) return undefined;

  // Only the whole-arm summary includes starts during warm-up.
  const armStart = boundaries ? first : (snapshots[0] ?? first);
  const delta = (name: string, match?: Record<string, string>) =>
    sumOf(last.points, name, match) - sumOf(first.points, name, match);
  const hist = (name: string, match?: Record<string, string>) =>
    bucketSummary(
      minusHistogram(histogram(last.points, name, match), histogram(first.points, name, match)),
    );
  const sinceArmStart = (name: string) =>
    positiveGroupDelta(last.points, armStart.points, name, "reason");

  const queue = hist("capybara.isolation.queue_seconds");
  const coldCalls = delta("capybara.isolation.cold_wait", { lane_class: "standard" });

  return {
    queue,
    queueByPath: {
      fast: hist("capybara.isolation.queue_seconds", { admission_path: "fast" }),
      queued: hist("capybara.isolation.queue_seconds", { admission_path: "queued" }),
    },
    overhead: {
      warm: hist("capybara.isolation.call_overhead_seconds", { temperature: "warm" }),
      cold: hist("capybara.isolation.call_overhead_seconds", { temperature: "cold" }),
    },
    laneStarts: {
      total:
        sumOf(last.points, "capybara.isolation.lane_starts") -
        sumOf(armStart.points, "capybara.isolation.lane_starts"),
      byReason: sinceArmStart("capybara.isolation.lane_starts"),
      seconds: bucketSummary(
        minusHistogram(
          histogram(last.points, "capybara.isolation.lane_start_seconds"),
          histogram(armStart.points, "capybara.isolation.lane_start_seconds"),
        ),
      ),
    },
    laneExits: sinceArmStart("capybara.isolation.lane_exits"),
    laneStartFailures: sinceArmStart("capybara.isolation.lane_start_failures"),
    coldWait: {
      calls: coldCalls,
      total: queue.count,
      ratio: queue.count === 0 ? null : round(coldCalls / queue.count),
    },
    callbackPressure: positiveGroupDelta(
      last.points,
      first.points,
      "harness.callback_pressure",
      "key",
    ),
    preflightRefusals: preflightRefusals(inside),
    rejections: {
      total: delta("capybara.isolation.rejections"),
      byReason: positiveGroupDelta(
        last.points,
        first.points,
        "capybara.isolation.rejections",
        "reason",
      ),
    },
    saturation: computeSaturation(inside),
    streamFrames: delta("capybara.isolation.stream_frames"),
    channelStreams: computeChannelStreams(inside, first, last),
  };
}
