import { isDeepStrictEqual } from "node:util";
import { D3_BUDGETS as limits } from "../profile.js";
import { type BudgetResult, ISOLATED_CHANNEL_BACKLOG, ISOLATED_MODEL_FAILURE } from "../report.js";
import { COLD_P99_MIN_SAMPLES } from "../run.js";
import type { Measurement } from "../scale-worker.js";
import {
  type ArmKind,
  compareWindow,
  count,
  digest,
  kinds,
  metric,
  offers,
  type Phase,
  phases,
  requireEvidence,
  same,
  thresholds,
  type Window,
} from "./common.js";

function checkedWindow(w: Window, phase: Phase) {
  same(w.offered, offers[phase], "offer");
  requireEvidence(metric(w.durationMs) > 0, "duration");
  const workload = ({ calls, failures, warm }: Window["workloads"]["model"]) => {
    requireEvidence(count(failures) + count(warm) <= count(calls), "calls");
    return { calls, failures, warm };
  };
  const connector = { ...workload(w.workloads.connector), cold: count(w.workloads.connector.cold) };
  const model = workload(w.workloads.model);
  const channel = workload(w.workloads.channel);
  requireEvidence(
    connector.warm &&
      model.warm &&
      connector.cold + connector.warm + connector.failures <= connector.calls,
    "observations",
  );
  const { firstDelta, rateCount, meanRate } = w.model;
  requireEvidence(
    firstDelta === model.warm &&
      rateCount === model.warm &&
      meanRate !== null &&
      metric(meanRate) > 0,
    "model",
  );
  const { digest: hash, scheduled, issued, accepted, completed, eventual, failed } = w.channel;
  requireEvidence(
    digest(hash) &&
      scheduled === issued &&
      issued === channel.calls &&
      failed === channel.failures &&
      count(eventual) + failed === issued &&
      count(accepted) <= issued &&
      count(completed) > 0 &&
      completed <= accepted &&
      completed <= eventual &&
      channel.warm <= completed,
    "delivery",
  );
  return {
    offered: { ...offers[phase] },
    durationMs: w.durationMs,
    fenced: count(w.fenced),
    workloads: { connector, model, channel },
    model: { firstDelta, rateCount, meanRate },
    channel: { digest: hash, scheduled, issued, accepted, completed, eventual, failed },
  };
}

type CheckedWindow = ReturnType<typeof checkedWindow>;

function checkedArm(row: Measurement, kind: ArmKind) {
  const source = row.evidence?.[kind];
  requireEvidence(source, "arm");
  const windows = {
    steady: checkedWindow(source.steady, "steady"),
    burst: checkedWindow(source.burst, "burst"),
  };
  let total = 0,
    failed = 0,
    fenced = 0,
    successes = 0,
    possibleColdFailures = 0;
  for (const w of Object.values(windows)) {
    const { connector, model, channel } = w.workloads;
    const failures = connector.failures + model.failures + channel.failures;
    // Late channel successes may be fenced. Completed calls outside warm must be fenced.
    const fencedConnectors = connector.calls - connector.failures - connector.warm - connector.cold;
    const fencedModels = model.calls - model.failures - model.warm;
    const required = fencedConnectors + fencedModels + (w.channel.completed - channel.warm);
    const extra = w.fenced - required;
    requireEvidence(
      extra >= 0 && extra <= failures + w.channel.eventual - w.channel.completed,
      "fenced",
    );
    possibleColdFailures += Math.min(
      connector.failures,
      failures + w.channel.eventual - w.channel.completed - extra,
    );
    total += connector.calls + model.calls + channel.calls;
    failed += failures;
    fenced += w.fenced;
    successes += connector.cold;
  }
  const cold = count(row[kind].cold);
  requireEvidence(cold >= successes && cold <= successes + possibleColdFailures, "cold attempts");
  const samples = { total: count(total), failed, ok: total - failed, fenced, cold };
  same(row[kind], samples, "arm totals");
  return { windows, samples };
}

function isFloor(row: BudgetResult) {
  return (
    row.id === "cold-p99" &&
    row.value === null &&
    row.nullPolicy === "cold-sample-floor" &&
    row.status === "MISS"
  );
}

