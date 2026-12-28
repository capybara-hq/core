import { summarizeAdmission } from "../admission-diagnostics.js";
import type { ArmKind } from "../arm.js";
import { channelColdStarts, channelWindows, inChannelWindow } from "../channel-windows.js";
import type { DriverResult, Phase, Sample } from "../driver.js";
import { hostMetricsReport, principalDeferrals, type WindowBoundaries } from "../host-metrics.js";
import type { Workload } from "../infra.js";
import { summarizePreflight } from "../kernel-trace.js";
import { summarizeLaneCpu } from "../lane-cpu.js";
import { summarizeMemberStages } from "../member-stages.js";
import type { MonitorResult } from "../monitor.js";
import { checkPlacement, laneReadyTimes } from "../placement.js";
import { type Added, added, round, summarize } from "../stats.js";
import { modelBasis } from "./helpers.js";
import {
  type AdmissionStageCheck,
  type ArmReport,
  FAILURE_CLASSES_LIMIT,
  FAIRNESS_RISE_LIMIT,
  type FailureClass,
  type FairnessChecks,
  type FairnessComparison,
  type MemberRise,
  type ModelSummary,
  type Overhead,
  WORKLOAD_NAMES,
  type WorkloadReport,
} from "./types.js";

export function failureClasses(failed: Sample[], windowStart: number): FailureClass[] {
  const classes = new Map<string, FailureClass>();
  for (const sample of failed) {
    const reason = sample.reason ?? "error";
    const key = JSON.stringify([reason, sample.workload, sample.phase, sample.kind]);
    const at = Math.round(sample.issuedAt - windowStart);
    const known = classes.get(key);
    if (known) {
      known.count++;
      known.firstMs = Math.min(known.firstMs, at);
      known.lastMs = Math.max(known.lastMs, at);
    } else {
      const { workload, phase, kind } = sample;
      classes.set(key, { reason, workload, phase, kind, count: 1, firstMs: at, lastMs: at });
    }
  }
  return [...classes.values()]
    .sort((a, b) => b.count - a.count || a.firstMs - b.firstMs)
    .slice(0, FAILURE_CLASSES_LIMIT);
}

const steady = (sample: Sample) => sample.phase !== "warmup";

function latencies(samples: Sample[], pick: (sample: Sample) => number | undefined): number[] {
  return samples.map(pick).filter((value): value is number => value !== undefined);
}

function modelSummary(streams: Sample[]): ModelSummary {
  return {
    firstDelta: summarize(latencies(streams, (s) => s.firstDeltaMs)),
    deltasPerSecond: summarize(
      latencies(streams, (s) =>
        s.deltas === undefined ? undefined : s.deltas / (s.latencyMs / 1000),
      ),
    ),
  };
}

function modelWindows(
  streams: Sample[],
  members: Sample[],
  connectors: Sample[],
  heavyStartedAt: number,
  start: number,
) {
  // A stream issued before heavy traffic can finish under it. Keep it in the integrity
  // checks and the all-issued sensitivity calculation, outside the primary estimate.
  const before = (s: Sample) => s.phase === "steady-a" && s.endedAt <= heavyStartedAt;
  const issued = streams.filter((s) => s.phase === "steady-a");
  const complete = issued.filter(before);
  const crossing = issued.length - complete.length;
  // Put every crossing below or above the observed complete cohort. An unbounded rank
  // is reported as null. These are diagnostic extremes, independent of the actual values.
  const sorted = latencies(complete, (s) => s.firstDeltaMs).sort((a, b) => a - b);
  const index = Math.ceil(0.95 * issued.length) - 1;
  return {
    heavyStartedAt,
    issued: modelSummary(issued),
    crossing,
    fenced: members.filter(
      (s) => s.workload === "model" && s.phase === "steady-a" && s.kind === "fenced",
    ).length,
    p95Lower: sorted[index - crossing] ?? null,
    p95Upper: sorted[index] ?? null,
    preHeavy: modelSummary(complete),
    heavy: modelSummary(streams.filter((s) => s.phase === "steady-b")),
    warmupConnector: summarize(
      connectors
        .filter((s) => s.phase === "warmup" && !s.traced && s.endedAt <= start)
        .map((s) => s.latencyMs),
    ),
    preHeavyConnector: summarize(connectors.filter(before).map((s) => s.latencyMs)),
  };
}

function memberRise(members: Sample[]): MemberRise {
  const p95 = (phase: Sample["phase"]) =>
    summarize(members.filter((s) => s.phase === phase).map((s) => s.latencyMs)).p95;
  const withoutHeavyP95 = p95("steady-a");
  const withHeavyP95 = p95("steady-b");
  return {
    withoutHeavyP95,
    withHeavyP95,
    rise: withoutHeavyP95 && withHeavyP95 !== null ? withHeavyP95 / withoutHeavyP95 - 1 : null,
  };
}

