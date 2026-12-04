import type { ArmKind } from "./arm.js";
import type { DriverResult, Sample } from "./driver.js";
import type { Workload } from "./infra.js";
import type { OfferedLoad } from "./load-model.js";
import type { Launch, MonitorResult } from "./monitor.js";
import type { Budgets } from "./profile.js";
import type { RevocationResult } from "./revocation.js";
import { type Added, added, round, type Summary, summarize } from "./stats.js";

export const WORKLOAD_NAMES: readonly Workload[] = ["model", "channel", "connector"];

/**
 * Today's isolated host limits, the baseline this profile measures (isolation capacity spec
 * "Problem", `packages/kernel/src/extensions/isolated/lanes.ts`, `postgres-gate.ts`,
 * `authorization.ts`). The saturation estimate below uses the lane key and per-lane call limit.
 */
export const BASELINE_LIMITS = {
  servingLanesPerExtensionPerReplica: 4,
  laneKey: "one lane per (role, mode, org)",
  callsPerLane: 8,
  callsPerExtensionPerReplica: 32,
  waitersPerExtension: 32,
  waitersPerLaneKey: 4,
  admissionWaitMs: 15_000,
  laneFramesPerSecond: 102,
  postgresSessionsPerOrgLane: 2,
  grantTtlMs: 60_000,
} as const;

export type BudgetStatus = "PASS" | "MISS" | "SKIPPED";

export interface BudgetResult {
  id: string;
  label: string;
  /** The budget as written in the spec, e.g. "<= 5 ms". */
  target: string;
  value: number | null;
  unit: "ms" | "ratio" | "count";
  status: BudgetStatus;
  note?: string;
}

export interface WorkloadReport {
  /** Latency of successful warm member calls. */
  warm: Summary;
  /** Latency of successful cold-grant probes (connector only). */
  cold: Summary;
  /** Issue to handler start of successful warm calls: the queue time seen from outside. */
  dispatch: Summary;
  calls: number;
  failures: number;
}

export interface SaturationReport {
  /** Serving lanes for this key: today one per (role, mode, org) per replica. */
  lanes: number;
  peakInFlight: number;
  meanInFlight: number;
  /** In-flight over lanes x calls per lane, capped at 1. */
  peakUtilization: number;
  meanUtilization: number;
  /** In-flight beyond lanes x calls per lane: admissions waiting. */
  peakWaiters: number;
}

export interface ArmReport {
  kind: ArmKind;
  replicas: number;
  window: { start: string; end: string };
  samples: { total: number; ok: number; failed: number; cold: number; fenced: number };
  workloads: Record<Workload, WorkloadReport>;
  rejections: {
    total: number;
    byReason: Record<string, number>;
    byWorkload: Record<string, number>;
  };
  model: { firstDelta: Summary; deltasPerSecond: Summary };
  heavy: { calls: number; failures: number; latency: Summary };
  /** Other members' warm connector p95 without and with the heavy principals running. */
  fairness: { withoutHeavyP95: number | null; withHeavyP95: number | null; rise: number | null };
  saturation: Record<string, SaturationReport>;
  coldWait: { calls: number; total: number; ratio: number | null };
  laneStarts: Summary;
  resources: Omit<MonitorResult, "inFlight" | "launches">;
}

/** Isolated minus in-process, percentile by percentile. */
export interface Overhead {
  warm: Added;
  cold: Added;
  queue: Added;
  byWorkload: Record<Workload, { warm: Added; dispatch: Added }>;
  modelFirstDelta: Added;
  modelThroughputLoss: number | null;
}

