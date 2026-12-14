import { metrics } from "@opentelemetry/api";
import { DataPointType, MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { round } from "./stats.js";

/**
 * Replicas install independent in-memory OpenTelemetry readers. The driver samples all of them
 * together. The report takes counter and histogram differences within the steady window and
 * reports the gauges collected inside it. */

class InMemoryReader extends MetricReader {
  protected async onShutdown(): Promise<void> {}
  protected async onForceFlush(): Promise<void> {}
}

export interface HistogramValue {
  count: number;
  sum: number;
  boundaries: number[];
  counts: number[];
  max?: number | undefined;
}

export interface MetricPoint {
  name: string;
  attributes: Record<string, string>;
  /** A counter or gauge value, or a cumulative histogram. */
  value: number | HistogramValue;
}

export interface WindowBoundaries {
  start: MetricPoint[];
  end: MetricPoint[];
}

export interface HostSnapshot {
  at: number;
  points: MetricPoint[];
}

/** Auto is a policy. Only positive lane gauges show the actual classes each plugin received. */
export function observedServingClasses(snapshots: readonly HostSnapshot[]) {
  const classes = new Map<string, Set<string>>();
  for (const { points } of snapshots) {
    for (const { name, attributes, value } of points) {
      if (name !== "capybara.isolation.lanes" || typeof value !== "number" || !(value > 0))
        continue;
      const { plugin, lane_class: lane } = attributes;
      if (!plugin || (lane !== "standard" && lane !== "stream")) continue;
      const seen = classes.get(plugin) ?? new Set<string>();
      seen.add(lane);
      classes.set(plugin, seen);
    }
  }
  return Object.fromEntries(Array.from(classes, ([plugin, seen]) => [plugin, [...seen].sort()]));
}

let installed: { reader: InMemoryReader } | undefined;

/** Installs the in-memory reader as the global meter provider, once per process. */
export function installHostMetrics(): { collect(): Promise<MetricPoint[]> } {
  if (!installed) {
    const reader = new InMemoryReader();
    const provider = new MeterProvider({ readers: [reader] });
    if (!metrics.setGlobalMeterProvider(provider)) {
      throw new Error("Another OpenTelemetry meter provider is already installed");
    }
    installed = { reader };
  }
  const { reader } = installed;
  return {
    async collect() {
      const { resourceMetrics } = await reader.collect();
      const out: MetricPoint[] = [];
      for (const scope of resourceMetrics.scopeMetrics) {
        for (const metric of scope.metrics) {
          if (!metric.descriptor.name.startsWith("capybara.isolation.")) continue;
          for (const point of metric.dataPoints) {
            const attributes = Object.fromEntries(
              Object.entries(point.attributes).map(([key, value]) => [key, String(value)]),
            );
            if (metric.dataPointType === DataPointType.HISTOGRAM) {
              const value = point.value as {
                count: number;
                sum?: number;
                max?: number;
                buckets: { boundaries: number[]; counts: number[] };
              };
              out.push({
                name: metric.descriptor.name,
                attributes,
                value: {
                  count: value.count,
                  sum: value.sum ?? 0,
                  boundaries: value.buckets.boundaries,
                  counts: value.buckets.counts,
                  max: value.max,
                },
              });
            } else {
              out.push({ name: metric.descriptor.name, attributes, value: point.value as number });
            }
          }
        }
      }
      return out;
    },
  };
}

/** Percentiles estimated from bucket counts: the upper bound of the bucket holding the rank. */
export interface BucketSummary {
  count: number;
  /** Milliseconds. */
  mean: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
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

function matches(point: MetricPoint, name: string, match: Record<string, string> = {}): boolean {
  return (
    point.name === name &&
    Object.entries(match).every(([key, value]) => point.attributes[key] === value)
  );
}

function sumOf(points: MetricPoint[], name: string, match?: Record<string, string>): number {
  let total = 0;
  for (const point of points) {
    if (matches(point, name, match) && typeof point.value === "number") total += point.value;
  }
  return total;
}

function groupSum(points: MetricPoint[], name: string, by: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const point of points) {
    if (!matches(point, name) || typeof point.value !== "number") continue;
    const key = point.attributes[by] ?? "unknown";
    out[key] = (out[key] ?? 0) + point.value;
  }
  return out;
}

/** The merged histogram over matching points (same boundaries by construction). */
function histogram(
  points: MetricPoint[],
  name: string,
  match?: Record<string, string>,
): HistogramValue {
  const merged: HistogramValue = { count: 0, sum: 0, boundaries: [], counts: [] };
  for (const point of points) {
    if (!matches(point, name, match) || typeof point.value === "number") continue;
    const value = point.value;
    if (merged.boundaries.length === 0) {
      merged.boundaries = [...value.boundaries];
      merged.counts = value.counts.map(() => 0);
    }
    merged.count += value.count;
    merged.sum += value.sum;
    value.counts.forEach((count, i) => {
      merged.counts[i] = (merged.counts[i] ?? 0) + count;
    });
    merged.max = Math.max(merged.max ?? 0, value.max ?? 0);
  }
  return merged;
}

function minusHistogram(after: HistogramValue, before: HistogramValue): HistogramValue {
  return {
    count: after.count - before.count,
    sum: after.sum - before.sum,
    boundaries: after.boundaries,
    counts: after.counts.map((count, i) => count - (before.counts[i] ?? 0)),
    max: after.max,
  };
}

/** Bucket percentiles in milliseconds (the histograms record seconds). */
export function bucketSummary(value: HistogramValue): BucketSummary {
  const at = (p: number): number | null => {
    if (value.count <= 0) return null;
    const rank = Math.ceil((p / 100) * value.count);
    let seen = 0;
    for (let i = 0; i < value.counts.length; i++) {
      seen += value.counts[i] ?? 0;
      if (seen >= rank) {
        const bound = value.boundaries[i] ?? value.max ?? value.boundaries.at(-1) ?? 0;
        return round(bound * 1000);
      }
    }
    return null;
  };
  return {
    count: value.count,
    mean: value.count > 0 ? round((value.sum / value.count) * 1000) : null,
    p50: at(50),
    p95: at(95),
    p99: at(99),
  };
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
  // Only the whole-arm summary includes starts during warm-up.
  const armStart = boundaries ? first : (snapshots[0] ?? first);
  const delta = (name: string, match?: Record<string, string>) =>
    sumOf(last.points, name, match) - sumOf(first.points, name, match);
  const deltaBy = (name: string, by: string) => {
    const after = groupSum(last.points, name, by);
    const before = groupSum(first.points, name, by);
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(after)) {
      const moved = value - (before[key] ?? 0);
      if (moved > 0) out[key] = moved;
    }
    return out;
  };
  const hist = (name: string, match?: Record<string, string>) =>
    bucketSummary(
      minusHistogram(histogram(last.points, name, match), histogram(first.points, name, match)),
    );
  /** A counter by `reason` from the arm's first snapshot to the window's end. */
  const sinceArmStart = (name: string) => {
    const after = groupSum(last.points, name, "reason");
    const before = groupSum(armStart.points, name, "reason");
    return Object.fromEntries(
      Object.entries(after)
        .map(([reason, value]) => [reason, value - (before[reason] ?? 0)] as const)
        .filter(([, value]) => value > 0),
    );
  };
  const queue = hist("capybara.isolation.queue_seconds");
  const coldCalls = delta("capybara.isolation.cold_wait", { lane_class: "standard" });
  const saturation: HostMetricsReport["saturation"] = {};
  const plugins = new Set(
    inside.flatMap((s) =>
      s.points
        .filter((p) => p.name === "capybara.isolation.lanes")
        .map((p) => p.attributes.plugin ?? "unknown"),
    ),
  );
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
    const mean = (values: number[]) =>
      values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
    saturation[plugin] = {
      peakLanes: Math.max(0, ...lanes),
      meanLanes: round(mean(lanes)) ?? 0,
      peakBusyLanes: Math.max(0, ...busy),
      peakUtilization: round(Math.max(0, ...utilization)) ?? 0,
      meanUtilization: round(mean(utilization)) ?? 0,
    };
  }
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
      byReason: (() => {
        const after = groupSum(last.points, "capybara.isolation.lane_starts", "reason");
        const before = groupSum(armStart.points, "capybara.isolation.lane_starts", "reason");
        return Object.fromEntries(
          Object.entries(after)
            .map(([reason, value]) => [reason, value - (before[reason] ?? 0)] as const)
            .filter(([, value]) => value > 0),
        );
      })(),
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
    callbackPressure: deltaBy("harness.callback_pressure", "key"),
    rejections: {
      total: delta("capybara.isolation.rejections"),
      byReason: deltaBy("capybara.isolation.rejections", "reason"),
    },
    saturation,
    streamFrames: delta("capybara.isolation.stream_frames"),
    channelStreams: {
      frames:
        beforeFrames === null || afterFrames === null || afterFrames < beforeFrames
          ? null
          : afterFrames - beforeFrames,
      peakOpen: observed.length ? Math.max(...observed) : null,
    },
  };
}