function summarizeWorkloads(
  members: Sample[],
  plans: NonNullable<DriverResult["channelPlans"]>,
): Record<Workload, WorkloadReport> {
  const workloads = {} as Record<Workload, WorkloadReport>;
  for (const workload of WORKLOAD_NAMES) {
    const own = members.filter((s) => s.workload === workload);
    const warm = own.filter(
      (s) =>
        s.kind === "warm" &&
        s.ok &&
        (workload !== "channel" || plans.some((p) => inChannelWindow(s, p))),
    );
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
  return workloads;
}

function summarizeFairnessByReplica(
  replicas: number,
  warmConnectors: Sample[],
  heavy: Sample[],
): NonNullable<ArmReport["fairnessByReplica"]> {
  return Array.from({ length: replicas }, (_, replica) => {
    const calls = warmConnectors.filter((sample) => sample.replica === replica);
    const ipcP95 = (phase: Phase) =>
      summarize(
        latencies(
          calls.filter((sample) => sample.phase === phase),
          (sample) =>
            sample.driverRoundTripMs === undefined
              ? undefined
              : sample.driverRoundTripMs - sample.latencyMs,
        ),
      ).p95;
    return {
      replica,
      heavyCalls: heavy.filter((sample) => sample.replica === replica).length,
      ...memberRise(calls),
      ipcAndQueueP95Ms: {
        warmup: ipcP95("warmup"),
        "steady-a": ipcP95("steady-a"),
        "steady-b": ipcP95("steady-b"),
      },
    };
  });
}

export function armReport(
  kind: ArmKind,
  replicas: number,
  driven: DriverResult,
  samples: Sample[],
  monitor: MonitorResult,
  profile?: string,
  boundaries?: WindowBoundaries,
): ArmReport {
  const plans =
    driven.channelPlans?.filter(
      (p) => p.start >= driven.window.start && p.start < driven.window.end,
    ) ?? [];
  const windows = channelWindows(driven.samples, plans);
  const measured = samples.filter(steady);
  const members = measured.filter((s) => s.principal === "member");
  const workloads = summarizeWorkloads(members, plans);
  const deliveries = windows.reduce((sum, w) => sum + w.completed, 0);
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
  const warmConnectors = samples.filter(
    (s) => s.principal === "member" && s.workload === "connector" && s.kind === "warm" && s.ok,
  );
  const fairMembers = warmConnectors.filter(steady);
  const host =
    kind === "isolated" ? hostMetricsReport(monitor.host, driven.window, boundaries) : undefined;
  const deferrals =
    kind === "isolated" && driven.heavyStartedAt !== undefined
      ? principalDeferrals(
          monitor.host,
          { start: driven.heavyStartedAt, end: driven.window.end },
          "isolation-load-connector",
        )
      : null;
  const { host: _snapshots, laneCpu, diagnostics: _diagnostics, ...resources } = monitor;
  const lanes =
    laneCpu && driven.heavyStartedAt !== undefined
      ? summarizeLaneCpu(laneCpu, driven.window, driven.heavyStartedAt, laneReadyTimes(samples))
      : undefined;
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
    channelColdStarts: channelColdStarts(
      replicas,
      driven.samples,
      kind === "isolated" ? monitor.host : [],
      driven.channelProbes,
    ),
    channel: {
      windows,
      callbacks: deliveries,
      sends: deliveries,
      updates: windows.reduce((sum, w) => sum + w.updates, 0),
    },
    rejections: {
      total: failed.length,
      byReason,
      byWorkload,
      byClass: failureClasses(failed, driven.window.start),
    },
    model: modelSummary(streams),
    ...(profile === "ci" &&
      driven.heavyStartedAt !== undefined && {
        modelWindows: modelWindows(
          streams,
          members,
          warmConnectors,
          driven.heavyStartedAt,
          driven.window.start,
        ),
      }),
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
      ...memberRise(fairMembers),
      principalDeferrals: deferrals,
      ...(kind === "isolated" &&
        driven.heavyStartedAt !== undefined && {
          adaptiveDeferrals: principalDeferrals(
            monitor.host,
            { start: driven.heavyStartedAt, end: driven.window.end },
            "isolation-load-connector",
            "adaptive",
          ),
        }),
    },
    fairnessByReplica: summarizeFairnessByReplica(replicas, warmConnectors, heavy),
    ...(host && { host }),
    ...(driven.runnerCpu && { runnerCpu: driven.runnerCpu }),
    ...(kind === "isolated" && { admissionDiagnostics: summarizeAdmission(measured, driven) }),
    ...(lanes && { laneCpu: lanes }),
    ...(kind === "isolated" &&
      driven.heavyStartedAt !== undefined && { placement: checkPlacement(samples, lanes) }),
    memberStages: summarizeMemberStages(samples, replicas),
    ...(kind === "isolated" &&
      samples.some((sample) => sample.kernel) && { preflight: summarizePreflight(samples) }),
    resources,
  };
}

