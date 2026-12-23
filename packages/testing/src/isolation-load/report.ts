import type { CapacityConfig, IsolatedCapacity } from "@capybara-hq/kernel";
import { summarizeAdmission } from "./admission-diagnostics.js";
import type { ArmKind } from "./arm.js";
import {
  channelColdStarts,
  channelWindows,
  inChannelWindow,
  renderChannelStart,
} from "./channel-windows.js";
import type { RunnerCpu } from "./cpu-diagnostics.js";
import type { DriverResult, HeavyRateStats, Phase, Sample } from "./driver.js";
import { type ExpectationReport, renderExpectations } from "./expectation-run.js";
import type { ServiceDescription } from "./host.js";
import {
  type BucketSummary,
  type CallbackCoverage,
  type HostMetricsReport,
  hostMetricsReport,
  type ModelPoolArm,
  principalDeferrals,
  type WindowBoundaries,
} from "./host-metrics.js";
import type { Workload } from "./infra.js";
import { renderPreflight, summarizePreflight } from "./kernel-trace.js";
import { summarizeLaneCpu } from "./lane-cpu.js";
import type { OfferedLoad } from "./load-model.js";
import { STAGE_LABELS, summarizeMemberStages } from "./member-stages.js";
import type { MonitorResult } from "./monitor.js";
import { checkPlacement, laneReadyTimes } from "./placement.js";
import type { ProcessReport } from "./process-metrics.js";
import type { Budgets } from "./profile.js";
import {
  renderResources,
  type summarizeResources,
  type summarizeServiceProbes,
} from "./resource-diagnostics.js";
import type { RevocationResult } from "./revocation.js";
import { type Added, added, round, type Summary, summarize } from "./stats.js";

export const WORKLOAD_NAMES: readonly Workload[] = ["model", "channel", "connector"];

/** The capacity the isolated arm ran with: the config given and the limits it resolved to. */
export interface CapacityReport {
  config: CapacityConfig;
  resolved: IsolatedCapacity;
}

export type BudgetStatus =
  | "PASS"
  | "MISS"
  | "SKIPPED"
  | "invalid: host/harness saturated"
  | "invalid: host saturated"
  | "invalid: lane stop over grace"
  | "invalid: boundary sensitive"
  | "invalid: lane start count mismatch";
const FAIRNESS_RISE_LIMIT = 0.2;
// Keep at least 50 observations in the slowest five percent per comparison arm.
const MIN_PRE_HEAVY = 1000;
const MAX_CROSSING_SHARE = 0.05;

export interface BudgetResult {
  id: string;
  label: string;
  /** The budget as written in the spec, e.g. "<= 5 ms". */
  target: string;
  value: number | null;
  unit: "ms" | "ratio" | "count";
  status: BudgetStatus;
  nullPolicy?:
    | "cold-sample-floor"
    | "warm-sample-floor"
    | "no-lane-start"
    /** A latency row judged against the hardware-derived expectation without data (a miss). */
    | "expectation-no-data";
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

interface MemberRise {
  withoutHeavyP95: number | null;
  withHeavyP95: number | null;
  rise: number | null;
}

interface ModelSummary {
  firstDelta: Summary;
  deltasPerSecond: Summary;
}

export interface FailureClass {
  reason: string;
  workload: Workload;
  phase: Sample["phase"];
  kind: Sample["kind"];
  count: number;
  firstMs: number;
  lastMs: number;
}
export const FAILURE_CLASSES_LIMIT = 20;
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

export interface ArmReport {
  kind: ArmKind;
  replicas: number;
  window: { start: string; end: string };
  samples: { total: number; ok: number; failed: number; cold: number; fenced: number };
  workloads: Record<Workload, WorkloadReport>;
  channelColdStarts: ReturnType<typeof channelColdStarts>;
  channel: {
    callbacks: number;
    sends: number;
    updates: number;
    windows: ReturnType<typeof channelWindows>;
  };
  /** Calls that failed as the harness saw them, by error code (`overloaded`, `refused`, ...). */
  rejections: {
    total: number;
    byReason: Record<string, number>;
    byWorkload: Record<string, number>;
    /**
     * Failed calls by class (error code, workload, phase, sample kind), most frequent first, with
     * the first and last issue time in ms after the arm's window start: whether they cluster in a
     * fence, a phase or the whole run. At most FAILURE_CLASSES_LIMIT classes.
     */
    byClass: FailureClass[];
  };
  /** Whole-run integrity counters, including calls that span the heavy boundary. */
  model: ModelSummary;
  modelWindows?: {
    heavyStartedAt: number;
    preHeavy: ModelSummary;
    issued: ModelSummary;
    crossing: number;
    fenced: number;
    p95Lower: number | null;
    p95Upper: number | null;
    heavy: ModelSummary;
    warmupConnector: Summary;
    preHeavyConnector: Summary;
  };
  heavy: { calls: number; failures: number; latency: Summary };
  /** Other members' warm connector p95 without and with the heavy principals running. */
  fairness: MemberRise & {
    principalDeferrals?: number | null;
    /** Of those, deferrals under the saturation-adaptive cap (plan 2.2i). */
    adaptiveDeferrals?: number | null;
  };
  fairnessByReplica?: (MemberRise & {
    replica: number;
    heavyCalls: number;
    ipcAndQueueP95Ms: Record<Phase, number | null>;
  })[];
  processes?: ProcessReport[];
  memberStages?: ReturnType<typeof summarizeMemberStages>;
  /** Connector preflight outcomes from the kernel trace (diagnostics, isolated arm). */
  preflight?: ReturnType<typeof summarizePreflight>;
  upstreamDropped?: number;
  /** The fixed-rate heavy stream of this arm (`--heavy-rate`), when one ran. */
  heavyRate?: HeavyRateStats;
  /**
   * The isolated host's own §7 metrics over the steady window (queue time, saturation, lane
   * starts, cold waits, rejections by reason); absent for the in-process arm.
   */
  host?: HostMetricsReport | undefined;
  resources: Omit<MonitorResult, "host" | "laneCpu" | "diagnostics">;
  resourceDiagnostics?: ReturnType<typeof summarizeResources>;
  serviceProbes?: ReturnType<typeof summarizeServiceProbes>;
  laneCpu?: ReturnType<typeof summarizeLaneCpu>;
  runnerCpu?: RunnerCpu;
  admissionDiagnostics?: ReturnType<typeof summarizeAdmission>;
  /** Plan task 2.2g's acceptance: member time inside its lane and the member lanes' pressure. */
  placement?: ReturnType<typeof checkPlacement>;
}

/** Isolated minus in-process, percentile by percentile. */
export interface Overhead {
  warm: Added;
  cold: Added;
  queue: Added;
  byWorkload: Record<Workload, { warm: Added; dispatch: Added }>;
  modelFirstDelta: Added;
  modelThroughputLoss: number | null;
  sensitivity?: {
    addedP95Ms: number | null;
    throughputLoss: number | null;
    upperP95Ms: number | null;
  };
  heavyModel?: { addedP95Ms: number | null; throughputLoss: number | null; saturated: boolean };
}

export interface IsolationLoadReport {
  harness: "isolation-load";
  version: 1;
  profile: string;
  /** The profile judges correctness only (`smoke`): see {@link correctnessFailure}. */
  correctnessOnly?: true;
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
    burstOffered?: OfferedLoad;
    model: { tokensPerSecond: number; streamLength: number };
    channel?: { updatesPerInbound: number };
    cold: { bursts: number; burstSize: number };
    seed: number;
  };
  /** The isolated arm's `extensionHost.capacity` (absent on a skipped run). */
  capacity?: CapacityReport;
  arms: Partial<Record<ArmKind, ArmReport>>;
  overhead?: Overhead;
  source?: { checkout: string | null; mainBase: string | null };
  diagnosticsEnabled?: boolean;
  upstreamMode?: "split" | "shared";
  fairnessChecks?: ReturnType<typeof checkFairness>;
  revocation: RevocationResult;
  budgets: BudgetResult[];
  /**
   * A capacity ramp step (plan 2.7a): the budgets judged separately on the steady window and on
   * the burst window. The step passes only when both hold.
   */
  windows?: { steady: BudgetResult[]; burst: BudgetResult[] };
  modelPoolWindows?: Partial<
    Record<ArmKind, ModelPoolArm & { callbackCoverage?: CallbackCoverage }>
  >;
  /** Callback counter deltas from the same boundaries as the two budget windows. */
  callbackWindows?: Record<"steady" | "burst", Record<string, number> | null>;
  /** The PostgreSQL and Redis versions and limits the run used (capacity spec §8). */
  services?: ServiceDescription;
  /** The hardware-derived expectations the latency rows were judged against (§1, #1519). */
  expectations?: ExpectationReport;
  /** Why the calibration failed: every latency row is then no data, judged a miss. */
  calibrationFailure?: string;
  notes: string[];
}