export interface IsolationLoadReport {
  harness: "isolation-load";
  version: 1;
  profile: string;
  status: "completed" | "skipped";
  skipReason?: string;
  startedAt: string;
  finishedAt: string;
  host: { platform: string; arch: string; node: string; cpus: number; memoryBytes: number };
  isolation: { available: boolean; reason?: string; image?: string };
  load?: {
    org: string;
    members: number;
    heavyPrincipals: number;
    replicas: number;
    durationMs: number;
    warmupMs: number;
    offered: OfferedLoad & { heavyConcurrency: number };
    model: { tokensPerSecond: number; streamLength: number };
    cold: { bursts: number; burstSize: number };
    seed: number;
  };
  baseline: typeof BASELINE_LIMITS;
  arms: Partial<Record<ArmKind, ArmReport>>;
  overhead?: Overhead;
  revocation: RevocationResult;
  budgets: BudgetResult[];
  notes: string[];
}

const steady = (sample: Sample) => sample.phase !== "warmup";

function latencies(samples: Sample[], pick: (sample: Sample) => number | undefined): number[] {
  return samples.map(pick).filter((value): value is number => value !== undefined);
}

function saturation(series: number[]): SaturationReport {
  const lanes = 1;
  const capacity = lanes * BASELINE_LIMITS.callsPerLane;
  const peak = series.reduce((max, value) => Math.max(max, value), 0);
  const mean = series.length === 0 ? 0 : series.reduce((a, b) => a + b, 0) / series.length;
  return {
    lanes,
    peakInFlight: peak,
    meanInFlight: round(mean) ?? 0,
    peakUtilization: round(Math.min(1, peak / capacity)) ?? 0,
    meanUtilization:
      round(
        series.length === 0
          ? 0
          : series.reduce((sum, value) => sum + Math.min(1, value / capacity), 0) / series.length,
      ) ?? 0,
    peakWaiters: Math.max(0, peak - capacity),
  };
}

/** A call waited on a lane start when a sandbox launch began before its handler started. */
function waitedOnLaunch(sample: Sample, launches: Launch[]): boolean {
  const until = sample.issuedAt + (sample.dispatchMs ?? sample.latencyMs);
  return launches.some(
    (launch) => launch.startedAt >= sample.issuedAt && launch.startedAt <= until,
  );
}

export function armReport(
  kind: ArmKind,
  replicas: number,
  driven: DriverResult,
  samples: Sample[],
  monitor: MonitorResult,
): ArmReport {
  const measured = samples.filter(steady);
  const members = measured.filter((s) => s.principal === "member");
  const workloads = {} as Record<Workload, WorkloadReport>;
  for (const workload of WORKLOAD_NAMES) {
    const own = members.filter((s) => s.workload === workload);
    const warm = own.filter((s) => s.kind === "warm" && s.ok);
    workloads[workload] = {
      warm: summarize(latencies(warm, (s) => s.latencyMs)),
      cold: summarize(
        latencies(
          own.filter((s) => s.kind === "cold" && s.ok),
          (s) => s.latencyMs,
        ),
      ),
      dispatch: summarize(latencies(warm, (s) => s.dispatchMs)),
      calls: own.length,
      failures: own.filter((s) => !s.ok).length,
    };
  }
  const failed = measured.filter((s) => !s.ok);
  const byReason: Record<string, number> = {};
  const byWorkload: Record<string, number> = {};
  for (const sample of failed) {
    const reason = sample.reason ?? "error";
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    byWorkload[sample.workload] = (byWorkload[sample.workload] ?? 0) + 1;
  }
  const streams = members.filter((s) => s.workload === "model" && s.kind === "warm" && s.ok);
  const heavy = measured.filter((s) => s.principal === "heavy");
  const others = (phase: Sample["phase"]) =>
    summarize(
      latencies(
        members.filter(
          (s) => s.workload === "connector" && s.kind === "warm" && s.ok && s.phase === phase,
        ),
        (s) => s.latencyMs,
      ),
    ).p95;
  const withoutHeavyP95 = others("steady-a");
  const withHeavyP95 = others("steady-b");
  const saturationByKey: Record<string, SaturationReport> = {};
  for (const [key, series] of Object.entries(monitor.inFlight)) {
    saturationByKey[key] = saturation(series);
  }
  const inWindow = monitor.launches.filter(
    (launch) => launch.startedAt >= driven.window.start && launch.startedAt <= driven.window.end,
  );
  const coldWaits = measured.filter((s) => waitedOnLaunch(s, inWindow)).length;
  const { inFlight: _inFlight, launches, ...resources } = monitor;
  return {
    kind,
    replicas,
    window: {
      start: new Date(driven.window.start).toISOString(),
      end: new Date(driven.window.end).toISOString(),
    },
    samples: {
      total: measured.length,
      ok: measured.filter((s) => s.ok).length,
      failed: failed.length,
      cold: measured.filter((s) => s.kind === "cold").length,
      fenced: measured.filter((s) => s.kind === "fenced").length,
    },
    workloads,
    rejections: { total: failed.length, byReason, byWorkload },
    model: {
      firstDelta: summarize(latencies(streams, (s) => s.firstDeltaMs)),
      deltasPerSecond: summarize(
        latencies(streams, (s) =>
          s.deltas === undefined ? undefined : s.deltas / (s.latencyMs / 1000),
        ),
      ),
    },
    heavy: {
      calls: heavy.length,
      failures: heavy.filter((s) => !s.ok).length,
      latency: summarize(
        latencies(
          heavy.filter((s) => s.ok),
          (s) => s.latencyMs,
        ),
      ),
    },
    fairness: {
      withoutHeavyP95,
      withHeavyP95,
      rise:
        withoutHeavyP95 === null || withHeavyP95 === null || withoutHeavyP95 === 0
          ? null
          : round(withHeavyP95 / withoutHeavyP95 - 1),
    },
    saturation: saturationByKey,
    coldWait: {
      calls: coldWaits,
      total: measured.length,
      ratio: measured.length === 0 ? null : round(coldWaits / measured.length),
    },
    laneStarts: summarize(launches.map((launch) => launch.endedAt - launch.startedAt)),
    resources,
  };
}

