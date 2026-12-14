/** Distribution summary of one measured quantity, in its own unit (milliseconds for latencies). */
export interface Summary {
  count: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  mean: number | null;
  max: number | null;
}

/** Nearest-rank percentile of an ascending array; null when it is empty. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null;
}

// These summaries feed budget and saturation decisions. Round only at the display boundary.
export function summarize(values: readonly number[]): Summary {
  const finite = values.filter((value) => Number.isFinite(value));
  const sorted = [...finite].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    mean: sorted.length === 0 ? null : total / sorted.length,
    max: sorted.at(-1) ?? null,
  };
}

/**
 * The added cost of one arm over another, percentile by percentile (the difference of the marginal
 * percentiles, as the isolation design's benchmark reports it). A side without data gives null.
 */
export interface Added {
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export function added(isolated: Summary, control: Summary): Added {
  const minus = (a: number | null, b: number | null) => (a === null || b === null ? null : a - b);
  return {
    p50: minus(isolated.p50, control.p50),
    p95: minus(isolated.p95, control.p95),
    p99: minus(isolated.p99, control.p99),
  };
}

/** Three decimals: microsecond resolution for millisecond values, stable in JSON. */
export function round(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1000) / 1000;
}
