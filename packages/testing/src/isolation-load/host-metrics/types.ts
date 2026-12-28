import { round } from "../stats.js";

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

/** Percentiles estimated from bucket counts: the upper bound of the bucket holding the rank. */
export interface BucketSummary {
  count: number;
  /** Milliseconds. */
  mean: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export function matches(
  point: MetricPoint,
  name: string,
  match: Record<string, string> = {},
): boolean {
  return (
    point.name === name &&
    Object.entries(match).every(
      ([key, value]) => Object.hasOwn(point.attributes, key) && point.attributes[key] === value,
    )
  );
}

export function sumOf(points: MetricPoint[], name: string, match?: Record<string, string>): number {
  let total = 0;
  for (const point of points) {
    if (matches(point, name, match) && typeof point.value === "number") total += point.value;
  }
  return total;
}

export function groupSum(points: MetricPoint[], name: string, by: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const point of points) {
    if (!matches(point, name) || typeof point.value !== "number") continue;
    const key = Object.hasOwn(point.attributes, by)
      ? (point.attributes[by] ?? "unknown")
      : "unknown";
    out.set(key, (out.get(key) ?? 0) + point.value);
  }
  return out;
}

/** The merged histogram over matching points (same boundaries by construction). */
export function histogram(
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

export function minusHistogram(after: HistogramValue, before: HistogramValue): HistogramValue {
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
