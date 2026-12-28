import { DataPointType } from "@opentelemetry/sdk-metrics";
import { type HistogramValue, type MetricPoint, minusHistogram } from "./types.js";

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

function decodePoolPoint(
  point: { attributes: Record<string, unknown>; value: unknown },
  dataPointType: DataPointType,
  plugin: string,
  seen: Set<boolean>,
): { point?: MetricPoint; error?: ReaderError } {
  const { plugin: owner, queued } = point.attributes;
  if (typeof owner !== "string" || !owner) return { error: "missing_plugin" };
  if (owner !== plugin) return {};
  if (dataPointType !== DataPointType.HISTOGRAM) return { error: "wrong_type" };
  if (typeof queued !== "boolean") return { error: "invalid_label" };
  if (seen.has(queued)) return { error: "duplicate_series" };
  seen.add(queued);
  const raw = point.value as {
    count: number;
    sum?: number;
    buckets?: Pick<HistogramValue, "boundaries" | "counts">;
  } | null;
  if (!raw?.buckets || raw.sum === undefined) return { error: "invalid_histogram" };
  const value = {
    count: raw.count,
    sum: raw.sum,
    boundaries: raw.buckets.boundaries,
    counts: raw.buckets.counts,
  };
  if (!validPoolHistogram(value, queued)) return { error: "invalid_histogram" };
  return { point: { name: poolName, attributes: { plugin, queued: String(queued) }, value } };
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
        const decoded = decodePoolPoint(point, metric.dataPointType, plugin, seen);
        if (decoded.error) reason ??= decoded.error;
        if (decoded.point) points.push(decoded.point);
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
export type CutName = "A" | "B" | "C";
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

function evaluateReplicaSnapshot(
  replica: number,
  cut: CutName,
  points: readonly MetricPoint[],
  issues: PoolIssue[],
): {
  summary: { replica: number; cap: number | null; valid: boolean };
  labels: Map<string, HistogramValue>;
} {
  const fail = (reason: PoolIssue["reason"]) => issues.push({ reason, cut, replica });
  const caps = points.filter((p) => p.name === poolCap);
  const value = caps.length === 1 ? caps[0]?.value : null;
  const cap = typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
  const statuses = points.filter((p) => p.name === poolStatus);
  const status = statuses.length === 1 ? statuses[0] : undefined;
  const valid = status?.value === 1;
  const labels = new Map<string, HistogramValue>();
  if (!points.length) {
    fail("missing_worker");
    return { summary: { replica, cap, valid }, labels };
  }
  if (cap === null) fail("invalid_cap");
  if (!valid)
    fail(readerErrors.find((reason) => reason === status?.attributes.reason) ?? "invalid_status");
  for (const p of points) {
    if (p.name !== poolName) continue;
    const label = p.attributes.queued;
    if (label !== "true" && label !== "false") fail("invalid_label");
    else if (labels.has(label)) fail("duplicate_series");
    else if (typeof p.value === "number" || !validPoolHistogram(p.value, label === "true"))
      fail("invalid_histogram");
    else labels.set(label, p.value);
  }
  return { summary: { replica, cap, valid }, labels };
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
    const { summary, labels } = evaluateReplicaSnapshot(replica, cut, points, issues);
    series.set(replica, labels);
    return summary;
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
