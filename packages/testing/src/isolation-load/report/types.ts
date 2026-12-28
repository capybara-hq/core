import type { CapacityConfig, IsolatedCapacity } from "@capybara-hq/kernel";
import type { summarizeAdmission } from "../admission-diagnostics.js";
import type { ArmKind } from "../arm.js";
import type { channelColdStarts, channelWindows } from "../channel-windows.js";
import type { RunnerCpu } from "../cpu-diagnostics.js";
import type { HeavyRateStats, Phase, Sample } from "../driver.js";
import type { ExpectationReport } from "../expectation-run.js";
import type { ServiceDescription } from "../host.js";
import type { CallbackCoverage, HostMetricsReport, ModelPoolArm } from "../host-metrics.js";
import type { Workload } from "../infra.js";
import type { summarizePreflight } from "../kernel-trace.js";
import type { summarizeLaneCpu } from "../lane-cpu.js";
import type { OfferedLoad } from "../load-model.js";
import type { summarizeMemberStages } from "../member-stages.js";
import type { MonitorResult } from "../monitor.js";
import type { checkPlacement } from "../placement.js";
import type { ProcessReport } from "../process-metrics.js";
import type { summarizeResources, summarizeServiceProbes } from "../resource-diagnostics.js";
import type { RevocationResult } from "../revocation.js";
import type { Added, Summary } from "../stats.js";

export const WORKLOAD_NAMES: readonly Workload[] = ["model", "channel", "connector"];

export const FAIRNESS_RISE_LIMIT = 0.2;
// Keep at least 50 observations in the slowest five percent per comparison arm.
export const MIN_PRE_HEAVY = 1000;
export const MAX_CROSSING_SHARE = 0.05;
export const FAILURE_CLASSES_LIMIT = 20;

/** Marks a step miss that is a saturated host, not a budget: it ends the ramp (#1519). */
export const SATURATED = "invalid: host saturated";
/**
 * Marks a step miss that is a lane stop at or over the grace, not a budget (ruling on #2287): the
 * step runs again once, and ends the ramp when it is invalid again.
 */
export const LANE_STOP = "invalid: lane stop over grace";

export const ISOLATED_CHANNEL_BACKLOG = "channel backlog persists in the isolated arm";
export const ISOLATED_MODEL_FAILURE = "model samples incomplete in the isolated arm";

/** Budgets a ramp step judges: the §1 targets measured at the step's load. */
export const STEP_BUDGETS = new Set([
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

export interface MemberRise {
  withoutHeavyP95: number | null;
  withHeavyP95: number | null;
  rise: number | null;
}

export interface ModelSummary {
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

export interface AdmissionStageCheck {
  baselineMs: number | null;
  heavyMs: number | null;
  increaseMs: number | null;
  limitMs: number | null;
  pass: boolean;
}

export interface FairnessReplicaCheck {
  replica: number;
  heavyMaxInFlight: number;
  fairQueue: AdmissionStageCheck;
  reservationToSend: AdmissionStageCheck;
}

export interface FairnessComparison {
  isolatedRise: number | null;
  controlRise: number | null;
  saturated: boolean;
  riseDifferencePercentagePoints: number | null;
  limitPercentagePoints: number;
  pass: boolean;
}

export interface FairnessChecks {
  admission: {
    pass: boolean;
    deferrals: number | null;
    principalCap: number;
    replicas: FairnessReplicaCheck[];
  };
  comparison: FairnessComparison;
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
  fairnessChecks?: FairnessChecks;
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