// A valid local floor survives unrelated arm, comparison and resource errors.
function verifiedFloor(row: Measurement, phase: Phase) {
  const cold = row.evidence?.isolated?.[phase]?.workloads?.connector?.cold;
  if (cold === undefined || !Number.isSafeInteger(cold) || cold < 0 || cold >= COLD_P99_MIN_SAMPLES)
    return false;
  const rows = row.windows?.[phase];
  if (!Array.isArray(rows)) return false;
  const matches = rows.filter((r) => r?.id === "cold-p99");
  const [budget] = matches;
  return (
    matches.length === 1 &&
    budget !== undefined &&
    isFloor(budget) &&
    budget.unit === "ms" &&
    budget.target === `<= ${limits.coldP99Ms} ms`
  );
}

function checkedBudgets(rows: BudgetResult[], control: Window, isolated: Window) {
  requireEvidence(Array.isArray(rows), "budgets");
  const applicable = rows.filter((b) => Object.hasOwn(thresholds, b.id));
  same(applicable.map((b) => b.id).sort(), Object.keys(thresholds).sort(), "coverage");
  for (const b of applicable) {
    requireEvidence(b.status === "PASS" || b.status === "MISS", "comparison");
    if (b.id === "cold-p99") {
      same(isFloor(b), isolated.workloads.connector.cold < COLD_P99_MIN_SAMPLES, "floor");
      if (isFloor(b)) continue;
    }
    if (b.value === null) {
      requireEvidence(
        b.id.startsWith("lane-start-") && b.status === "PASS" && b.nullPolicy === "no-lane-start",
        "null",
      );
    }
    if (b.id === "model-throughput") {
      const baseline = control.model.meanRate;
      requireEvidence(baseline && isolated.model.meanRate, "rates");
      same(b.value, (baseline - isolated.model.meanRate) / baseline, "throughput");
    }
  }
  compareWindow(applicable);
  return applicable.map(({ id, status, value, nullPolicy }) => ({
    id,
    status,
    value,
    ...(nullPolicy && { nullPolicy }),
  }));
}

function checkedResources(row: Measurement, slot: number) {
  const usage = (kind: ArmKind) => {
    const { kernel, processes } = row.usage[kind];
    return {
      kernel: {
        cpuCores: metric(kernel.cpuCores),
        rssPeakBytes: count(kernel.rssPeakBytes),
        rssMeanBytes: metric(kernel.rssMeanBytes),
      },
      processes: processes?.map(({ role, phases }) => {
        requireEvidence(["driver", "upstream", "heavy-upstream"].includes(role), "process");
        return {
          role,
          phases: phases.map(({ phase, cpuCores, rssPeakBytes }) => {
            requireEvidence(["warmup", "steady-a", "steady-b"].includes(phase), "phase");
            return { phase, cpuCores: metric(cpuCores), rssPeakBytes: count(rssPeakBytes) };
          }),
        };
      }),
    };
  };
  const service = ({ cpuNs, memoryBytes }: { cpuNs: number; memoryBytes: number }) => ({
    cpuNs: count(cpuNs),
    memoryBytes: count(memoryBytes),
  });
  const { unavailable, samples } = row.hostResources;
  requireEvidence(Array.isArray(samples) && samples.length >= 2, "resources");
  return {
    usage: { control: usage("control"), isolated: usage("isolated") },
    hostResources: {
      unavailable: count(unavailable),
      samples: samples.map((sample) => {
        const { elapsedMs, busyPercent, nonFreeBytes } = sample;
        requireEvidence(busyPercent === null || metric(busyPercent) <= 100, "cpu");
        const host = {
          elapsedMs: metric(elapsedMs),
          busyPercent,
          nonFreeBytes: count(nonFreeBytes),
        };
        if (slot !== 0) {
          requireEvidence(!("postgres" in sample || "valkey" in sample), "service host");
          return host;
        }
        requireEvidence("postgres" in sample && "valkey" in sample, "services");
        return { ...host, postgres: service(sample.postgres), valkey: service(sample.valkey) };
      }),
    },
  };
}

function checkWindowSamples(
  control: CheckedWindow,
  isolated: CheckedWindow,
  phase: Phase,
  invalid: string[],
  warnings: string[],
) {
  for (const kind of kinds) {
    const w = kind === "control" ? control : isolated;
    if (w.workloads.connector.cold === 0) invalid.push(`${kind} ${phase} missing cold samples`);
    if (w.workloads.connector.warm < 20) warnings.push(`${kind} ${phase} few warm samples`);
  }
}

