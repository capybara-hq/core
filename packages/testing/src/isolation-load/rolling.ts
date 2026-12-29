import { setTimeout as delay } from "node:timers/promises";
import { summarize } from "./stats.js";

type Phase = "baseline" | "add-before-remove" | "install";
interface Serving {
  replica: number;
  version: string;
  ready: number;
  frozen: boolean;
}
interface Sample {
  id: string;
  offeredMs: number;
  sentMs: number;
  doneMs: number;
  group: Serving;
  outcome: "completed" | "draining" | "overloaded" | "failed";
  error?: string;
  reason?: string;
  limit?: string;
  admissionsMs?: number[];
  version?: string;
  pid?: number;
  launchedMs?: number;
}
interface Driver {
  rate: number;
  minimumMs: number;
  snapshot(): Serving[];
  starts(): number;
  launchedAt(pid: number): number | undefined;
  flushDispatches(): Promise<void>;
  dispatches(id: string): readonly number[];
  send(replica: number, id: string): Promise<{ id: string; version: string; pid: number }>;
  replace(): Promise<void>;
  targetVersion: string;
  upgrade(): Promise<void>;
}

/** Fixed-rate arrivals continue while a transition is running. Never retry, back off,
 * or wait for an earlier response to schedule the next request. */
export async function runRollingLoad(
  driver: Driver,
  clock: { now(): number; delay(ms: number): Promise<void> } = {
    now: () => performance.now(),
    delay,
  },
) {
  const { rate, minimumMs } = driver;
  if (
    !Number.isInteger(rate) ||
    rate < 1 ||
    rate > 1000 ||
    !Number.isFinite(minimumMs) ||
    minimumMs < 1000
  )
    throw new Error("Invalid rolling load schedule");
  const target = driver.snapshot().reduce((n, r) => n + r.ready, 0);
  if (!target) throw new Error("Rolling load requires warm serving lanes");
  const violations: string[] = [];
  const buildErrorSample = (
    err: unknown,
    id: string,
    group: Serving,
    offeredMs: number,
    sentMs: number,
    doneMs: number,
  ): Sample => {
    const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
    const outcome = code === "draining" || code === "overloaded" ? code : "failed";
    const sample: Sample = {
      id,
      group,
      offeredMs,
      sentMs,
      doneMs,
      outcome,
      error: String(err),
    };
    if (outcome === "overloaded" && err instanceof Error) {
      if ("reason" in err && typeof err.reason === "string") sample.reason = err.reason;
      if ("limit" in err && typeof err.limit === "string") sample.limit = err.limit;
    }
    return sample;
  };
  const summarizeAdmissions = (samples: Sample[], start: number) => {
    const first = new Set<string>();
    let coldFallbacks = 0;
    let missing = 0;
    let duplicates = 0;
    let coldFirstCalls = 0;
    for (const s of samples) {
      s.admissionsMs = driver.dispatches(s.id).map((t) => t - start);
      const count = s.admissionsMs.length;
      duplicates += Math.max(0, count - 1);
      if (count !== (s.outcome === "completed" ? 1 : 0)) missing++;
      const key = `${s.group.replica}/${s.group.version}`;
      if (s.group.ready === 0 || (s.launchedMs !== undefined && s.launchedMs > s.sentMs)) {
        coldFallbacks++;
        if (!first.has(key)) coldFirstCalls++;
      }
      first.add(key);
    }
    return { coldFallbacks, missing, duplicates, coldFirstCalls };
  };
  const phase = async (name: Phase, change?: () => Promise<void>) => {
    const samples: Sample[] = [];
    const capacity: { atMs: number; replicas: Serving[] }[] = [];
    const pending: Promise<void>[] = [];
    const starts = driver.starts();
    const start = clock.now();
    const now = () => clock.now() - start;
    const tick = 1000 / rate;
    let transitionEnd: number | undefined;
    let transition: Promise<void> | undefined;
    let failure: unknown;
    let scheduleShift = 0;
    const arrival = async (group: Serving, id: string, offeredMs: number) => {
      const sentMs = now();
      // Starting another kernel can block this same event loop. Keep the original
      // offers and measure their lag, but never flush overdue ticks as a burst.
      // Keep sub-tick timer jitter on the fixed schedule so it cannot accumulate.
      if (sentMs >= offeredMs + scheduleShift + tick) scheduleShift = sentMs - offeredMs;
      try {
        const response = await driver.send(group.replica, id);
        if (response.id !== id) throw new Error("Mismatched response id");
        const launched = driver.launchedAt(response.pid);
        if (
          launched === undefined ||
          (response.version !== group.version &&
            !(name === "install" && response.version === driver.targetVersion))
        )
          throw new Error("Unexpected child or revision");
        samples.push({
          launchedMs: launched - start,
          ...response,
          group,
          offeredMs,
          sentMs,
          doneMs: now(),
          outcome: "completed",
        });
      } catch (err) {
        samples.push(buildErrorSample(err, id, group, offeredMs, sentMs, now()));
      }
    };
    let offered = 0;
    const minimum = Math.ceil(minimumMs / tick);
    while (
      offered < minimum ||
      (change && (transitionEnd === undefined || offered * tick < transitionEnd + 500))
    ) {
      const due = offered * tick;
      const wait = due + scheduleShift - now();
      if (wait > 0) await clock.delay(wait);
      if (change && !transition && due >= 250) {
        transition = change()
          .catch((err: unknown) => {
            failure = err;
          })
          .finally(() => {
            transitionEnd = now();
          });
      }
      const replicas = driver.snapshot();
      capacity.push({ atMs: now(), replicas });
      const group = replicas[offered % replicas.length];
      if (!group) throw new Error("No serving replicas");
      const id = `load-${name}-${offered++}`;
      pending.push(arrival(group, id, due));
    }
    await transition;
    await Promise.all(pending);
    if (failure) throw failure;
    // Replies and admission observations travel over independent pipes. Drain
    // every sender, including late duplicates, before reading any counts.
    // The barrier runs after doneMs and stays outside the timed workload.
    await driver.flushDispatches();
    samples.sort((a, b) => a.offeredMs - b.offeredMs);
    const completed = samples.filter((s) => s.outcome === "completed");
    const elapsed = Math.max(offered * tick, ...samples.map((s) => s.doneMs));
    const intervals = Array.from({ length: Math.ceil(elapsed / 1000) }, () => 0);
    const finishes = completed.map((s) => s.doneMs).sort((a, b) => a - b);
    let gap = 0,
      previous = 0;
    for (const end of finishes) {
      gap = Math.max(gap, end - previous);
      previous = end;
      const i = Math.floor(end / 1000);
      intervals[i] = (intervals[i] ?? 0) + 1;
    }
    const { coldFallbacks, missing, duplicates, coldFirstCalls } = summarizeAdmissions(
      samples,
      start,
    );
    const admissions = samples.flatMap((s) => s.admissionsMs ?? []).sort((a, b) => a - b);
    let last = 0,
      maxAdmissionGapMs = 0;
    for (const t of [...admissions, elapsed]) {
      maxAdmissionGapMs = Math.max(maxAdmissionGapMs, t - last);
      last = t;
    }
    const minReady = Math.min(
      ...capacity.map((c) => c.replicas.reduce((sum, r) => sum + r.ready, 0)),
    );
    const overloaded = samples.filter((s) => s.outcome === "overloaded").length;
    const cancellations = samples.filter((s) => s.outcome === "draining").length;
    const frozen = samples.filter((s) => s.group.frozen);
    const frozenCompleted = frozen.filter(
      (s) => s.outcome === "completed" && s.version === driver.targetVersion,
    ).length;
    const failed = samples.filter((s) => s.outcome === "failed").length;

    if (
      minReady < target ||
      coldFirstCalls ||
      coldFallbacks ||
      missing ||
      duplicates ||
      overloaded ||
      failed ||
      cancellations > 0 ||
      frozenCompleted !== frozen.length ||
      !completed.length ||
      samples.length !== offered
    )
      violations.push(name);
    return {
      name,
      offered,
      completed: completed.length,
      elapsedMs: elapsed,
      transitionEndMs: transitionEnd,
      completedPerSecond: (1000 * completed.length) / elapsed,
      completedBySecond: intervals,
      offeredP95Ms: summarize(completed.map((s) => s.doneMs - s.offeredMs)).p95,
      p95Ms: summarize(completed.map((s) => s.doneMs - s.sentMs)).p95,
      scheduleLagP95Ms: summarize(samples.map((s) => s.sentMs - s.offeredMs)).p95,
      maxAdmissionGapMs,
      maxCompletionGapMs: Math.max(gap, elapsed - previous),
      minReady,
      frozenOffers: frozen.length,
      frozenCompleted,
      laneStarts: driver.starts() - starts,
      coldFirstCalls,
      coldFallbacks,
      overloaded,
      cancellations,
      failed,
      missing,
      duplicates,
      samples,
      capacity,
    };
  };
  const base = await phase("baseline");
  const phases = [
    base,
    await phase("add-before-remove", driver.replace),
    await phase("install", driver.upgrade),
  ];
  return {
    rate,
    minimumMs,
    target,
    violations,
    phases: phases.map((p) => ({
      ...p,
      throughputRatio: base.completedPerSecond
        ? p.completedPerSecond / base.completedPerSecond
        : null,
      p95Ratio: base.p95Ms && p.p95Ms !== null ? p.p95Ms / base.p95Ms : null,
    })),
  };
}