export function overheadOf(isolated: ArmReport, control: ArmReport): Overhead {
  const byWorkload = {} as Record<Workload, { warm: Added; dispatch: Added }>;
  for (const workload of WORKLOAD_NAMES) {
    byWorkload[workload] = {
      warm: added(isolated.workloads[workload].warm, control.workloads[workload].warm),
      dispatch: added(isolated.workloads[workload].dispatch, control.workloads[workload].dispatch),
    };
  }
  const isolatedRate = isolated.model.deltasPerSecond.mean;
  const controlRate = control.model.deltasPerSecond.mean;
  return {
    warm: added(isolated.workloads.connector.warm, control.workloads.connector.warm),
    cold: added(isolated.workloads.connector.cold, control.workloads.connector.cold),
    queue: added(isolated.workloads.connector.dispatch, control.workloads.connector.dispatch),
    byWorkload,
    modelFirstDelta: added(isolated.model.firstDelta, control.model.firstDelta),
    modelThroughputLoss:
      isolatedRate === null || controlRate === null || controlRate === 0
        ? null
        : round(1 - isolatedRate / controlRate),
  };
}

/** Compares the measured values with the D3 budgets. Misses are advisory; nothing here throws. */
export function evaluateBudgets(input: {
  budgets: Budgets;
  isolated?: ArmReport | undefined;
  overhead?: Overhead | undefined;
  revocation: RevocationResult;
  skipReason?: string | undefined;
}): BudgetResult[] {
  const { budgets, isolated, overhead } = input;
  const skipped = input.skipReason ?? "the isolated arm did not run";
  const atMost = (
    id: string,
    label: string,
    limit: number,
    unit: BudgetResult["unit"],
    value: number | null | undefined,
    note?: string,
  ): BudgetResult => {
    const target =
      unit === "ratio" ? `<= ${limit * 100}%` : `<= ${limit}${unit === "ms" ? " ms" : ""}`;
    if (!isolated || !overhead) {
      return { id, label, target, value: null, unit, status: "SKIPPED", note: skipped };
    }
    if (value === null || value === undefined) {
      return { id, label, target, value: null, unit, status: "MISS", note: note ?? "no data" };
    }
    return {
      id,
      label,
      target,
      value,
      unit,
      status: value <= limit ? "PASS" : "MISS",
      ...(note !== undefined && { note }),
    };
  };
  const warm = isolated?.workloads.connector.warm.count ?? 0;
  const cold = isolated?.workloads.connector.cold.count ?? 0;
  const few = (count: number) => (count < 20 ? `only ${count} samples` : undefined);
  const results: BudgetResult[] = [
    atMost(
      "warm-p95",
      "Added warm p95 (connector call, cached grant)",
      budgets.warmP95Ms,
      "ms",
      overhead?.warm.p95,
      few(warm),
    ),
    atMost("warm-p99", "Added warm p99", budgets.warmP99Ms, "ms", overhead?.warm.p99, few(warm)),
    atMost(
      "cold-p95",
      "Added cold-grant p95",
      budgets.coldP95Ms,
      "ms",
      overhead?.cold.p95,
      few(cold),
    ),
    atMost(
      "cold-p99",
      "Added cold-grant p99",
      budgets.coldP99Ms,
      "ms",
      overhead?.cold.p99,
      few(cold),
    ),
    atMost(
      "rejections",
      "Rejected isolated calls at target load",
      budgets.rejections,
      "count",
      isolated?.rejections.total,
      isolated && isolated.rejections.total > 0
        ? Object.entries(isolated.rejections.byReason)
            .map(([reason, count]) => `${reason}: ${count}`)
            .join(", ")
        : undefined,
    ),
    atMost(
      "heavy-principal",
      "Rise of other members' p95 while the heavy principal runs",
      budgets.heavyPrincipalP95Rise,
      "ratio",
      isolated?.fairness.rise,
    ),
  ];
  const revocation = input.revocation;
  const revocationTarget = `<= ${budgets.revocationMs} ms`;
  if (!isolated) {
    results.push({
      id: "revocation",
      label: "Revocation on the sibling replica",
      target: revocationTarget,
      value: null,
      unit: "ms",
      status: "SKIPPED",
      note: skipped,
    });
  } else if (revocation.status === "skipped") {
    results.push({
      id: "revocation",
      label: "Revocation on the sibling replica",
      target: revocationTarget,
      value: null,
      unit: "ms",
      status: "SKIPPED",
      note: revocation.reason,
    });
  } else {
    results.push(
      atMost(
        "revocation",
        "Revocation on the sibling replica",
        budgets.revocationMs,
        "ms",
        revocation.latencyMs === null ? null : round(revocation.latencyMs),
        revocation.latencyMs === null
          ? `no refusal within ${Math.round(revocation.waitedMs)} ms`
          : undefined,
      ),
    );
  }
  results.push(
    atMost(
      "cold-wait",
      "Calls that waited on a lane start",
      budgets.coldWaitRatio,
      "ratio",
      isolated?.coldWait.ratio,
      "upper bound: any launch during a call's dispatch counts",
    ),
    atMost(
      "lane-start-p95",
      "Lane start p95 (Engine create to start)",
      budgets.laneStartP95Ms,
      "ms",
      isolated?.laneStarts.p95,
      "lower bound: excludes staging, attach and initialize",
    ),
    atMost(
      "lane-start-p99",
      "Lane start p99 (Engine create to start)",
      budgets.laneStartP99Ms,
      "ms",
      isolated?.laneStarts.p99,
      "lower bound: excludes staging, attach and initialize",
    ),
    atMost(
      "model-first-delta",
      "Added model time to first delta p95",
      budgets.modelFirstDeltaP95Ms,
      "ms",
      overhead?.modelFirstDelta.p95,
    ),
    atMost(
      "model-throughput",
      "Model stream throughput loss",
      budgets.modelThroughputLoss,
      "ratio",
      overhead?.modelThroughputLoss,
    ),
  );
  return results;
}