function evaluateCapturedWindows(
  row: Measurement,
  controlWindows: Record<Phase, CheckedWindow>,
  isolatedWindows: Record<Phase, CheckedWindow>,
  buckets: { shortages: Phase[]; invalid: string[]; warnings: string[]; misses: string[] },
) {
  const windows: Partial<Record<Phase, ReturnType<typeof checkedBudgets>>> = {};
  for (const phase of phases) {
    const a = controlWindows[phase];
    const b = isolatedWindows[phase];
    if (a.channel.digest !== b.channel.digest || a.channel.scheduled !== b.channel.scheduled)
      buckets.invalid.push(`${phase} schedule`);
    checkWindowSamples(a, b, phase, buckets.invalid, buckets.warnings);
    try {
      const budgets = checkedBudgets(row.windows[phase], a, b);
      windows[phase] = budgets;
      for (const budget of budgets)
        if (budget.status === "MISS") buckets.misses.push(`${budget.id} (${phase})`);
    } catch {
      buckets.invalid.push(`${phase} comparison`);
      if (buckets.shortages.includes(phase)) buckets.misses.push(`cold-p99 (${phase})`);
    }
  }
  return windows;
}

function resolveOverload(
  isolatedWindows: Record<Phase, CheckedWindow>,
  firstMiss: string | undefined,
): string | undefined {
  const { steady, burst } = isolatedWindows;
  const modelFailures = steady.workloads.model.failures + burst.workloads.model.failures;
  const modelCalls = steady.workloads.model.calls + burst.workloads.model.calls;
  if (modelFailures) {
    return `overloaded: ${ISOLATED_MODEL_FAILURE} (${modelFailures} of ${modelCalls} steady calls failed)`;
  }
  const backlog = ["steady-a", "steady-b"].some(
    (phase) => firstMiss === `overloaded: ${ISOLATED_CHANNEL_BACKLOG} (${phase})`,
  );
  if (backlog) return firstMiss;
  const channelFailures = steady.channel.failed + burst.channel.failed;
  const channelCalls = steady.channel.issued + burst.channel.issued;
  if (channelFailures) {
    return `overloaded: the isolated arm failed ${channelFailures} of ${channelCalls} channel deliveries`;
  }
  return undefined;
}

function checkCapturedMisses(
  row: Measurement,
  controlSamples: { failed: number },
  isolatedSamples: { failed: number },
  isolatedWindows: Record<Phase, CheckedWindow>,
  misses: string[],
  invalid: string[],
) {
  requireEvidence(Array.isArray(row.misses), "misses");
  const overload = resolveOverload(isolatedWindows, row.misses[0]);
  const expected = overload ? [overload] : [...misses];
  if (overload) misses.push("overload");
  if (isolatedSamples.failed || controlSamples.failed) {
    expected.push("failed calls");
    misses.push("failed calls");
  }
  if (!isDeepStrictEqual(row.misses, expected)) invalid.push("stock misses");
}

export function capture(slot: number, row: Measurement, image: string) {
  const invalid: string[] = [],
    warnings: string[] = [],
    shortages: Phase[] = [],
    misses: string[] = [];
  const summary = { slot, invalid, warnings, shortages, misses };
  try {
    requireEvidence(
      row.members === 400 && row.image === image && row.evidence?.version === "scale400-v1",
      "measurement",
    );
    for (const phase of phases) {
      if (verifiedFloor(row, phase)) shortages.push(phase);
    }
    const arm = (kind: ArmKind) => {
      try {
        return checkedArm(row, kind);
      } catch {
        invalid.push(`${kind} arm`);
        return undefined;
      }
    };
    const control = arm("control"),
      isolated = arm("isolated");
    if (!control || !isolated) {
      misses.push(...shortages.map((phase) => `cold-p99 (${phase})`));
      return summary;
    }
    if (control.samples.failed) invalid.push("control failure");
    const windows = evaluateCapturedWindows(row, control.windows, isolated.windows, {
      shortages,
      invalid,
      warnings,
      misses,
    });
    checkCapturedMisses(row, control.samples, isolated.samples, isolated.windows, misses, invalid);
    return {
      ...summary,
      members: 400,
      windows,
      control: control.samples,
      isolated: isolated.samples,
      evidence: { version: "scale400-v1", control: control.windows, isolated: isolated.windows },
      ...checkedResources(row, slot),
    };
  } catch {
    invalid.push("invalid measurement");
    return summary;
  }
}

export type Scale400Row = ReturnType<typeof capture>;
