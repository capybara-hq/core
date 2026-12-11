import type { Sample } from "./driver.js";

/**
 * Record-only observations for 2.7a's tuning of 2.2g–2.2i (coordinator decision 2026-12-11): how
 * the saturation-adaptive cap held the heavy principal, measured from the call samples.
 */

export const OBSERVATION_WINDOW_MS = 250;

export interface HeavyInFlight {
  /** 250 ms windows of the heavy phase on the replica. */
  windows: number;
  /** Windows by the heavy principal's largest in-flight count (handler running) in them. */
  distribution: Record<number, number>;
  /** Share of windows whose largest count stayed below `baseCap`: the adaptive cap held. */
  cappedShare: number | null;
  /** Changes between capped and uncapped windows per minute (review L2: oscillation). */
  swingsPerMinute: number | null;
}

/**
 * The heavy principal's in-flight calls on `replica` during the heavy phase, per 250 ms window:
 * a call is in flight from its handler start (replica acceptance + dispatch) to the replica's
 * completion.
 */
export function heavyInFlight(
  samples: readonly Sample[],
  baseCap: number,
  replica = 0,
): HeavyInFlight {
  const calls = samples.flatMap((sample) =>
    sample.principal === "heavy" &&
    sample.phase === "steady-b" &&
    sample.ok &&
    sample.replica === replica &&
    sample.replicaAcceptedAt !== undefined &&
    sample.replicaCompletedAt !== undefined &&
    sample.dispatchMs !== undefined
      ? [[sample.replicaAcceptedAt + sample.dispatchMs, sample.replicaCompletedAt] as const]
      : [],
  );
  if (calls.length === 0) {
    return { windows: 0, distribution: {}, cappedShare: null, swingsPerMinute: null };
  }
  const start = Math.min(...calls.map(([begin]) => begin));
  const end = Math.max(...calls.map(([, finish]) => finish));
  const count = Math.max(1, Math.ceil((end - start) / OBSERVATION_WINDOW_MS));
  // Events in time order, ends before starts at the same instant.
  const events = calls
    .flatMap(([begin, finish]) => [
      [begin, 1],
      [finish, -1],
    ])
    .sort((a, b) => (a[0] as number) - (b[0] as number) || (a[1] as number) - (b[1] as number));
  const maxima = new Array<number>(count).fill(0);
  let current = 0;
  let window = 0;
  for (const [at, delta] of events as [number, number][]) {
    const index = Math.min(count - 1, Math.floor((at - start) / OBSERVATION_WINDOW_MS));
    // A window with no event keeps the count carried over from the one before it.
    while (window < index) {
      window++;
      maxima[window] = Math.max(maxima[window] ?? 0, current);
    }
    current += delta;
    maxima[index] = Math.max(maxima[index] ?? 0, current);
  }
  const distribution: Record<number, number> = {};
  for (const max of maxima) distribution[max] = (distribution[max] ?? 0) + 1;
  const capped = maxima.map((max) => max < baseCap);
  let swings = 0;
  for (let index = 1; index < capped.length; index++) {
    if (capped[index] !== capped[index - 1]) swings++;
  }
  const minutes = (count * OBSERVATION_WINDOW_MS) / 60_000;
  return {
    windows: count,
    distribution,
    cappedShare: capped.filter(Boolean).length / count,
    swingsPerMinute: minutes > 0 ? swings / minutes : null,
  };
}

/** Successful heavy calls in the heavy phase: the heavy principal's throughput. */
export function heavyCalls(samples: readonly Sample[]): number {
  return samples.filter((s) => s.principal === "heavy" && s.phase === "steady-b" && s.ok).length;
}

/** Brokered callbacks per traced isolated connector call, or null without the kernel trace. */
export function callbacksPerCall(samples: readonly Sample[]): number | null {
  const traced = samples.filter((s) => s.workload === "connector" && s.ok && s.kernel);
  if (traced.length === 0) return null;
  return traced.reduce((sum, s) => sum + (s.kernel?.callbacks ?? 0), 0) / traced.length;
}
