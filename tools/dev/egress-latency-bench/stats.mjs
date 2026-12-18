// Pure summaries for the egress latency comparison (no I/O).

/** The q-quantile (0..1) of numbers, nearest rank; NaN for none. */
export function quantile(values, q) {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[rank];
}

/**
 * One paired block: the reference arm (A, global fetch) and the candidate (B, the kernel pool)
 * ran the same workload back to back in fresh processes.
 * `a` and `b`: { rps, cpuUs (client CPU per request), latenciesUs (end to end per stream) }.
 */
export function pairBlock(a, b) {
  const p50a = quantile(a.latenciesUs, 0.5);
  const p50b = quantile(b.latenciesUs, 0.5);
  return {
    loss: 1 - b.rps / a.rps,
    cpuA: a.cpuUs,
    cpuB: b.cpuUs,
    cpuAddedUs: b.cpuUs - a.cpuUs,
    p50AddedUs: p50b - p50a,
    p95AddedUs: quantile(b.latenciesUs, 0.95) - quantile(a.latenciesUs, 0.95),
    // the share of a stream's end-to-end time the candidate path adds
    streamShare: (p50b - p50a) / p50a,
  };
}

/** The median and range of each field over paired blocks. */
export function summarize(blocks) {
  const fields = Object.keys(blocks[0] ?? {});
  return Object.fromEntries(
    fields.map((field) => {
      const values = blocks.map((block) => block[field]);
      return [
        field,
        { median: quantile(values, 0.5), min: Math.min(...values), max: Math.max(...values) },
      ];
    }),
  );
}