/** Budgets a ramp step judges: the §1 targets measured at the step's load. */
const STEP_BUDGETS = new Set([
  "warm-p95",
  "warm-p99",
  "cold-p95",
  "cold-p99",
  "rejections",
  "cold-wait",
  "lane-start-p95",
  "lane-start-p99",
  "model-first-delta",
  "model-throughput",
]);

function appliesToStep(id: string, phase: "steady" | "burst", load: IsolationLoadReport["load"]) {
  if (!STEP_BUDGETS.has(id)) return false;
  const offered = phase === "burst" ? (load?.burstOffered ?? load?.offered) : load?.offered;
  if (id.startsWith("model-")) return offered?.modelStreams !== 0;
  if (id.startsWith("warm-")) return offered?.toolInvocationsPerSecond !== 0;
  if (id === "cold-p95" || id === "cold-p99") return load?.cold?.bursts !== 0;
  return true;
}

/** Marks a step miss that is a saturated host, not a budget: it ends the ramp (#1519). */
export const SATURATED = "invalid: host saturated";
/**
 * Marks a step miss that is a lane stop at or over the grace, not a budget (ruling on #2287): the
 * step runs again once, and ends the ramp when it is invalid again.
 */
export const LANE_STOP = "invalid: lane stop over grace";

/**
 * The step budgets that missed in either window, as `id (window)`, and those whose window the
 * expectation found invalid, as `id (window): invalid: host saturated` or
 * `id (window): invalid: lane stop over grace`.
 */