/** Why the run produced no usable data, if it did not: the only case that fails the run. */
export function brokenReason(report: IsolationLoadReport): string | undefined {
  if (report.status === "skipped") return undefined;
  const control = report.arms.control;
  if (!control || control.samples.ok === 0) {
    return "the in-process control arm produced no successful calls";
  }
  const isolated = report.arms.isolated;
  if (report.isolation.available && (!isolated || isolated.samples.ok === 0)) {
    return `the isolated arm produced no successful calls${
      isolated
        ? ` (${Object.entries(isolated.rejections.byReason)
            .map(([r, n]) => `${r}: ${n}`)
            .join(", ")})`
        : ""
    }`;
  }
  return undefined;
}

const ms = (value: number | null | undefined) =>
  value === null || value === undefined ? "n/a" : `${value.toFixed(2)} ms`;
const ratio = (value: number | null | undefined) =>
  value === null || value === undefined ? "n/a" : `${(value * 100).toFixed(2)}%`;
const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(0)} MiB`;

function budgetValue(result: BudgetResult): string {
  if (result.value === null) return "n/a";
  if (result.unit === "ms") return ms(result.value);
  if (result.unit === "ratio") return ratio(result.value);
  return String(result.value);
}

/** The Markdown summary: the budget table first, then the measurements behind it. */
export function renderMarkdown(report: IsolationLoadReport): string {
  const lines: string[] = [];
  lines.push(`# Isolation load: \`${report.profile}\` profile`, "");
  if (report.status === "skipped") {
    lines.push(`**SKIPPED:** ${report.skipReason ?? "no reason given"}`, "");
    return lines.join("\n");
  }
  const load = report.load;
  lines.push(
    `- Host: ${report.host.platform}/${report.host.arch}, ${report.host.cpus} CPUs, ${mib(report.host.memoryBytes)}, Node ${report.host.node}`,
    `- Isolation: ${report.isolation.available ? `real supervisor, guard and per-lane PostgreSQL gate (image ${report.isolation.image})` : `not run (${report.isolation.reason})`}`,
  );
  if (load) {
    lines.push(
      `- Load: ${load.org}, ${load.members} members (Zipf) plus ${load.heavyPrincipals} heavy principal(s) x ${load.offered.heavyConcurrency}; ${load.replicas} replicas; ${load.durationMs / 1000} s steady per arm after ${load.warmupMs / 1000} s warm-up`,
      `- Offered: ${load.offered.modelStreams} concurrent model streams (${load.model.streamLength} deltas at ${load.model.tokensPerSecond}/s), ${load.offered.toolInvocationsPerSecond} connector calls/s, ${load.offered.inboundEventsPerSecond} inbound channel events/s; ${load.cold.bursts} cold-grant bursts of ${load.cold.burstSize}`,
    );
  }
  lines.push(
    "",
    "## Budgets (D3, advisory)",
    "",
    "| Budget | Target | Value | Result | Note |",
    "| --- | --- | ---: | --- | --- |",
  );
  for (const budget of report.budgets) {
    lines.push(
      `| ${budget.label} | ${budget.target} | ${budgetValue(budget)} | ${budget.status} | ${budget.note ?? ""} |`,
    );
  }
  const control = report.arms.control;
  const isolated = report.arms.isolated;
  lines.push("", "## Latency by workload", "");
  lines.push(
    "| Workload | Arm | Calls | Failed | Warm p50 | Warm p95 | Warm p99 | Queue p95 |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const workload of WORKLOAD_NAMES) {
    for (const arm of [control, isolated]) {
      if (!arm) continue;
      const w = arm.workloads[workload];
      lines.push(
        `| ${workload} | ${arm.kind} | ${w.calls} | ${w.failures} | ${ms(w.warm.p50)} | ${ms(w.warm.p95)} | ${ms(w.warm.p99)} | ${ms(w.dispatch.p95)} |`,
      );
    }
  }
  if (report.overhead) {
    const o = report.overhead;
    lines.push(
      "",
      "## Added overhead (isolated minus in-process)",
      "",
      "| Quantity | p50 | p95 | p99 |",
      "| --- | ---: | ---: | ---: |",
      `| Connector call, warm | ${ms(o.warm.p50)} | ${ms(o.warm.p95)} | ${ms(o.warm.p99)} |`,
      `| Connector call, cold grant | ${ms(o.cold.p50)} | ${ms(o.cold.p95)} | ${ms(o.cold.p99)} |`,
      `| Queue time (issue to handler start), connector | ${ms(o.queue.p50)} | ${ms(o.queue.p95)} | ${ms(o.queue.p99)} |`,
      `| Model stream, warm | ${ms(o.byWorkload.model.warm.p50)} | ${ms(o.byWorkload.model.warm.p95)} | ${ms(o.byWorkload.model.warm.p99)} |`,
      `| Model time to first delta | ${ms(o.modelFirstDelta.p50)} | ${ms(o.modelFirstDelta.p95)} | ${ms(o.modelFirstDelta.p99)} |`,
      `| Channel relay, warm | ${ms(o.byWorkload.channel.warm.p50)} | ${ms(o.byWorkload.channel.warm.p95)} | ${ms(o.byWorkload.channel.warm.p99)} |`,
      "",
      `Model stream throughput loss: ${ratio(o.modelThroughputLoss)}.`,
    );
  }
  if (isolated) {
    lines.push(
      "",
      "## Saturation (isolated arm)",
      "",
      "| Replica:workload | Lanes | Peak in flight | Mean in flight | Peak utilization | Mean utilization | Peak waiters |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const [key, s] of Object.entries(isolated.saturation).sort()) {
      lines.push(
        `| ${key} | ${s.lanes} | ${s.peakInFlight} | ${s.meanInFlight} | ${ratio(s.peakUtilization)} | ${ratio(s.meanUtilization)} | ${s.peakWaiters} |`,
      );
    }
    const reasons = Object.entries(isolated.rejections.byReason);
    lines.push(
      "",
      `Rejections: ${isolated.rejections.total}${reasons.length ? ` (${reasons.map(([r, n]) => `${r}: ${n}`).join(", ")})` : ""}. Cold-wait: ${isolated.coldWait.calls} of ${isolated.coldWait.total} calls. Lane starts: ${isolated.laneStarts.count}, p95 ${ms(isolated.laneStarts.p95)}.`,
      `Heavy principal: ${isolated.heavy.calls} calls, ${isolated.heavy.failures} failed; other members' connector p95 ${ms(isolated.fairness.withoutHeavyP95)} without, ${ms(isolated.fairness.withHeavyP95)} with it.`,
    );
  }
  lines.push(
    "",
    "## Resources",
    "",
    "| Arm | Kernel CPU (cores) | Kernel RSS peak | PG backends peak | Sandboxes peak | Sandbox memory peak | Sandbox CPU peak |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const arm of [control, isolated]) {
    if (!arm) continue;
    const r = arm.resources;
    lines.push(
      `| ${arm.kind} | ${r.kernel.cpuCores.toFixed(2)} | ${mib(r.kernel.rssPeakBytes)} | ${r.postgres.peakBackends} | ${r.sandboxes?.peakCount ?? "-"} | ${r.sandboxes ? mib(r.sandboxes.peakMemoryBytes) : "-"} | ${r.sandboxes ? r.sandboxes.peakCpuCores.toFixed(2) : "-"} |`,
    );
  }
  const revocation = report.revocation;
  lines.push(
    "",
    `Sibling-replica revocation: ${
      revocation.status === "skipped"
        ? `SKIPPED (${revocation.reason})`
        : `${
            revocation.latencyMs === null
              ? `no refusal within ${Math.round(revocation.waitedMs)} ms${revocation.reason ? ` (last error: ${revocation.reason})` : ""}`
              : `${ms(revocation.latencyMs)} (${revocation.reason ?? "refused"})`
          }, grant epoch ${revocation.epoch.before} -> ${revocation.epoch.after}`
    }.`,
  );
  if (report.notes.length > 0) {
    lines.push("", "## How this was measured", "");
    for (const note of report.notes) lines.push(`- ${note}`);
  }
  lines.push("");
  return lines.join("\n");
}
