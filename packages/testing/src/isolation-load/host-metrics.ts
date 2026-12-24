import { metrics } from "@opentelemetry/api";
import {
  AggregationTemporality,
  DataPointType,
  InstrumentType,
  MeterProvider,
  MetricReader,
} from "@opentelemetry/sdk-metrics";
import { round } from "./stats.js";

/**
 * Replicas install independent in-memory OpenTelemetry readers. The driver samples all of them
 * together. The report takes counter and histogram differences within the steady window and
 * reports the gauges collected inside it. */

class InMemoryReader extends MetricReader {
  // Cumulative collection retains vanished attribute sets, counting a lane in both its
  // previous and current states. Only observable gauges describe the current snapshot.
  override selectAggregationTemporality(type: InstrumentType): AggregationTemporality {
    return type === InstrumentType.OBSERVABLE_GAUGE
      ? AggregationTemporality.DELTA
      : super.selectAggregationTemporality(type);
  }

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
export function installHostMetrics(modelPlugin?: string): { collect(): Promise<MetricPoint[]> } {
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
      const { resourceMetrics, errors } = await reader.collect();
      const out: MetricPoint[] =
        modelPlugin === undefined
          ? []
          : decodeModelPool({ scopeMetrics: resourceMetrics.scopeMetrics, errors }, modelPlugin);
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

interface PreflightRefusalCount {
  replica: number | null;
  limit: "org" | "principal" | "unknown";
  cause: "full" | "timeout" | "unknown";
  count: number;
}

/** Validate every observed cumulative series before grouping its window delta. */
function preflightRefusals(frames: readonly HostSnapshot[]): PreflightRefusalCount[] | null {
  type Series = { attributes: MetricPoint["attributes"]; baseline: number; value: number };
  let previous = new Map<string, Series>();
  for (const [index, frame] of frames.toSorted((a, b) => a.at - b.at).entries()) {
    const current = new Map<string, Series>();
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

  const rows = new Map<string, PreflightRefusalCount>();
  for (const { attributes, baseline, value } of previous.values()) {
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
    preflightRefusals: preflightRefusals(inside),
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

const poolName = "capybara.extension.net.pool_wait_seconds";
const poolStatus = "harness.model_pool_status";
const poolCap = "harness.model_pool_cap";
const readerErrors = [
  "collection_error",
  "wrong_type",
  "missing_plugin",
  "invalid_label",
  "invalid_histogram",
  "duplicate_series",
] as const;
type ReaderError = (typeof readerErrors)[number];
export interface PoolReaderInput {
  errors: readonly unknown[];
  scopeMetrics: readonly {
    metrics: readonly {
      descriptor: { name: string };
      dataPointType: DataPointType;
      dataPoints: readonly { attributes: Record<string, unknown>; value: unknown }[];
    }[];
  }[];
}

function validPoolHistogram(h: HistogramValue, queued: boolean) {
  const { count, sum, boundaries, counts } = h;
  return (
    Number.isSafeInteger(count) &&
    count >= 0 &&
    Number.isFinite(sum) &&
    sum >= 0 &&
    (sum === 0 || (queued && count > 0)) &&
    Array.isArray(boundaries) &&
    Array.isArray(counts) &&
    counts.length === boundaries.length + 1 &&
    boundaries.every(
      (edge, i) => Number.isFinite(edge) && (i === 0 || edge > (boundaries[i - 1] ?? Infinity)),
    ) &&
    counts.every((n) => Number.isSafeInteger(n) && n >= 0) &&
    counts.reduce((a, b) => a + b, 0) === count
  );
}

/** Decode before the isolation reader stringifies attributes or substitutes a missing sum. */
export function decodeModelPool(input: PoolReaderInput, plugin: string): MetricPoint[] {
  const points: MetricPoint[] = [];
  let reason: ReaderError | undefined = input.errors.length ? "collection_error" : undefined;
  const seen = new Set<boolean>();
  for (const scope of input.scopeMetrics) {
    for (const metric of scope.metrics) {
      if (metric.descriptor.name !== poolName) continue;
      if (metric.dataPointType !== DataPointType.HISTOGRAM && !metric.dataPoints.length)
        reason ??= "wrong_type";
      for (const point of metric.dataPoints) {
        const { plugin: owner, queued } = point.attributes;
        if (typeof owner !== "string" || !owner) {
          reason ??= "missing_plugin";
          continue;
        }
        if (owner !== plugin) continue;
        if (metric.dataPointType !== DataPointType.HISTOGRAM) {
          reason ??= "wrong_type";
          continue;
        }
        if (typeof queued !== "boolean") {
          reason ??= "invalid_label";
          continue;
        }
        if (seen.has(queued)) {
          reason ??= "duplicate_series";
          continue;
        }
        seen.add(queued);
        const raw = point.value as {
          count: number;
          sum?: number;
          buckets?: Pick<HistogramValue, "boundaries" | "counts">;
        } | null;
        if (!raw?.buckets || raw.sum === undefined) {
          reason ??= "invalid_histogram";
          continue;
        }
        const value = {
          count: raw.count,
          sum: raw.sum,
          boundaries: raw.buckets.boundaries,
          counts: raw.buckets.counts,
        };
        if (!validPoolHistogram(value, queued)) {
          reason ??= "invalid_histogram";
          continue;
        }
        points.push({ name: poolName, attributes: { plugin, queued: String(queued) }, value });
      }
    }
  }
  points.push({ name: poolStatus, value: reason ? 0 : 1, attributes: { reason: reason ?? "ok" } });
  return points;
}

export interface PoolCut {
  points: readonly MetricPoint[];
  elapsedMs: number;
}
type CutName = "A" | "B" | "C";
type PoolIssue = {
  cut: CutName;
  replica: number | null;
  reason:
    | ReaderError
    | "unexpected_worker"
    | "invalid_workers"
    | "missing_worker"
    | "invalid_cap"
    | "invalid_status"
    | "cap_changed"
    | "edges_changed"
    | "disappeared"
    | "reset"
    | "wait_without_start"
    | "missing_coverage";
};
interface PoolWindow {
  status: "complete" | "incomplete";
  reasons: PoolIssue[];
  starts: number | null;
  queuedStarts: number | null;
  queuedSeconds: number | null;
  queuedShare: number | null;
  queuedMeanMs: number | null;
  overallMeanMs: number | null;
}
export interface ModelPoolArm {
  expected: readonly number[];
  cuts: {
    cut: CutName;
    elapsedMs: number;
    replicas: { replica: number; cap: number | null; valid: boolean }[];
  }[];
  steady: PoolWindow;
  burst: PoolWindow;
}

function poolSnapshot(input: PoolCut, cut: CutName, expected: readonly number[]) {
  const issues: PoolIssue[] = [];
  const workers = new Map(expected.map((replica) => [String(replica), [] as MetricPoint[]]));
  if (
    !expected.length ||
    workers.size !== expected.length ||
    expected.some((n) => !Number.isSafeInteger(n) || n < 0)
  )
    issues.push({ reason: "invalid_workers", cut, replica: null });
  for (const p of input.points) {
    if (p.name !== poolName && p.name !== poolCap && p.name !== poolStatus) continue;
    const tag = p.attributes["harness.replica"];
    const worker = tag === undefined ? undefined : workers.get(tag);
    if (worker) worker.push(p);
    else
      issues.push({
        reason: "unexpected_worker",
        cut,
        replica: tag && Number.isSafeInteger(Number(tag)) ? Number(tag) : null,
      });
  }
  const series = new Map<number, Map<string, HistogramValue>>();
  const replicas = expected.map((replica) => {
    const points = workers.get(String(replica)) ?? [];
    const fail = (reason: PoolIssue["reason"]) => issues.push({ reason, cut, replica });
    const caps = points.filter((p) => p.name === poolCap);
    const value = caps.length === 1 ? caps[0]?.value : null;
    const cap =
      typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
    const statuses = points.filter((p) => p.name === poolStatus);
    const status = statuses.length === 1 ? statuses[0] : undefined;
    const valid = status?.value === 1;
    const labels = new Map<string, HistogramValue>();
    series.set(replica, labels);
    if (!points.length) fail("missing_worker");
    else {
      if (cap === null) fail("invalid_cap");
      if (!valid)
        fail(
          readerErrors.find((reason) => reason === status?.attributes.reason) ?? "invalid_status",
        );
      for (const p of points) {
        if (p.name !== poolName) continue;
        const label = p.attributes.queued;
        if (label !== "true" && label !== "false") fail("invalid_label");
        else if (labels.has(label)) fail("duplicate_series");
        else if (typeof p.value === "number" || !validPoolHistogram(p.value, label === "true"))
          fail("invalid_histogram");
        else labels.set(label, p.value);
      }
    }
    return { replica, cap, valid };
  });
  return { record: { cut, elapsedMs: input.elapsedMs, replicas }, issues, series };
}
type PoolSnapshot = ReturnType<typeof poolSnapshot>;

export function modelPoolDelta(before: HistogramValue | undefined, after: HistogramValue) {
  return before ? minusHistogram(after, before) : after;
}

function poolInterval(before: PoolSnapshot, after: PoolSnapshot) {
  const deltas: { queued: boolean; value: HistogramValue }[] = [];
  const coverage: PoolIssue[] = [];
  const cut = after.record.cut;
  for (const [replica, labels] of after.series) {
    const baseline = before.series.get(replica) ?? new Map<string, HistogramValue>();
    if (!labels.size && !baseline.size) coverage.push({ cut, replica, reason: "missing_coverage" });
    for (const label of ["false", "true"]) {
      const prev = baseline.get(label);
      const next = labels.get(label);
      if (!next) {
        if (prev) after.issues.push({ cut, replica, reason: "disappeared" });
        continue;
      }
      const value = modelPoolDelta(prev, next);
      if (value.count < 0 || value.sum < 0 || value.counts.some((n) => n < 0))
        after.issues.push({ cut, replica, reason: "reset" });
      else if (value.count === 0 && value.sum !== 0)
        after.issues.push({ cut, replica, reason: "wait_without_start" });
      deltas.push({ queued: label === "true", value });
    }
  }
  return { deltas, coverage };
}

function poolWindow(interval: ReturnType<typeof poolInterval>, issues: PoolIssue[]): PoolWindow {
  const reasons = [...issues, ...interval.coverage];
  if (reasons.length)
    return {
      status: "incomplete",
      reasons,
      starts: null,
      queuedStarts: null,
      queuedSeconds: null,
      queuedShare: null,
      queuedMeanMs: null,
      overallMeanMs: null,
    };
  let starts = 0,
    queuedStarts = 0,
    queuedSeconds = 0;
  for (const { queued, value } of interval.deltas) {
    starts += value.count;
    if (queued) {
      queuedStarts += value.count;
      queuedSeconds += value.sum;
    }
  }
  return {
    status: "complete",
    reasons,
    starts,
    queuedStarts,
    queuedSeconds,
    queuedShare: starts ? queuedStarts / starts : null,
    queuedMeanMs: queuedStarts ? (1000 * queuedSeconds) / queuedStarts : null,
    overallMeanMs: starts ? (1000 * queuedSeconds) / starts : null,
  };
}

/** Index continuity is assumed. A restart whose counters caught up between reads is invisible. */
export function reduceModelPool(
  expected: readonly number[],
  cuts: readonly [PoolCut, PoolCut, PoolCut],
): ModelPoolArm {
  const a = poolSnapshot(cuts[0], "A", expected);
  const b = poolSnapshot(cuts[1], "B", expected);
  const c = poolSnapshot(cuts[2], "C", expected);
  const snapshots = [a, b, c];
  const caps = new Map<number, number>();
  const continuity: PoolIssue[] = [];
  let edges: number[] | undefined;
  for (const snapshot of snapshots) {
    const { cut, replicas } = snapshot.record;
    for (const { replica, cap } of replicas) {
      if (cap !== null) {
        if (caps.has(replica) && cap !== caps.get(replica))
          continuity.push({ cut, replica, reason: "cap_changed" });
        else caps.set(replica, cap);
      }
      for (const { boundaries } of snapshot.series.get(replica)?.values() ?? []) {
        edges ??= boundaries;
        if (edges.length !== boundaries.length || boundaries.some((x, i) => x !== edges?.[i]))
          snapshot.issues.push({ cut, replica, reason: "edges_changed" });
      }
    }
  }
  // A discontinuity into B invalidates B as a baseline. Lack of coverage in A–B alone does not.
  const steady = poolInterval(a, b);
  const burst = poolInterval(b, c);
  return {
    expected,
    cuts: snapshots.map((s) => s.record),
    steady: poolWindow(steady, [...continuity, ...a.issues, ...b.issues]),
    burst: poolWindow(burst, [...continuity, ...b.issues, ...c.issues]),
  };
}

type CallbackMethod = "net.fetch" | "net.read";
type CallbackIssue = {
  replica: number | null;
  cut: CutName;
  reason:
    | "invalid_worker"
    | "missing_worker"
    | "missing_key"
    | "invalid_counter"
    | "disappeared"
    | "reset"
    | "no_admissions";
};
type MethodCoverage = { status: "covered" | "inconclusive"; reasons: CallbackIssue[] };
type CallbackWindow = Record<CallbackMethod, MethodCoverage>;
export interface CallbackCoverage {
  steady: CallbackWindow;
  burst: CallbackWindow;
}

/** Check cumulative pressure keys before the positive-only report combines replicas. */
export function callbackCoverage(
  expected: readonly number[],
  cuts: readonly [PoolCut, PoolCut, PoolCut],
  plugin: string,
): CallbackCoverage {
  const workers = new Set(expected.map(String));
  function snapshot(input: PoolCut, cut: CutName) {
    const issues: CallbackIssue[] = [];
    const counters = new Map<string, Map<string, number>>();
    if (!workers.size || workers.size !== expected.length)
      issues.push({ replica: null, cut, reason: "invalid_worker" });
    for (const point of input.points) {
      const tag = point.attributes["harness.replica"];
      if (!tag || !workers.has(tag)) {
        issues.push({ replica: null, cut, reason: "invalid_worker" });
        continue;
      }
      const values = counters.get(tag) ?? new Map<string, number>();
      counters.set(tag, values);
      if (point.name !== "harness.callback_pressure") continue;
      const key = point.attributes.key;
      if (!key) {
        issues.push({ replica: Number(tag), cut, reason: "missing_key" });
        continue;
      }
      const value = point.value;
      values.set(
        key,
        !values.has(key) && typeof value === "number" && Number.isSafeInteger(value) && value >= 0
          ? value
          : NaN,
      );
    }
    for (const replica of expected)
      if (!counters.has(String(replica))) issues.push({ replica, cut, reason: "missing_worker" });
    return { counters, issues };
  }
  const a = snapshot(cuts[0], "A"),
    b = snapshot(cuts[1], "B"),
    c = snapshot(cuts[2], "C");
  function methodCoverage(method: CallbackMethod) {
    const steady = [...a.issues, ...b.issues],
      burst = [...b.issues, ...c.issues];
    for (const replica of expected) {
      for (const source of ["admitted", "hard_limit"]) {
        const key = [plugin, method, source].join("/");
        const value = (s: typeof a) => s.counters.get(String(replica))?.get(key);
        const first = value(a),
          middle = value(b),
          last = value(c);
        function check(
          before: number | undefined,
          after: number | undefined,
          cut: "B" | "C",
        ): CallbackIssue | undefined {
          if (Number.isNaN(before))
            return { replica, cut: cut === "B" ? "A" : "B", reason: "invalid_counter" };
          if (Number.isNaN(after)) return { replica, cut, reason: "invalid_counter" };
          if (before !== undefined && after === undefined)
            return { replica, cut, reason: "disappeared" };
          const delta = (after ?? 0) - (before ?? 0);
          if (delta < 0) return { replica, cut, reason: "reset" };
          if (source === "admitted" && delta === 0)
            return { replica, cut, reason: "no_admissions" };
        }
        const intoB = check(first, middle, "B");
        if (intoB) {
          steady.push(intoB);
          // A reset or disappearance at the shared baseline also compromises C minus B.
          if (intoB.reason === "reset" || intoB.reason === "disappeared") burst.push(intoB);
        }
        const intoC = check(middle, last, "C");
        if (intoC) burst.push(intoC);
      }
    }
    const result = (reasons: CallbackIssue[]): MethodCoverage => ({
      status: reasons.length ? "inconclusive" : "covered",
      reasons,
    });
    return { steady: result(steady), burst: result(burst) };
  }
  const fetch = methodCoverage("net.fetch"),
    read = methodCoverage("net.read");
  return {
    steady: { "net.fetch": fetch.steady, "net.read": read.steady },
    burst: { "net.fetch": fetch.burst, "net.read": read.burst },
  };
}