export function stepMisses(
  windows: NonNullable<IsolationLoadReport["windows"]>,
  load: IsolationLoadReport["load"],
): string[] {
  return (["steady", "burst"] as const).flatMap((window) =>
    windows[window]
      .filter(
        (budget) =>
          appliesToStep(budget.id, window, load) &&
          (budget.status === "MISS" || budget.status === SATURATED || budget.status === LANE_STOP),
      )
      .map((budget) =>
        budget.status === SATURATED || budget.status === LANE_STOP
          ? `${budget.id} (${window}): ${budget.status}`
          : `${budget.id} (${window})`,
      ),
  );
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
  const memberRise = (members: Sample[]): MemberRise => {
    const p95 = (phase: Sample["phase"]) =>
      summarize(members.filter((s) => s.phase === phase).map((s) => s.latencyMs)).p95;
    const withoutHeavyP95 = p95("steady-a");
    const withHeavyP95 = p95("steady-b");
    return {
      withoutHeavyP95,
      withHeavyP95,
      rise: withoutHeavyP95 && withHeavyP95 !== null ? withHeavyP95 / withoutHeavyP95 - 1 : null,
    };
  };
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
    fairnessByReplica: Array.from({ length: replicas }, (_, replica) => {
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
    }),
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

function modelBasis(arm: ArmReport) {
  return arm.modelWindows?.preHeavy ?? arm.model;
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

function checkAdmissionStage(baselineMs: number | null, heavyMs: number | null) {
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

export function checkFairness(isolated: ArmReport, control: ArmReport, principalCap: number) {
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

function compareFairness(
  isolatedRise: number | null | undefined,
  controlRise: number | null | undefined,
  limit: number,
) {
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

function shortWindow(arm: ArmReport): string | undefined {
  const window = arm.modelWindows?.preHeavy;
  if (!window) return `Missing pre-heavy model window in the ${arm.kind} arm`;
  const count = Math.min(window.firstDelta.count, window.deltasPerSecond.count);
  if (count < MIN_PRE_HEAVY)
    return `Too few pre-heavy model samples in the ${arm.kind} arm (${count} of ${MIN_PRE_HEAVY} required)`;
}

function preHeavySaturation(control: ArmReport, bound: number): string | undefined {
  const windows = control.modelWindows;
  const p95 = modelBasis(control).firstDelta.p95;
  if (p95 !== null && p95 > bound)
    return `${windows ? "Pre-heavy control" : "Control"} first delta p95 ${ms(p95)} exceeded four paced intervals (${ms(bound)})`;
  if (!windows) return;
  const baseline = windows.warmupConnector.p95;
  const before = windows.preHeavyConnector.p95;
  if (!baseline || before === null)
    return "Missing pre-heavy control connector p95 or warmup baseline";
  if (before > baseline * (1 + FAIRNESS_RISE_LIMIT))
    return `Pre-heavy control connector p95 ${ms(before)} exceeded warmup ${ms(baseline)} by more than ${ratio(FAIRNESS_RISE_LIMIT)}`;
}

function boundaryRisk(
  control: ArmReport,
  isolated: ArmReport,
  overhead: Overhead,
  budgets: Budgets,
) {
  for (const arm of [control, isolated]) {
    const w = arm.modelWindows;
    if (!w || w.crossing > MAX_CROSSING_SHARE * w.issued.firstDelta.count)
      return `More than ${ratio(MAX_CROSSING_SHARE)} of ${arm.kind} streams crossed the heavy boundary`;
  }
  const all = overhead.sensitivity;
  if (!all) return "Missing all-issued model comparison";
  for (const [metric, primary, restored, limit] of [
    ["first delta", overhead.modelFirstDelta.p95, all.addedP95Ms, budgets.modelFirstDeltaP95Ms],
    ["throughput", overhead.modelThroughputLoss, all.throughputLoss, budgets.modelThroughputLoss],
  ] as const) {
    if (primary === null || restored === null) return `Missing ${metric} measurement`;
    const primaryPass = primary <= limit;
    const restoredPass = restored <= limit;
    if (primaryPass !== restoredPass)
      return `Restoring crossing streams changes the ${metric} verdict`;
  }
}

/** Compare the measured values with advisory D3 budgets. */
export function evaluateBudgets(input: {
  profile?: string;
  /** Record every budget as SKIPPED ("smoke: correctness only") and keep its value. */
  correctnessOnly?: boolean;
  tokensPerSecond: number;
  budgets: Budgets;
  isolated?: ArmReport | undefined;
  control?: ArmReport | undefined;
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
    const suffix = unit === "ms" ? ` ${unit}` : "";
    const target = unit === "ratio" ? `<= ${limit * 100}%` : `<= ${limit}${suffix}`;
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
  const controlRise = input.control?.fairness.rise;
  const fairness = atMost(
    "heavy-principal",
    "Isolated member connector p95 rise",
    budgets.heavyPrincipalP95Rise,
    "ratio",
    isolated?.fairness.rise,
  );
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
      isolated?.host ? isolated.host.rejections.total : isolated?.rejections.total,
      rejectionNote(isolated),
    ),
    fairness,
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
      isolated?.host?.coldWait.ratio,
      "capybara.isolation.cold_wait over calls admitted to a serving lane",
    ),
    atMost(
      "lane-start-p95",
      "Lane start p95 (admission to initialize)",
      budgets.laneStartP95Ms,
      "ms",
      isolated?.host?.laneStarts.seconds.p95,
      "capybara.isolation.lane_start_seconds, bucket upper bound (a ramp window: raw samples)",
    ),
    atMost(
      "lane-start-p99",
      "Lane start p99 (admission to initialize)",
      budgets.laneStartP99Ms,
      "ms",
      isolated?.host?.laneStarts.seconds.p99,
      "capybara.isolation.lane_start_seconds, bucket upper bound (a ramp window: raw samples)",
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
  // The fake upstream scripts zero initial delay. Match the rounded driver interval.
  const pacingBoundMs = 4 * Math.round(1000 / input.tokensPerSecond);
  // A ramp can have two windows without a heavy principal. Their rise is not a fairness probe.
  const saturated = controlRise != null && controlRise > FAIRNESS_RISE_LIMIT;
  let shortage: string | undefined;
  let risk: string | undefined;
  if (input.profile === "ci" && isolated && overhead) {
    const control = input.control;
    shortage = control
      ? (shortWindow(control) ?? shortWindow(isolated))
      : "Missing pre-heavy control arm";
    if (!shortage && control) risk = boundaryRisk(control, isolated, overhead, budgets);
  }
  const saturation = input.control && preHeavySaturation(input.control, pacingBoundMs);
  for (const result of results) {
    if (result.status === "SKIPPED") continue;
    const model = result.id === "model-first-delta" || result.id === "model-throughput";
    if (saturated && result.id === "heavy-principal") {
      result.status = "invalid: host/harness saturated";
      result.note = `Control rose ${ratio(controlRise)}`;
    } else if (model && shortage) {
      result.status = "SKIPPED";
      result.note = shortage;
      result.value = null;
    } else if (model && saturation) {
      result.status = "invalid: host/harness saturated";
      result.note = saturation;
    } else if (model && risk) {
      result.status = "invalid: boundary sensitive";
      result.note = risk;
    }
  }
  if (input.correctnessOnly) {
    for (const result of results) {
      result.status = "SKIPPED";
      result.note = CORRECTNESS_ONLY;
    }
  }
  return results;
}

const CORRECTNESS_ONLY = "smoke: correctness only";

/**
 * Why a correctness-only run (`smoke`) failed, if it did: a failed call in either arm (a refusal,
 * a broken stream, a lost channel delivery), or a revocation that never reached the sibling
 * replica. Latency is not judged.
 */
export function correctnessFailure(report: IsolationLoadReport): string | undefined {
  for (const arm of [report.arms.control, report.arms.isolated]) {
    if (!arm) continue;
    const failed = arm.samples.failed;
    if (failed > 0) {
      const why = reasons(arm.rejections.byReason);
      return `smoke: ${failed} failed calls in the ${arm.kind} arm${why ? ` (${why})` : ""}`;
    }
  }
  if (!report.isolation.available) return undefined;
  const revocation = report.revocation;
  if (revocation.status !== "measured")
    return `smoke: the sibling-replica revocation was not measured: ${revocation.reason}`;
  if (revocation.latencyMs === null || revocation.reason !== "refused")
    return `smoke: the sibling replica never refused the revoked grant (${revocation.reason ?? "no error"})`;
  return undefined;
}

function reasons(byReason: Record<string, number>): string {
  return Object.entries(byReason)
    .map(([reason, count]) => `${reason}: ${count}`)
    .join(", ");
}

/** The host's refusal reasons when its metrics are there, else the failed calls' codes. */
function rejectionNote(isolated: ArmReport | undefined): string | undefined {
  if (!isolated) return undefined;
  if (isolated.host) {
    return isolated.host.rejections.total > 0
      ? `${reasons(isolated.host.rejections.byReason)} (capybara.isolation.rejections)`
      : undefined;
  }
  return isolated.rejections.total > 0 ? reasons(isolated.rejections.byReason) : undefined;
}

export const ISOLATED_CHANNEL_BACKLOG = "channel backlog persists in the isolated arm";
export const ISOLATED_MODEL_FAILURE = "model samples incomplete in the isolated arm";

// A combined result can hide an empty or saturated burst. Validate both
// windows before accepting even an isolated overload as a bisection point.
function unusableWindow({ load, windows, isolation }: IsolationLoadReport): string | undefined {
  if (!windows)
    return load?.burstOffered && isolation.available ? "ramp windows missing" : undefined;
  for (const phase of ["steady", "burst"] as const) {
    for (const id of STEP_BUDGETS) {
      if (!appliesToStep(id, phase, load)) continue;
      const rows = windows[phase]?.filter((b) => b.id === id);
      const row = rows?.[0];
      const reason = `${phase} comparison unusable for ${id}`;
      // A window the expectation found saturated, or invalid by a lane stop, is a result, not
      // missing data (#1519, ruling on #2287).
      if (
        (row?.status === "invalid: host saturated" || row?.status === LANE_STOP) &&
        rows?.length === 1
      )
        continue;
      if (row && row.status !== "PASS" && row.status !== "MISS")
        return `${reason} (${row.status})${row.note ? `: ${row.note}` : ""}`;
      if (!row || rows?.length !== 1) return `${reason} (expected one result)`;
      if (Number.isFinite(row.value)) continue;
      if (
        row.value === null &&
        row.status === "PASS" &&
        id.startsWith("lane-start-") &&
        row.nullPolicy === "no-lane-start"
      )
        continue;
      if (
        row.value === null &&
        row.status === "MISS" &&
        ((id === "cold-p99" && row.nullPolicy === "cold-sample-floor") ||
          (id === "warm-p99" && row.nullPolicy === "warm-sample-floor") ||
          row.nullPolicy === "expectation-no-data")
      )
        continue;
      return `${reason} (missing or nonfinite measurement)`;
    }
  }
  return undefined;
}

/** Why the run produced no usable data, if it did not: the only case that fails the run. */
export function brokenReason(report: IsolationLoadReport): string | undefined {
  if (report.status === "skipped") return undefined;
  const control = report.arms.control;
  if (!control || control.samples.ok === 0) {
    return "the in-process control arm produced no successful calls";
  }
  const isolated = report.arms.isolated;
  const unusable = unusableWindow(report);
  if (unusable) return unusable;
  let isolatedBacklog: string | undefined;
  if (report.load && report.load.offered.inboundEventsPerSecond > 0) {
    if (!report.load.channel) return "channel configuration missing";
    if (report.isolation.available && !isolated)
      return "channel samples missing in the isolated arm";
    const edits = report.load.channel.updatesPerInbound;
    for (const arm of [control, isolated]) {
      if (!arm) continue;
      const { calls, failures } = arm.workloads.channel;
      const { windows, callbacks, sends, updates } = arm.channel;
      for (const [index, phase] of (["steady-a", "steady-b"] as const).entries()) {
        const w = windows[index];
        if (w?.driverSaturated) return `channel driver-saturated in the ${arm.kind} arm (${phase})`;
        if (
          !w ||
          w.phase !== phase ||
          !w.scheduled ||
          w.issued !== w.scheduled ||
          !w.accepted ||
          w.issued !== w.eventual + w.failed ||
          w.editCounts.some((n) => n !== edits) ||
          w.updates !== w.completed * edits ||
          !w.completed ||
          w.completed > w.accepted ||
          w.completed > w.eventual ||
          !w.digest
        )
          return `channel delivery evidence missing in the ${arm.kind} arm (${phase})`;
        if (
          w.digest !== control.channel.windows[index]?.digest ||
          w.scheduled !== control.channel.windows[index]?.scheduled
        )
          return `channel schedule mismatch in ${phase}`;
        if (w.pressure.persistent) {
          if (arm.kind === "control")
            return `channel backlog persists in the control arm (${phase})`;
          isolatedBacklog ??= `${ISOLATED_CHANNEL_BACKLOG} (${phase})`;
        }
      }
      if (
        windows.length !== 2 ||
        calls !== windows.reduce((n, w) => n + w.issued, 0) ||
        failures !== windows.reduce((n, w) => n + w.failed, 0) ||
        callbacks !== windows.reduce((n, w) => n + w.completed, 0) ||
        sends !== callbacks ||
        updates !== callbacks * edits
      )
        return `channel delivery evidence missing in the ${arm.kind} arm`;
    }
    const { calls, failures } = control.workloads.channel;
    if (failures) return `the control arm failed ${failures} of ${calls} channel deliveries`;
    if (isolatedBacklog && control.samples.failed > 0)
      return "the control arm failed calls during isolated channel backlog";
  }
  // Missing measurements take priority over load shedding, even at the capacity knee.
  if (
    (report.load?.offered.modelStreams ?? 1) > 0 ||
    (report.load?.burstOffered?.modelStreams ?? 0) > 0
  ) {
    if (report.isolation.available && !isolated) return "model samples missing in the isolated arm";
    for (const arm of [control, isolated]) {
      if (!arm) continue;
      const { calls, failures, warm } = arm.workloads.model;
      if (
        !calls ||
        !warm.count ||
        arm.model.firstDelta.count !== warm.count ||
        arm.model.deltasPerSecond.count !== warm.count
      )
        return `model samples missing in the ${arm.kind} arm (${calls} steady calls, ${failures} failed, ${warm.count} warm successes, ${arm.model.firstDelta.count} first deltas, ${arm.model.deltasPerSecond.count} rates)`;
      if (failures > 0) {
        const reason =
          arm.kind === "isolated"
            ? ISOLATED_MODEL_FAILURE
            : "model samples incomplete in the control arm";
        return `${reason} (${failures} of ${calls} steady calls failed)`;
      }
    }
    if (isolated && report.profile === "ci" && !isolatedBacklog) {
      for (const arm of [control, isolated]) {
        const shortage = shortWindow(arm);
        if (shortage) return shortage;
      }
    }
  }
  if (isolatedBacklog) return isolatedBacklog;
  if (isolated && report.load?.channel && report.load.offered.inboundEventsPerSecond > 0) {
    const { calls, failures } = isolated.workloads.channel;
    if (failures) return `the isolated arm failed ${failures} of ${calls} channel deliveries`;
  }
  if (report.isolation.available && (!isolated || isolated.samples.ok === 0)) {
    return `the isolated arm produced no successful calls${
      isolated
        ? ` (${Object.entries(isolated.rejections.byReason)
            .map(([r, n]) => `${r}: ${n}`)
            .join(", ")})`
        : ""
    }`;
  }
  if (report.correctnessOnly) return correctnessFailure(report);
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
function renderHeavyDiagnostics(
  lines: string[],
  control: ArmReport | undefined,
  isolated: ArmReport | undefined,
): void {
  if (!control && !isolated) return;
  lines.push("", "## Heavy-phase diagnostics", "");
  if (control) {
    lines.push(
      `In-process control member connector p95 was ${ms(control.fairness.withoutHeavyP95)} without heavy load and ${ms(control.fairness.withHeavyP95)} with it.`,
    );
  }
  for (const arm of [control, isolated]) {
    const cpu = arm?.runnerCpu;
    if (!arm || !cpu) continue;
    const runner = cpu;
    const load = (sample: typeof runner.meanLoad) =>
      [sample.oneMinute, sample.fiveMinutes, sample.fifteenMinutes]
        .map((value) => value.toFixed(2))
        .join(" / ");
    const formatPercent = (value: number | null) => (value === null ? "-" : `${value.toFixed(1)}%`);
    lines.push(
      "",
      `- ${arm.kind} runner CPU busy mean / peak ${formatPercent(runner.meanBusyPercent)} / ${formatPercent(runner.peakBusyPercent)} across ${runner.logicalCpus} logical CPUs. Heavy-phase mean load averages (1 / 5 / 15 minutes) ${load(runner.meanLoad)} and peaks ${load(runner.peakLoad)}.`,
    );
  }
  for (const diagnostics of isolated?.admissionDiagnostics ?? []) {
    const { replica, member, memberBaseline, memberDispatch, admission, pgByLane } = diagnostics;
    const pair = (timing: Summary) => `${ms(timing.p50)} / ${ms(timing.p95)}`;
    lines.push(
      "",
      `### Isolated replica ${replica}`,
      "",
      `Heavy principal reserved up to ${diagnostics.heavyPrincipalReserved} calls. Its selected lane held up to ${diagnostics.selectedLaneReserved} of ${diagnostics.laneSlots} unary slots. The serving revision had ${diagnostics.readySlots.min}–${diagnostics.readySlots.max} ready unary slots on this replica against its ${diagnostics.configuredSlots}-slot configured ceiling.`,
      "",
      "| Warm member connector call | Baseline p50 / p95 | Heavy phase p50 / p95 |",
      "| --- | ---: | ---: |",
      `| Dispatch total | ${pair(memberDispatch.baseline)} | ${pair(memberDispatch.heavy)} |`,
      `| Admission total | ${pair(admission.baseline)} | ${pair(admission.heavy)} |`,
      `| Host preflight | ${pair(memberBaseline.preflightMs)} | ${pair(member.preflightMs)} |`,
      `| Fair admission wait | ${pair(memberBaseline.fairQueueMs)} | ${pair(member.fairQueueMs)} |`,
      `| Slot reservation to send | ${pair(memberBaseline.laneAdmissionMs)} | ${pair(member.laneAdmissionMs)} |`,
      `| Request transport to handler start | ${pair(memberBaseline.requestTransportMs)} | ${pair(member.requestTransportMs)} |`,
      `| Child handler | ${pair(memberBaseline.childMs)} | ${pair(member.childMs)} |`,
      `| Handler finish to harness response | ${pair(memberBaseline.responseTransportMs)} | ${pair(member.responseTransportMs)} |`,
    );
    if (pgByLane.length > 0) {
      lines.push(
        "",
        "| Lane | Child-reported PG acquire p95 without heavy (n) | Child-reported PG acquire p95 with heavy (n) |",
        "| --- | ---: | ---: |",
      );
      for (const lane of pgByLane) {
        lines.push(
          `| ${lane.laneId.slice(0, 8)} | ${ms(lane.baseline.p95)} (${lane.baseline.count}) | ${ms(lane.heavy.p95)} (${lane.heavy.count}) |`,
        );
      }
    }
  }
  if (isolated?.laneCpu?.length) {
    lines.push(
      "",
      "| Sandbox lane | Baseline throttled periods | Heavy phase throttled periods | Heavy phase CPU cores |",
      "| --- | ---: | ---: | ---: |",
    );
    const throttled = (phase: NonNullable<ArmReport["laneCpu"]>[number]["baseline"]) =>
      phase ? `${phase.throttledPeriods}/${phase.periods}` : "—";
    for (const { laneId, baseline, heavy } of isolated.laneCpu) {
      lines.push(
        `| ${laneId.slice(0, 8)} | ${throttled(baseline)} | ${throttled(heavy)} | ${heavy?.meanCores.toFixed(3) ?? "—"} |`,
      );
    }
  }
  lines.push(
    "",
    "Runner CPU includes all processes, including the isolated children and PostgreSQL. Percentiles describe each stage separately.",
    "This baseline has no C3 PostgreSQL multiplexer.",
  );
}

function renderPlacement(lines: string[], placement: NonNullable<ArmReport["placement"]>) {
  const verdict = (pass: boolean | null) => (pass === null ? "no data" : pass ? "PASS" : "MISS");
  const percent = (value: number | null | undefined) =>
    value == null ? "n/a" : `${(value * 100).toFixed(1)}%`;
  const { limits } = placement;
  lines.push(
    "",
    "## Lane placement acceptance (plan 2.2g)",
    "",
    `Overall: ${verdict(placement.pass)}. Member time inside its lane is the child handler minus the brokered kv, SQL and net spans (needs diagnostics).`,
    "",
    "| Replica | Heavy | In-lane p95 baseline | In-lane p95 heavy | Limit | Result | Handler p95 rise |",
    "| ---: | --- | ---: | ---: | ---: | --- | ---: |",
  );
  for (const row of placement.inLane) {
    lines.push(
      `| ${row.replica} | ${row.heavy ? "yes" : "no"} | ${ms(row.baselineMs)} | ${ms(row.heavyMs)} | ${ms(row.limitMs)} | ${row.heavy ? verdict(row.pass) : `${verdict(row.pass)} (reference)`} | ${percent(row.handlerRise)} |`,
    );
  }
  lines.push(
    "",
    `Lanes serving warm connector calls in the heavy phase. Lanes with members must stay at or below ${percent(limits.laneThrottled)} of their time throttled and ${percent(limits.laneCpuOfQuota)} CPU of quota, judged after the lane was ready (its first handler start); the whole phase is a reference.`,
    "",
    "| Lane | Replicas | Heavy calls | Member calls | Ready | CPU / quota after ready | Throttled time after ready | Throttled periods after ready | CPU / quota whole phase | Throttled time whole phase | Result |",
    "| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const lane of placement.lanes) {
    lines.push(
      `| ${lane.laneId.slice(0, 8)} | ${lane.replicas.join(", ")} | ${lane.heavyCalls} | ${lane.memberCalls} | ${lane.readyAt ?? "n/a"} | ${percent(lane.afterReady?.cpuOfQuota)} | ${percent(lane.afterReady?.throttledShare)} | ${percent(lane.afterReady?.throttledFraction)} | ${percent(lane.wholePhase?.cpuOfQuota)} | ${percent(lane.wholePhase?.throttledShare)} | ${lane.memberCalls === 0 ? "not judged" : verdict(lane.pass)} |`,
    );
  }
  lines.push(
    "",
    `Report item: loaded replica's member handler p95 rise minus the unloaded replica's: ${placement.replicaDifference === null ? "n/a" : `${(placement.replicaDifference * 100).toFixed(1)} pp`}.`,
  );
}

function renderFairness(
  lines: string[],
  checks: NonNullable<IsolationLoadReport["fairnessChecks"]>,
) {
  const { admission, comparison } = checks;
  const result = (pass: boolean) => (pass ? "PASS" : "MISS");
  lines.push(
    "",
    "## Fair queue acceptance",
    "",
    `Local admission: ${result(admission.pass)}. Principal cap: ${admission.principalCap}. Connector deferrals: ${admission.deferrals ?? "no data"}.`,
    "",
    "| Heavy replica | Heavy max in flight | Member stage | Baseline p95 | Heavy p95 | Increase | Limit | Result |",
    "| --- | ---: | --- | ---: | ---: | ---: | ---: | --- |",
  );
  for (const replica of admission.replicas) {
    for (const [stage, timing] of [
      ["Fair queue wait", replica.fairQueue],
      ["Reservation to send", replica.reservationToSend],
    ] as const) {
      lines.push(
        `| ${replica.replica} | ${replica.heavyMaxInFlight} | ${stage} | ${ms(timing.baselineMs)} | ${ms(timing.heavyMs)} | ${ms(timing.increaseMs)} | ${ms(timing.limitMs)} | ${result(timing.pass)} |`,
      );
    }
  }
  lines.push(
    "",
    `End-to-end p95 rise: isolated ${ratio(comparison.isolatedRise)}, in-process ${ratio(comparison.controlRise)}.`,
    `Isolated rise minus in-process rise: ${comparison.riseDifferencePercentagePoints ?? "no data"} percentage points (limit ${comparison.limitPercentagePoints}), ${result(comparison.pass)}.`,
  );
}

export function renderMarkdown(report: IsolationLoadReport): string {
  const lines: string[] = [];
  lines.push(`# Isolation load: \`${report.profile}\` profile`, "");
  if (report.correctnessOnly)
    lines.push(
      "**smoke: correctness only.** Both arms, zero failed calls, the revocation refused on the sibling replica, channel and model streams complete. The budgets below are recorded, not judged.",
      "",
    );
  if (report.status === "skipped") {
    lines.push(`**SKIPPED:** ${report.skipReason ?? "no reason given"}`, "");
    return lines.join("\n");
  }
  const load = report.load;
  if (report.source)
    lines.push(
      `- Checkout: ${report.source.checkout ?? "unavailable"}. Main base: ${report.source.mainBase ?? "unavailable"}.`,
    );
  if (report.diagnosticsEnabled !== undefined)
    lines.push(`- Diagnostic probes: ${report.diagnosticsEnabled ? "on" : "off"}`);
  if (report.upstreamMode) lines.push(`- MCP upstream topology: ${report.upstreamMode}`);
  lines.push(
    `- Host: ${report.host.platform}/${report.host.arch}, ${report.host.cpus} CPUs, ${mib(report.host.memoryBytes)}, Node ${report.host.node}`,
    `- Isolation: ${report.isolation.available ? `real supervisor, guard and per-lane PostgreSQL gate (image ${report.isolation.image})` : `not run (${report.isolation.reason})`}`,
  );
  if (report.capacity) {
    const c = report.capacity.resolved;
    lines.push(
      `- Capacity: \`${JSON.stringify(report.capacity.config)}\` -> preset ${c.preset}: ${c.servingLanes} serving lanes (${c.maxLanesPerGroup} per group), class ${c.laneClass}, ${c.maxQueued} queued (${c.maxQueuedPerLane} per group), ${c.preflightsPerOrg} preflights per org, ${c.maxQueueWaitMs} ms queue wait, ${c.ingressFramesPerSecond} frames/s standard ingress`,
    );
  }
  if (load) {
    lines.push(
      `- Load: ${load.org}, ${load.members} members (Zipf) plus ${load.heavyPrincipals} heavy principal(s) x ${load.offered.heavyConcurrency}; ${load.replicas} replicas; ${load.durationMs / 1000} s steady per arm after ${load.warmupMs / 1000} s warm-up`,
      "- Isolated model scheduling uses the synthetic driver account for each stream.",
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
  if (report.expectations) lines.push("", ...renderExpectations(report.expectations));
  if (report.calibrationFailure !== undefined)
    lines.push(
      "",
      "## Hardware-derived expectations",
      "",
      `**No data:** the calibration failed (${report.calibrationFailure}); every latency row is judged a miss.`,
    );
  const control = report.arms.control;
  const isolated = report.arms.isolated;
  if (control?.modelWindows) {
    const w = control.modelWindows;
    lines.push(
      "",
      "## Model windows",
      "",
      `Budgets use complete pre-heavy streams (minimum ${MIN_PRE_HEAVY} per arm). Control connector p95 from warmup to pre-heavy: ${ms(w.warmupConnector.p95)} to ${ms(w.preHeavyConnector.p95)}.`,
      "",
      "| Window | Arm | Samples | First delta p95 | Mean deltas/s |",
      "| --- | --- | ---: | ---: | ---: |",
    );
    for (const arm of [control, isolated]) {
      if (!arm?.modelWindows) continue;
      for (const [label, window] of [
        ["Pre-heavy", arm.modelWindows.preHeavy],
        ["Heavy phase (diagnostic only)", arm.modelWindows.heavy],
      ] as const)
        lines.push(
          `| ${label} | ${arm.kind} | ${window.firstDelta.count} | ${ms(window.firstDelta.p95)} | ${round(window.deltasPerSecond.mean) ?? "n/a"} |`,
        );
    }
    lines.push(
      "",
      "| Arm | Warm issued | Completed before heavy | Crossing | Fenced |",
      "| --- | ---: | ---: | ---: | ---: |",
    );
    for (const arm of [control, isolated]) {
      if (!arm?.modelWindows) continue;
      const w = arm.modelWindows;
      lines.push(
        `| ${arm.kind} | ${w.issued.firstDelta.count} | ${w.preHeavy.firstDelta.count} | ${w.crossing} | ${w.fenced} |`,
      );
    }
    const check = report.overhead?.sensitivity;
    if (check)
      lines.push(
        "",
        `All issued: added p95 ${ms(check.addedP95Ms)}, throughput loss ${ratio(check.throughputLoss)}. Extreme-rank upper bound for added p95 (diagnostic only): ${ms(check.upperP95Ms)}. Maximum crossing share per arm: ${ratio(MAX_CROSSING_SHARE)}.`,
      );
    const diagnostic = report.overhead?.heavyModel;
    if (diagnostic)
      lines.push(
        "",
        `Heavy phase (diagnostic only): added p95 ${ms(diagnostic.addedP95Ms)}, throughput loss ${ratio(diagnostic.throughputLoss)}.${diagnostic.saturated ? " Invalid due to control saturation." : ""}`,
      );
  }
  lines.push(
    "",
    "## Channel cold start by replica",
    "",
    "First dispatch includes gateway connection and callback delivery. The §1 lane budget uses admission to initialize above plain container startup on the same Engine.",
    "",
  );
  for (const arm of [report.arms.control, report.arms.isolated]) {
    if (arm)
      for (const c of arm.channelColdStarts) lines.push(`- ${renderChannelStart(arm.kind, c)}`);
  }
  lines.push("", "## Channel delivery (channel@1)", "");
  for (const arm of [report.arms.control, report.arms.isolated]) {
    if (!arm) continue;
    lines.push(
      `- ${arm.kind} deliveries completed within their issue windows included ${arm.channel.callbacks} inbound callbacks, ${arm.channel.sends} sends and ${arm.channel.updates} updates.`,
    );
    for (const w of arm.channel.windows) {
      lines.push(
        `- ${arm.kind} ${w.phase} scheduled ${w.scheduled}, issued ${w.issued}, missed ${w.missed}, accepted ${w.accepted}, completed in window ${w.completed} (${w.completedPerSecond.toFixed(2)}/s), eventual successes ${w.eventual}, failures ${w.failed}. Outstanding at start/middle/end ${w.backlog.join("/")}. Oldest pending peak ${ms(Math.max(...w.pressure.checkpoints.map((c) => c.oldestMs)))}, final deficit ${w.pressure.checkpoints.at(-1)?.deficit}, slow crossings ${w.pressure.slowCrossings}, drain ${ms(w.pressure.drainMs)}. Persistent backlog ${w.pressure.persistent}.`,
        `- ${arm.kind} ${w.phase} ${w.driverSaturated ? "driver-saturated" : "paced"}. Largest due batch ${w.largestDueBatch ?? 0}, late share ${ratio(w.lateFraction)}, lag p95/p99/max ${ms(w.lagMs.p95)}/${ms(w.lagMs.p99)}/${ms(w.maxLagMs)} (p99/max limits ${ms(w.limits.p99)}/${ms(w.limits.max)}), dispatch p95/p99 ${ms(w.dispatchMs.p95)}/${ms(w.dispatchMs.p99)}, last edit p95/p99 ${ms(w.lastEditMs.p95)}/${ms(w.lastEditMs.p99)}.`,
      );
    }
  }
  const streams = report.arms.isolated?.host?.channelStreams;
  if (report.arms.isolated)
    lines.push(
      `- Isolated channel broker byte frames ${streams?.frames ?? "unavailable"}. Peak open streams observed at sample times ${streams?.peakOpen ?? "unavailable"}. Credit wait is unavailable for pull-based reads.`,
    );
  lines.push("", "## Latency by workload", "");
  lines.push(
    "| Workload | Arm | Calls | Failed | Warm p50 | Warm p95 | Warm p99 | Dispatch p95 |",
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
      `| Dispatch (issue to handler start), connector | ${ms(o.queue.p50)} | ${ms(o.queue.p95)} | ${ms(o.queue.p99)} |`,
      `| Model stream, warm | ${ms(o.byWorkload.model.warm.p50)} | ${ms(o.byWorkload.model.warm.p95)} | ${ms(o.byWorkload.model.warm.p99)} |`,
      `| Model time to first delta${control?.modelWindows ? " (pre-heavy)" : ""} | ${ms(o.modelFirstDelta.p50)} | ${ms(o.modelFirstDelta.p95)} | ${ms(o.modelFirstDelta.p99)} |`,
      `| Channel event through last edit, warm | ${ms(o.byWorkload.channel.warm.p50)} | ${ms(o.byWorkload.channel.warm.p95)} | ${ms(o.byWorkload.channel.warm.p99)} |`,
      "",
      `Model stream throughput loss${control?.modelWindows ? " (pre-heavy)" : ""}: ${ratio(o.modelThroughputLoss)}.`,
    );
  }
  if (isolated) {
    const host = isolated.host;
    lines.push("", "## Isolated host metrics (§7, steady window)", "");
    if (report.callbackWindows) {
      for (const phase of ["steady", "burst"] as const) {
        const counts = report.callbackWindows[phase];
        lines.push(`- ${phase} callbacks — ${counts ? reasons(counts) || "none" : "missing"}`);
      }
    }
    if (!host) {
      lines.push("No isolated host metrics were recorded in the steady window.");
    } else {
      const bucket = (b: BucketSummary) =>
        `${b.count} | ${ms(b.mean)} | ${ms(b.p50)} | ${ms(b.p95)} | ${ms(b.p99)}`;
      lines.push(
        "| Histogram | Count | Mean | p50 | p95 | p99 |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
        `| Queue time (\`capybara.isolation.queue_seconds\`) | ${bucket(host.queue)} |`,
        `| Queue time, fast path | ${bucket(host.queueByPath.fast)} |`,
        `| Queue time, queued path | ${bucket(host.queueByPath.queued)} |`,
        `| Call overhead, warm (\`call_overhead_seconds\`) | ${bucket(host.overhead.warm)} |`,
        `| Call overhead, cold | ${bucket(host.overhead.cold)} |`,
        `| Lane start (\`lane_start_seconds\`) | ${bucket(host.laneStarts.seconds)} |`,
        "",
        "Percentiles are bucket upper bounds.",
        "",
        "| Plugin | Peak lanes | Mean lanes | Peak busy lanes | Peak utilization | Mean utilization |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
      );
      for (const [plugin, sat] of Object.entries(host.saturation).sort()) {
        lines.push(
          `| ${plugin} | ${sat.peakLanes} | ${sat.meanLanes} | ${sat.peakBusyLanes} | ${ratio(sat.peakUtilization)} | ${ratio(sat.meanUtilization)} |`,
        );
      }
      lines.push(
        "",
        `Rejections (\`capybara.isolation.rejections\`): ${host.rejections.total}${host.rejections.total ? ` (${reasons(host.rejections.byReason)})` : ""}. Lane starts: ${host.laneStarts.total}${host.laneStarts.total ? ` (${reasons(host.laneStarts.byReason)})` : ""}. Cold-wait: ${host.coldWait.calls} of ${host.coldWait.total} admitted calls. Stream frames: ${host.streamFrames}.`,
        ...(host.callbackPressure
          ? [
              `Callback admissions and refusals by plugin/method/source — ${reasons(host.callbackPressure) || "none"}.`,
            ]
          : []),
        `Lane exits: ${reasons(host.laneExits) || "none"}. Failed lane starts: ${reasons(host.laneStartFailures) || "none"}.`,
      );
      if (host.preflightRefusals === null) {
        lines.push("Preflight refusal breakdown incomplete due to missing or invalid counters.");
      } else if (host.preflightRefusals?.length) {
        lines.push(
          "",
          "Preflight refusals by replica. Full means the wait queue was full. Timeout includes expired deadlines.",
          "",
          "| Replica | Last blocking limit | Refusal cause | Count |",
          "| --- | --- | --- | ---: |",
          ...host.preflightRefusals.map(
            ({ replica, limit, cause, count }) =>
              `| ${replica ?? "unknown"} | ${limit} | ${cause} | ${count} |`,
          ),
          "",
        );
      }
    }
    const deferrals = isolated.fairness.principalDeferrals;
    if (deferrals !== null && deferrals !== undefined) {
      lines.push(`Connector calls deferred by the principal cap during heavy load: ${deferrals}.`);
    }
    const failed = Object.entries(isolated.rejections.byReason);
    lines.push(
      "",
      `Failed calls as the harness saw them: ${isolated.rejections.total}${failed.length ? ` (${reasons(isolated.rejections.byReason)})` : ""}.`,
      `Heavy principal: ${isolated.heavy.calls} calls, ${isolated.heavy.failures} failed; other members' connector p95 ${ms(isolated.fairness.withoutHeavyP95)} without, ${ms(isolated.fairness.withHeavyP95)} with it.`,
    );
  }
  if (report.fairnessChecks) renderFairness(lines, report.fairnessChecks);
  if (report.arms.isolated?.placement) renderPlacement(lines, report.arms.isolated.placement);
  renderHeavyDiagnostics(lines, control, isolated);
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
  if (control || isolated) {
    lines.push(
      "",
      "## Fairness by replica",
      "",
      "| Arm | Replica | Heavy calls | Member p95 baseline | Member p95 heavy | Member p95 rise |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const arm of [control, isolated]) {
      if (!arm) continue;
      lines.push(
        `| ${arm.kind} | all | ${arm.heavy.calls} | ${ms(arm.fairness.withoutHeavyP95)} | ${ms(arm.fairness.withHeavyP95)} | ${ratio(arm.fairness.rise)} |`,
      );
      for (const view of arm.fairnessByReplica ?? []) {
        lines.push(
          `| ${arm.kind} | ${view.replica} | ${view.heavyCalls} | ${ms(view.withoutHeavyP95)} | ${ms(view.withHeavyP95)} | ${ratio(view.rise)} |`,
        );
      }
    }
    lines.push(
      "",
      "## Process measurements",
      "",
      "| Arm | Process | PID | Phase | CPU cores | Main thread CPU cores | Loop delay p50 | Loop delay p99 | Max loop delay | Inbound queue + IPC p95 |",
      "| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const arm of [control, isolated]) {
      for (const process of arm?.processes ?? []) {
        const label = process.replica === undefined ? process.role : `replica ${process.replica}`;
        const member = arm?.fairnessByReplica?.find((row) => row.replica === process.replica);
        for (const phase of process.phases) {
          const delay = phase.eventLoopDelayMs;
          lines.push(
            `| ${arm?.kind} | ${label} | ${phase.pid} | ${phase.phase} | ${phase.cpuCores.toFixed(2)} | ${phase.mainThreadCpuCores.toFixed(2)} | ${ms(delay.p50)} | ${ms(delay.p99)} | ${ms(delay.max)} | ${ms(member?.ipcAndQueueP95Ms?.[phase.phase])} |`,
          );
        }
      }
    }
  }
  for (const arm of [control, isolated]) {
    if (arm?.heavyRate) {
      const h = arm.heavyRate;
      lines.push(
        "",
        `Fixed-rate heavy stream (${arm.kind}): ${h.perSecond}/s, ${h.offered} offered, ${h.sent} sent, ${h.capDrops} dropped at the in-flight cap, ${h.failed} failed.`,
      );
    }
    if (arm) renderResources(lines, arm);
    if (!arm?.memberStages?.length) continue;
    lines.push("", `## ${arm.kind} member connector stages`, "");
    lines.push(
      "Times are in ms. Request counts are unitless. Dispatch and handler subspans are nested. Each tail ranks calls separately at p95 (including ties) and uses only complete calls for all its stage means.",
    );
    if (arm.upstreamDropped) lines.push(`MCP observations dropped: ${arm.upstreamDropped}.`);
    for (const row of arm.memberStages) {
      for (const phase of row.phases) {
        lines.push("", `### Replica ${row.replica}, ${phase.phase} (${phase.calls} calls)`, "");
        lines.push("| Stage | Samples | p50 | p95 | p99 |", "| --- | ---: | ---: | ---: | ---: |");
        for (const [stage, values] of Object.entries(phase.stages)) {
          const label = STAGE_LABELS[stage as keyof typeof STAGE_LABELS];
          lines.push(
            `| ${label} | ${values.count} | ${values.p50 ?? "n/a"} | ${values.p95 ?? "n/a"} | ${values.p99 ?? "n/a"} |`,
          );
        }
        const { byReplicaLatency, byDriverRtt } = phase.tails;
        lines.push(
          "",
          `Replica latency tail: ${byReplicaLatency.pairedCalls}/${byReplicaLatency.selectedCalls} paired calls. Driver RTT tail: ${byDriverRtt.pairedCalls}/${byDriverRtt.selectedCalls} paired calls.`,
          "",
          "| Stage | Replica latency tail mean | Driver RTT tail mean |",
          "| --- | ---: | ---: |",
        );
        for (const [stage, mean] of Object.entries(byReplicaLatency.means)) {
          const label = STAGE_LABELS[stage as keyof typeof STAGE_LABELS];
          lines.push(`| ${label} | ${mean ?? "n/a"} | ${byDriverRtt.means[stage] ?? "n/a"} |`);
        }
      }
    }
    if (arm.preflight) renderPreflight(lines, arm.preflight);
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
  const reason = brokenReason(report);
  if (reason) lines.push("", `**Incomplete run:** ${reason}.`);
  lines.push("");
  return lines.join("\n");
}