function throughputLoss(isolated: ModelSummary, control: ModelSummary) {
  const rate = isolated.deltasPerSecond.mean;
  const baseline = control.deltasPerSecond.mean;
  return rate === null || !baseline ? null : (baseline - rate) / baseline;
}

export function overheadOf(isolated: ArmReport, control: ArmReport): Overhead {
  const byWorkload = {} as Record<Workload, { warm: Added; dispatch: Added }>;
  for (const workload of WORKLOAD_NAMES) {
    byWorkload[workload] = {
      warm: added(isolated.workloads[workload].warm, control.workloads[workload].warm),
      dispatch: added(isolated.workloads[workload].dispatch, control.workloads[workload].dispatch),
    };
  }
  const candidate = isolated.modelWindows;
  const baseline = control.modelWindows;
  return {
    warm: added(isolated.workloads.connector.warm, control.workloads.connector.warm),
    cold: added(isolated.workloads.connector.cold, control.workloads.connector.cold),
    queue: added(isolated.workloads.connector.dispatch, control.workloads.connector.dispatch),
    byWorkload,
    modelFirstDelta: added(modelBasis(isolated).firstDelta, modelBasis(control).firstDelta),
    modelThroughputLoss: throughputLoss(modelBasis(isolated), modelBasis(control)),
    ...(candidate &&
      baseline && {
        sensitivity: {
          addedP95Ms: added(candidate.issued.firstDelta, baseline.issued.firstDelta).p95,
          throughputLoss: throughputLoss(candidate.issued, baseline.issued),
          upperP95Ms:
            candidate.p95Upper === null || baseline.p95Lower === null
              ? null
              : candidate.p95Upper - baseline.p95Lower,
        },
        heavyModel: {
          addedP95Ms: added(candidate.heavy.firstDelta, baseline.heavy.firstDelta).p95,
          throughputLoss: throughputLoss(candidate.heavy, baseline.heavy),
          saturated: (control.fairness.rise ?? 0) > FAIRNESS_RISE_LIMIT,
        },
      }),
  };
}

function checkAdmissionStage(
  baselineMs: number | null,
  heavyMs: number | null,
): AdmissionStageCheck {
  const limitMs = baselineMs === null ? null : Math.max(1, baselineMs * 0.2);
  const increaseMs = baselineMs === null || heavyMs === null ? null : round(heavyMs - baselineMs);
  return {
    baselineMs,
    heavyMs,
    increaseMs,
    limitMs,
    pass: increaseMs !== null && limitMs !== null && increaseMs <= limitMs,
  };
}

function compareFairness(
  isolatedRise: number | null | undefined,
  controlRise: number | null | undefined,
  limit: number,
): FairnessComparison {
  const saturated = controlRise != null && controlRise > FAIRNESS_RISE_LIMIT;
  const riseDifferencePercentagePoints =
    isolatedRise == null || controlRise == null ? null : round((isolatedRise - controlRise) * 100);
  const limitPercentagePoints = limit * 100;
  return {
    isolatedRise: isolatedRise ?? null,
    controlRise: controlRise ?? null,
    saturated,
    riseDifferencePercentagePoints,
    limitPercentagePoints,
    pass:
      riseDifferencePercentagePoints !== null &&
      riseDifferencePercentagePoints <= limitPercentagePoints,
  };
}

export function checkFairness(
  isolated: ArmReport,
  control: ArmReport,
  principalCap: number,
): FairnessChecks {
  const deferrals = isolated.fairness.principalDeferrals ?? null;
  const replicas = (isolated.admissionDiagnostics ?? []).map((sample) => ({
    replica: sample.replica,
    heavyMaxInFlight: sample.heavyPrincipalReserved,
    fairQueue: checkAdmissionStage(
      sample.memberBaseline.fairQueueMs.p95,
      sample.member.fairQueueMs.p95,
    ),
    reservationToSend: checkAdmissionStage(
      sample.memberBaseline.laneAdmissionMs.p95,
      sample.member.laneAdmissionMs.p95,
    ),
  }));
  const admissionPass =
    deferrals !== null &&
    deferrals > 0 &&
    replicas.length > 0 &&
    replicas.every(
      (r) => r.heavyMaxInFlight === principalCap && r.fairQueue.pass && r.reservationToSend.pass,
    );

  return {
    admission: { pass: admissionPass, deferrals, principalCap, replicas },
    comparison: compareFairness(isolated.fairness.rise, control.fairness.rise, FAIRNESS_RISE_LIMIT),
  };
}
