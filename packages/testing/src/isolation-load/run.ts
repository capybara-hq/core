import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { arch, cpus, platform, totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type CapacityConfig, resolveCapacity } from "@capybara-hq/kernel";
import pg from "pg";
import { withRedis } from "../containers.js";
import { engineGet } from "../isolation/engine.js";
import { type Arm, type ArmKind, startArm } from "./arm.js";
import { type CalibrationProbe, startCalibrationProbe } from "./calibration.js";
import type { LoadedSample } from "./calibration-entry.js";
import { cgroupPlacementProblem, readCgroupPlacement } from "./cgroup-placement.js";
import type { ChannelProbe } from "./channel-windows.js";
import {
  classify,
  drive,
  type Sample,
  type StepSchedule,
  type TracedWindowResult,
} from "./driver.js";
import {
  dockerUnavailable,
  type IsolationProfile,
  probeIsolationProfile,
  productionProblem,
  publishedBeyondLoopback,
  referenceDaemonsProblem,
  referenceHostProblem,
} from "./environment.js";
import {
  averagePressure,
  type Calibration,
  CHAIN_KINDS,
  canonicalJson,
  checkCalibration,
  computeExpectation,
  driftBeyondPath,
  expectationRulesHash,
  type LaneRise,
  type LeakMetrics,
  laneReapWaitMs,
  laneStopCheck,
  leakCheck,
  type PathVariant,
  pathStats,
  pinnedVariant,
  postRunVariant,
  RULES,
  recalibrationDrift,
  type SealedExpectations,
  sealExpectations,
  sha256,
  tailCount,
  windowValidity,
} from "./expectation.js";
import {
  attributableSamples,
  childCodingGaps,
  type ExpectationReport,
  type ExpectationWindow,
  judgeExpectationWindow,
  kindSamples,
  LATENCY_ROWS,
  TAIL_KINDS,
  tracedEnough,
} from "./expectation-run.js";
import { closeAfter, type Failure, noteFailure } from "./failed-steps.js";
import { describeServices } from "./host.js";
import {
  callbackCoverage,
  type MetricPoint,
  observedServingClasses,
  type PoolCut,
  reduceModelPool,
} from "./host-metrics.js";
import { type Infra, startInfra, upstreamUrls, WORKLOADS } from "./infra.js";
import { type Mix, mixLoad, type OfferedLoad } from "./load-model.js";
import { joinMcpTraffic, type McpTraffic } from "./member-stages.js";
import { startMonitor } from "./monitor.js";
import { type Phase, type ProcessReport, processMeter } from "./process-metrics.js";
import type { LaneStop } from "./process-protocol.js";
import { defineProfile, type IsolationLoadProfile } from "./profile.js";
import {
  type ArmReport,
  armReport,
  type BudgetResult,
  brokenReason,
  checkFairness,
  evaluateBudgets,
  type IsolationLoadReport,
  overheadOf,
  renderMarkdown,
} from "./report.js";
import {
  readCpuPressure,
  summarizeResources,
  summarizeServiceProbes,
} from "./resource-diagnostics.js";
import { checkSiblingRevocation, type RevocationResult } from "./revocation.js";
import type { ScaleRound } from "./scale-round.js";
import { type SelfTestScale, selfTestScaleOf } from "./self-test.js";
import { writeStallReport } from "./stall-report.js";
import { percentile, summarize } from "./stats.js";

/** A window the expectation judges: a ramp step's steady and burst windows, else the whole run. */
export type ExpectationWindowName = "run" | "steady" | "burst";

function sourceRevision(): { checkout: string | null; mainBase: string | null } {
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return null;
    }
  };
  return {
    checkout: git("rev-parse", "HEAD"),
    mainBase: git("merge-base", "HEAD", "refs/remotes/origin/main"),
  };
}

/** Cold-grant samples a ramp window needs before its cold p99 counts (2.7a review L3). */
export const COLD_P99_MIN_SAMPLES = 100;
/**
 * Isolated warm member samples a budget window needs before its warm p99 counts (#1519,
 * 2026-12-18): a 1 min burst window gave about 170, whose p99 was in effect its second largest
 * sample. Below it the warm-p99 budget is no data, judged a miss; capacity steps size their
 * windows to reach it.
 */
export const WARM_P99_MIN_SAMPLES = 1000;

/**
 * A ramp window's budgets, adjusted for what a window can lack:
 * - a p99 of a few dozen samples says little: below `minimum` cold samples the cold-p99 budget is
 *   no data, judged a miss (2.7a review L3), and below `warmMinimum` isolated warm samples the
 *   warm-p99 budget is too (#1519, 2026-12-18);
 * - lanes start when the load first needs them, mostly before the window: a window in which no
 *   lane started passes only when both deltas are zero. A count mismatch invalidates the window.
 */
export function judgeWindow(
  budgets: BudgetResult[],
  window: {
    cold: number;
    minimum: number;
    /**
     * Isolated and control warm member samples in the window, and the floor for its warm p99: an
     * added p99 (isolated minus control) needs it in both arms (#2217 review L1).
     */
    warm?: number;
    controlWarm?: number;
    warmMinimum?: number;
    laneStarts: number | undefined;
    laneObservations: number | undefined;
  },
): BudgetResult[] {
  return budgets.map((budget) => {
    if (budget.status === "SKIPPED") return budget;
    if (budget.id.startsWith("lane-start-") && window.laneStarts !== window.laneObservations) {
      return {
        ...budget,
        value: null,
        status: "invalid: lane start count mismatch" as const,
        note: `${window.laneStarts} starts, ${window.laneObservations} latency observations`,
      };
    }
    if (budget.id === "warm-p99" && window.warm !== undefined) {
      // every warm p99 row states its sample counts (#2217 review L2)
      const counts = `isolated N=${window.warm}, control N=${window.controlWarm ?? "n/a"}`;
      const short = [
        window.warm,
        ...(window.controlWarm === undefined ? [] : [window.controlWarm]),
      ].some((count) => window.warmMinimum !== undefined && count < window.warmMinimum);
      if (short)
        return {
          ...budget,
          value: null,
          status: "MISS" as const,
          nullPolicy: "warm-sample-floor" as const,
          note: `no data: ${counts}, fewer than ${window.warmMinimum} warm samples`,
        };
      return { ...budget, note: budget.note ? `${budget.note}; ${counts}` : counts };
    }
    if (budget.id === "cold-p99" && window.cold < window.minimum) {
      return {
        ...budget,
        value: null,
        status: "MISS" as const,
        nullPolicy: "cold-sample-floor" as const,
        note: `no data: ${window.cold} cold samples, fewer than ${window.minimum}`,
      };
    }
    if (
      (budget.id === "lane-start-p95" || budget.id === "lane-start-p99") &&
      budget.value === null &&
      window.laneStarts === 0
    ) {
      return {
        ...budget,
        status: "PASS" as const,
        nullPolicy: "no-lane-start" as const,
        note: "no lane started in this window",
      };
    }
    return budget;
  });
}

export interface RunOptions {
  scale?: ScaleRound;
  evidence?: "scale400-v1";
  profile: IsolationLoadProfile;
  /** Directory for report.json, report.md, the per-arm samples and the kernel logs. */
  outDir: string;
  /** Overrides the profile's steady duration per arm (local smoke runs). */
  durationMs?: number;
  warmupMs?: number;
  coldBursts?: number;
  /** Runs only the in-process arm, for harness development on hosts without the isolation profile. */
  controlOnly?: boolean;
  splitHeavyUpstream?: boolean;
  diagnostics?: boolean;
  spans?: boolean;
  /** Capacity fairness uses both ordinary measurement halves without a burst. */
  fairnessMix?: Mix;
  /** Heavy connector calls offered per second instead of the closed loop (plan 2.7a-3). */
  heavyRate?: number;
  /** Record and attribute the heavy phase's stalls on isolated replica 0 (plan 2.7a-3). */
  stall?: boolean;
  seed?: number;
  /** `extensionHost.capacity` of both arms (standard lane class unless overridden). */
  capacity?: CapacityConfig;
  /**
   * A run on a reference host (2.7a review): test containers on the dedicated dockerd that
   * `DOCKER_HOST` names, no shared test service, published ports on loopback only.
   */
  referenceHost?: boolean;
  /** The deployment's env file (e.g. Compose `.env`), whose isolation Engine the run refuses. */
  prodEnv?: Record<string, string>;
  /**
   * How strictly the dedicated Engine must be free before the run: `strict` (no container at all,
   * empty state directory; the first run on a reference host) or `running` (no running container).
   */
  engineCheck?: "strict" | "running";
  /** A capacity ramp step (plan 2.7a): the org's members, its heavy principals and the phases. */
  step?: {
    members: number;
    heavyPrincipals: number;
    schedule: StepSchedule;
    observeModelPool?: boolean;
    /** Cold-grant samples a window needs before its cold p99 is judged (else no data). */
    minColdSamples?: number;
    /** Isolated warm member samples a window needs for its warm p99 (default 1000). */
    minWarmSamples?: number;
  };
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Test seam for short smokes that must complete cold startup before their timed windows. */
  beforeDrive?: (arm: Arm, infra: Infra) => Promise<ChannelProbe[]>;
  /**
   * The calibration taken before a capacity run's first step, reused by its later steps (#1519):
   * a run without one calibrates before its first arm.
   */
  calibration?: Calibration;
  /**
   * Harness self-tests only (`selfTestScale()`): the share of each calibration rule's sample
   * count (`startCalibrationProbe`'s `sampleScale`) and of the leak check's wait. The run's
   * expectations are then no data, its latency rows never judged. A reference-host run and a scale
   * round refuse it, and so does any value not made by `selfTestScale()`.
   */
  selfTest?: SelfTestScale;
  /** The first step's control member warm p95 per window, the base of the control rise. */
  firstControlP95?: Partial<Record<ExpectationWindowName, number | null>>;
  /** Progress lines. */
  log?: (line: string) => void;
}

type WindowArms = Partial<Record<ArmKind, { steady: ArmReport; burst: ArmReport }>>;

function projectWindow(arm: ArmReport, phase: Phase, offer: OfferedLoad) {
  const [plan] = arm.channel.windows;
  if (arm.channel.windows.length !== 1 || plan?.phase !== phase)
    throw new Error("Missing scale400 channel window");
  const { digest, scheduled, issued, accepted, completed, eventual, failed } = plan;
  const { modelStreams, toolInvocationsPerSecond, inboundEventsPerSecond } = offer;
  const counts = ({ calls, failures, warm }: ArmReport["workloads"]["connector"]) => ({
    calls,
    failures,
    warm: warm.count,
  });
  const { connector, model, channel } = arm.workloads;
  return {
    offered: { modelStreams, toolInvocationsPerSecond, inboundEventsPerSecond },
    durationMs: Date.parse(arm.window.end) - Date.parse(arm.window.start),
    workloads: {
      connector: { ...counts(connector), cold: connector.cold.count },
      model: counts(model),
      channel: counts(channel),
    },
    fenced: arm.samples.fenced,
    model: {
      firstDelta: arm.model.firstDelta.count,
      rateCount: arm.model.deltasPerSecond.count,
      meanRate: arm.model.deltasPerSecond.mean,
    },
    channel: { digest, scheduled, issued, accepted, completed, eventual, failed },
  };
}

// Use the classified reports judged by judgeWindow. Both arms run the same burst schedule.
export function projectScale400(arms: WindowArms, offers: Record<ArmKind | "burst", OfferedLoad>) {
  const project = (kind: ArmKind) => {
    const arm = arms[kind];
    if (!arm) throw new Error("Missing scale400 arm");
    return {
      steady: projectWindow(arm.steady, "steady-a", offers[kind]),
      burst: projectWindow(arm.burst, "steady-b", offers.burst),
    };
  };
  return {
    version: "scale400-v1" as const,
    control: project("control"),
    isolated: project("isolated"),
  };
}

export interface RunResult {
  evidence?: ReturnType<typeof projectScale400>;
  report: IsolationLoadReport;
  /** The calibration before the run, for the later steps of a capacity run. */
  calibration?: Calibration;
  /** The control member warm p95 per window, for the later steps' control rise. */
  controlP95?: Partial<Record<ExpectationWindowName, number | null>>;
  /** Set when the harness itself failed to produce data: the CLI exits non-zero. */
  broken?: string;
}

/**
 * The runner implemented here: one deployment of one org on one replica count, no scenarios. A
 * ramp profile runs through `runCapacity`, which calls this runner once per step.
 */
export function assertRunnable(profile: IsolationLoadProfile): void {
  const deployment = profile.deployments[0];
  if (profile.ramp !== undefined) {
    throw new Error(`The ${profile.name} profile is a ramp: run it with runCapacity`);
  }
  if (
    profile.replicas.length !== 1 ||
    profile.deployments.length !== 1 ||
    deployment?.orgs.length !== 1 ||
    profile.scenarios.rollingUpgrade ||
    profile.scenarios.revisionCutover
  ) {
    throw new Error(
      `The ${profile.name} profile is not implemented: this runner drives one org on one replica count without a rolling upgrade or revision cutover`,
    );
  }
}

const NOTES = [
  "Queue time, saturation (lanes by state, lane utilization), lane starts, cold waits and rejections by reason come from the isolated host's own §7 metrics (`capybara.isolation.*`, plan task 1.2c), read in each replica through an in-memory OpenTelemetry reader over the steady window and summed over the arm. Histogram percentiles are bucket upper bounds.",
  "Added overhead stays a harness measurement, because it compares the two arms: latency is monotonic time from the replica accepting the request to the registered handler settling. The driver timestamps IPC send and receive for phase/fence classification and round-trip diagnostics. Dispatch uses the fixture entry stamp on the same host. First delta uses replica acceptance and consumer delivery on the replica clock. Kernel admission and transport are measured from replica acceptance, outside driver IPC.",
  "Inbound queue + IPC takes the p95 of driver round trip minus replica latency for paired successful warm member connector calls. It includes queues outside the replica handler and IPC in both directions.",
  "Both arms use the reported capacity. The harness selects standard lanes explicitly unless overridden to keep the original standard-lane comparison reproducible.",
  "Isolation is forced through test config only: the isolated arm declares the packed fixture archives in `extensions` without fixture trust and with `extensionHost.isolation` set; the control arm loads the same fixture sources in process. The capability catalog is untouched.",
  "Both model arms resolve isolation-load-model through ProviderRegistry and prepareModelStream. The replica checks placement and counts logical deltas through verified EOF. Both channel arms use channel@1 connect/onEvent, send and update. Channel dispatch includes fake-platform injection through callback entry. Delivery ends after the last edit. Only the connector uses a tool.",
  "Both model arms read the same paced SSE endpoint through ctx.net. The isolated model archive is pinned to its exact SHA-512 through the kernel test seam.",
  "Cold-grant probes are bursts of concurrent connector calls right after fencing the replica's cached grants for the org (the catalog-hint path), spread over the steady window. Background calls on that replica during a fence are kept out of the warm figures.",
  "Each Node process measures its own CPU and event-loop delay at its local phase boundaries. Kernel resources summarize the replica processes. Driver, shared fake upstream, guard, and isolated sandboxes are outside that kernel total. Replica RSS peak is the sum of individual peaks.",
  "Misses are advisory (ruled 2026-12-04): the run fails only when the harness cannot produce data.",
];

function hostInfo(): IsolationLoadReport["host"] {
  return {
    platform: platform(),
    arch: arch(),
    node: process.version,
    cpus: cpus().length,
    memoryBytes: totalmem(),
  };
}

async function writeReport(outDir: string, report: IsolationLoadReport): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(outDir, "report.md"), renderMarkdown(report));
}

function skippedReport(
  profile: IsolationLoadProfile,
  startedAt: Date,
  reason: string,
): IsolationLoadReport {
  return {
    harness: "isolation-load",
    version: 1,
    profile: profile.name,
    status: "skipped",
    skipReason: reason,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    host: hostInfo(),
    isolation: { available: false, reason },
    arms: {},
    revocation: { status: "skipped", reason },
    budgets: evaluateBudgets({
      profile: profile.name,
      tokensPerSecond: profile.load.model.tokensPerSecond,
      budgets: profile.budgets,
      revocation: { status: "skipped", reason },
      skipReason: reason,
    }),
    notes: [],
  };
}

const SANDBOX_FILTER = encodeURIComponent(
  JSON.stringify({ label: ["com.capybara.extension-sandbox=1"] }),
);
const NOT_MEASURED: LeakMetrics = {
  kernelHeapAfterGcBytes: null,
  kernelHandles: null,
  lanes: null,
  pgBackends: null,
};

/**
 * The leak check's resources (#1519): the lanes and PostgreSQL backends, and every replica's heap
 * after a full GC and open handles, summed. The forced GC may run only before measurement starts
 * (#1519 ruling): a window that opens while another is measured passes `kernel`, the reading
 * taken before the first window, instead of forcing another.
 */
/** Running sandbox containers on the isolation Engine; null when the Engine cannot be read. */
async function countLanes(engineSocket: string): Promise<number | null> {
  return engineGet(engineSocket, `/containers/json?filters=${SANDBOX_FILTER}`).then(
    (answer) => (answer.status === 200 ? (JSON.parse(answer.body) as unknown[]).length : null),
    () => null,
  );
}

/**
 * The lane start rows of a step window from the raw lane start samples (coordinator ruling on the
 * 4.3a gate round): the `lane_start_seconds` histogram only gives a bucket bound. The raw samples
 * must be the histogram's starts, one for one; a different count invalidates the rows.
 */
export function withRawLaneStarts(
  budgets: BudgetResult[],
  samples: readonly number[] | undefined,
  histogramStarts: number | undefined,
): BudgetResult[] {
  return budgets.map((budget) => {
    if (budget.id !== "lane-start-p95" && budget.id !== "lane-start-p99") return budget;
    if (budget.status === "SKIPPED" || budget.status === "invalid: lane start count mismatch")
      return budget;
    if (samples === undefined) return budget;
    if (histogramStarts === undefined || samples.length !== histogramStarts)
      return {
        ...budget,
        value: null,
        status: "invalid: lane start count mismatch" as const,
        note: `${histogramStarts ?? "n/a"} starts, ${samples.length} raw lane start samples`,
      };
    if (samples.length === 0) return budget;
    const sorted = [...samples].sort((a, b) => a - b);
    const value = percentile(sorted, budget.id === "lane-start-p95" ? 95 : 99);
    const limit = Number.parseFloat(budget.target.replace(/^<=\s*/, ""));
    return {
      ...budget,
      value: value === null ? null : Math.round(value * 1000) / 1000,
      status: value !== null && value <= limit ? ("PASS" as const) : ("MISS" as const),
      note: `raw lane start samples (N=${samples.length}), admission to initialize`,
    };
  });
}

async function leakMetrics(
  arm: Arm,
  engineSocket: string,
  adminUrl: string,
  kernel?: Pick<LeakMetrics, "kernelHeapAfterGcBytes" | "kernelHandles">,
): Promise<LeakMetrics> {
  const lanes = await countLanes(engineSocket);
  const resources = kernel ? null : await arm.kernelResources().catch(() => null);
  const client = new pg.Client({ connectionString: adminUrl });
  let pgBackends: number | null = null;
  try {
    await client.connect();
    const result = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1",
      [arm.database],
    );
    pgBackends = result.rows[0]?.n ?? null;
  } catch {
    pgBackends = null;
  } finally {
    await client.end().catch(() => {});
  }
  return {
    ...NOT_MEASURED,
    kernelHeapAfterGcBytes: kernel
      ? kernel.kernelHeapAfterGcBytes
      : (resources?.heapAfterGcBytes ?? null),
    kernelHandles: kernel ? kernel.kernelHandles : (resources?.handles ?? null),
    lanes,
    pgBackends,
  };
}

async function readPressure(): Promise<{ at: number; totalUs: number } | null> {
  const pressure = await readCpuPressure("/proc/pressure/cpu");
  return pressure?.someUs == null ? null : { at: Date.now(), totalUs: pressure.someUs };
}

/** Refuses a reference-host run on a host that is not set up as one. */
async function assertReferenceHost(
  env: NodeJS.ProcessEnv,
  engineSocket: string | undefined,
): Promise<void> {
  const problem = await referenceHostProblem(env, engineSocket);
  if (problem) throw new Error(`Refusing to run on a reference host: ${problem}`);
  const daemons = await referenceDaemonsProblem(env, engineSocket);
  if (daemons) throw new Error(`Refusing to run on a reference host: ${daemons}`);
  // The kernel under test runs in the production slice layout (#1519).
  const placement = cgroupPlacementProblem(await readCgroupPlacement());
  if (placement) throw new Error(`Refusing to run on a reference host: ${placement}`);
  // The start-slot helpers fall back to a shared Redis only without this.
  process.env.CAPYBARA_TEST_NO_SHARED = "1";
}

export interface RevocationStepOptions {
  profile: IsolationLoadProfile;
  outDir: string;
  capacity?: CapacityConfig;
  referenceHost?: boolean;
  prodEnv?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
}

/**
 * A `capacity` round's revocation step (coordinator ruling on the 4.3a gate round, 2026-12-19):
 * the capacity profile runs one replica, and the sibling-replica revocation gate needs two. This
 * starts the stack and an isolated arm with {@link RULES.revocationReplicas} replicas on the same
 * host, without load, and runs the same check as a two-replica run (revoke on one, the refusal on
 * the other within the epoch). Skipped only where the isolated arm cannot run at all, which a
 * formal round judges as a failed gate.
 */
export async function runRevocationStep(options: RevocationStepOptions): Promise<RevocationResult> {
  const log = options.log ?? (() => {});
  const probe = await probeIsolationProfile(options.env, options.platform);
  if (!probe.ok) return { status: "skipped", reason: probe.reason };
  const problem = await productionProblem(probe.profile, {
    ...(options.env && { env: options.env }),
    ...(options.prodEnv && { prodEnv: options.prodEnv }),
    strict: false,
  });
  if (problem) throw new Error(`Refusing to run: ${problem}`);
  if (options.referenceHost)
    await assertReferenceHost(options.env ?? process.env, probe.profile.engineSocket);
  const docker = dockerUnavailable();
  if (docker) return { status: "skipped", reason: docker };
  await mkdir(options.outDir, { recursive: true });
  log("Revocation step: the stack and an isolated arm with two replicas");
  const infra = await startInfra({ workDir: options.outDir, isolation: probe.profile });
  const failure: Failure = { failed: false };
  try {
    if (options.referenceHost) {
      const exposed = publishedBeyondLoopback([]);
      if (exposed.length > 0)
        throw new Error(`Refusing to run on a reference host: ${exposed.join("; ")}`);
    }
    const arm = await startArm({
      kind: "isolated",
      replicas: RULES.revocationReplicas,
      infra,
      workDir: options.outDir,
      capacity: { laneClass: "standard", ...options.capacity },
    });
    const armFailure: Failure = { failed: false };
    try {
      const databaseUrl = new URL(infra.pgAdminUrl);
      databaseUrl.pathname = `/${arm.database}`;
      log("Checking revocation on the sibling replica");
      const result = await checkSiblingRevocation({
        arm,
        databaseUrl: databaseUrl.toString(),
        deadlineMs: 3 * options.profile.budgets.revocationMs,
        probe: async (replica) => {
          const call = await arm.call(
            replica,
            "connector",
            { url: upstreamUrls(infra, arm.kind).mcp, key: "revocation" },
            "revocation-probe",
          );
          if (!call.ok) throw Object.assign(new Error(call.error.message), call.error);
        },
      });
      await writeFile(
        join(options.outDir, "revocation.json"),
        `${JSON.stringify(result, null, 2)}\n`,
      );
      return result;
    } catch (error) {
      noteFailure(armFailure, "The revocation arm", error);
      throw error;
    } finally {
      await closeAfter(armFailure, "The revocation arm", () => arm.close());
    }
  } catch (error) {
    noteFailure(failure, "The revocation step", error);
    throw error;
  } finally {
    await closeAfter(failure, "The revocation step", () => infra.stop());
  }
}

/**
 * Runs a profile: the in-process control arm, then (with the isolation profile) the isolated arm
 * on fresh replicas with the same schedule, then the report. Without Docker or, unless
 * `controlOnly`, without the isolation profile it returns a skipped report with the reason.
 */
export async function runIsolationLoad(options: RunOptions): Promise<RunResult> {
  const log = options.log ?? (() => {});
  // first, before anything starts: a formal run never takes the self-test scale
  const selfTest = selfTestScaleOf(options.selfTest);
  if (selfTest !== undefined && (options.referenceHost || options.scale))
    throw new Error(
      `Refusing to run: a self-test scale is not for a ${options.referenceHost ? "reference-host run" : "scale round"}`,
    );
  if (options.step && options.fairnessMix)
    throw new Error("A ramp step cannot also be a fairness run");
  const startedAt = new Date();
  const source = sourceRevision();
  assertRunnable(options.profile);
  const profile = defineProfile({
    ...options.profile,
    durationMs: options.durationMs ?? options.profile.durationMs,
    warmupMs: options.warmupMs ?? options.profile.warmupMs,
    load: {
      ...options.profile.load,
      cold: {
        ...options.profile.load.cold,
        bursts: options.coldBursts ?? options.profile.load.cold.bursts,
      },
    },
  });
  const profileOrg = profile.deployments[0]?.orgs[0];
  const org =
    profileOrg && options.step
      ? {
          ...profileOrg,
          members: options.step.members,
          heavyPrincipals: options.step.heavyPrincipals,
        }
      : profileOrg;
  const replicas = profile.replicas[0];
  if (!org || replicas === undefined) throw new Error("The profile names no org or replica count");
  const seed = options.seed ?? 1;
  const capacity: CapacityConfig = { laneClass: "standard", ...options.capacity };

  let isolation: IsolationProfile | undefined;
  let isolationReason: string | undefined;
  if (options.controlOnly) {
    isolationReason = "control arm only (--control-only)";
  } else {
    const probe = await probeIsolationProfile(options.env, options.platform);
    if (!probe.ok) {
      const report = skippedReport(profile, startedAt, probe.reason);
      await writeReport(options.outDir, report);
      return { report };
    }
    isolation = probe.profile;
    const problem = await productionProblem(probe.profile, {
      ...(options.env && { env: options.env }),
      ...(options.prodEnv && { prodEnv: options.prodEnv }),
      strict: (options.engineCheck ?? (options.referenceHost ? "strict" : "running")) === "strict",
    });
    if (problem) throw new Error(`Refusing to run: ${problem}`);
  }
  if (options.referenceHost) {
    if (selfTest !== undefined)
      throw new Error("Refusing to run on a reference host: a scaled run is for self-tests");
    await assertReferenceHost(options.env ?? process.env, isolation?.engineSocket);
  }
  const docker = dockerUnavailable();
  if (docker) {
    const report = skippedReport(profile, startedAt, docker);
    await writeReport(options.outDir, report);
    return { report };
  }

  log(
    `Starting PostgreSQL, Valkey and the fake servers${isolation ? ", the guard and HAProxy" : ""}`,
  );
  const infra: Infra = await startInfra({
    workDir: options.outDir,
    shared: options.scale?.services,
    isolation,
    splitHeavyUpstream: options.splitHeavyUpstream,
    diagnostics: options.diagnostics || options.spans,
    // every step with expectations traces a sub-window for T_c and the tails (ruling on #2287);
    // a diagnostics run traces every isolated call instead, and a fairness run judges no E
    tracedWindow:
      isolation !== undefined && !(options.diagnostics || options.spans) && !options.fairnessMix,
    spans: options.spans,
  });
  if (options.referenceHost) {
    // Scale: host 1's two services on its private address, exactly; nothing else beyond loopback.
    const exposed = publishedBeyondLoopback(options.scale?.services.published ?? []);
    if (exposed.length > 0) {
      await infra.stop();
      throw new Error(
        `Refusing to run on a reference host: test containers publish beyond loopback (${exposed.join("; ")}); start their dockerd with --ip 127.0.0.1`,
      );
    }
  }
  const disconnected = options.scale?.peer.disconnected.signal;
  const cancel = () => infra.processes.cancel();
  disconnected?.addEventListener("abort", cancel, { once: true });
  if (disconnected?.aborted) cancel();
  const services = await describeServices(infra.pgAdminUrl, infra.redisUrl);
  const arms: Partial<Record<ArmKind, ArmReport>> = {};
  const modelPoolWindows: IsolationLoadReport["modelPoolWindows"] =
    options.step?.observeModelPool && options.step.members === 500 && options.step.schedule.burst
      ? {}
      : undefined;
  // A ramp step judges the steady and the burst window separately (plan 2.7a).
  const windowArms: WindowArms = {};
  const runFailure: Failure = { failed: false };
  let revocation: RevocationResult = {
    status: "skipped",
    reason: isolationReason ?? "the isolated arm did not run",
  };
  // Hardware-derived expectations (#1519): the calibration probe, the loaded chain samples per
  // arm and window, the control arm's CPU pressure and the leak check's resources.
  const mode = options.referenceHost ? "formal" : "ci";
  const burstWindows = Boolean(options.step?.schedule.burst);
  const expectationWindows: ExpectationWindowName[] = burstWindows ? ["steady", "burst"] : ["run"];
  const windowMs = (window: ExpectationWindowName) =>
    window === "steady"
      ? (options.step?.schedule.steadyMs ?? profile.durationMs)
      : window === "burst"
        ? (options.step?.schedule.burst?.durationMs ?? profile.durationMs)
        : profile.durationMs;
  let probe: CalibrationProbe | undefined;
  let before: Calibration | undefined = options.calibration;
  let after: Calibration | undefined;
  const chainSamples: Record<ArmKind, Partial<Record<ExpectationWindowName, LoadedSample[]>>> = {
    control: {},
    isolated: {},
  };
  const windowSamples: Record<ArmKind, Partial<Record<ExpectationWindowName, Sample[]>>> = {
    control: {},
    isolated: {},
  };
  const pressure: Partial<
    Record<
      ExpectationWindowName,
      { start: { at: number; totalUs: number } | null; end: { at: number; totalUs: number } | null }
    >
  > = {};
  const leakStart: Partial<Record<ExpectationWindowName, LeakMetrics>> = {};
  let leakAfter: LeakMetrics | undefined;
  const laneRise: Partial<Record<ExpectationWindowName, LaneRise>> = {};
  const laneStartSamples: Partial<Record<"steady" | "burst", number[]>> = {};
  // the traced sub-window's samples per arm (T_c and the tails) and its bounds (ruling on #2287)
  const tracedSamples: Partial<Record<ArmKind, Sample[]>> = {};
  const tracedWindows: Partial<Record<ArmKind, TracedWindowResult>> = {};
  // every observed idle reap of the isolated arm: the lane stop check
  let laneStops: LaneStop[] = [];
  // every replica's diagnostics subscriber that threw, both arms (#2287 review)
  const subscriberFaults: string[] = [];
  const sealed: Partial<Record<ExpectationWindowName, SealedExpectations>> = {};
  let calibrationFailure: string | undefined;
  try {
    if (isolation) {
      log("Calibrating the run host (hardware-derived expectations)");
      try {
        const stack = infra.isolation;
        if (!stack) throw new Error("The isolation stack is not up");
        probe = await startCalibrationProbe({
          outDir: options.outDir,
          engineSocket: isolation.engineSocket,
          engineUrl: stack.engineUrl,
          stagingDir: stack.socketDir,
          image: isolation.image,
          pgUrl: infra.pgAdminUrl,
          ...(options.referenceHost && { referenceHost: true }),
          ...(selfTest !== undefined && { sampleScale: selfTest }),
          log,
        });
        before ??= await probe.calibrate({ laneStart: true });
        await writeFile(join(options.outDir, "calibration-before.json"), JSON.stringify(before));
      } catch (error) {
        // The calibration failed: the latency rows are no data, judged a miss; the run goes on
        // for its other gates.
        calibrationFailure = error instanceof Error ? error.message : String(error);
        log(`The calibration failed: ${calibrationFailure}`);
        await probe?.close().catch(() => {});
        probe = undefined;
        before = undefined;
      }
    }
    const runArm = async (kind: ArmKind) => {
      log(`Starting the ${kind} arm (${replicas} replicas)`);
      const arm: Arm = await startArm({
        kind,
        scale: options.scale,
        replicas,
        infra,
        workDir: options.outDir,
        capacity,
        ...(options.stall && { stallDirectory: join(options.outDir, "stall") }),
      });
      const failure: Failure = { failed: false };
      try {
        const channelProbes = await options.beforeDrive?.(arm, infra);
        const diagnosticPids = infra.diagnostics
          ? {
              driver: process.pid,
              upstream: infra.upstream.pid,
              ...(infra.heavyUpstream && { "heavy-upstream": infra.heavyUpstream.pid }),
              ...(infra.isolation?.guardPid !== undefined && { guard: infra.isolation.guardPid }),
              ...Object.fromEntries(
                arm.replicas.map(({ index, pid }) => [`replica ${index}`, pid]),
              ),
            }
          : undefined;
        const monitor = startMonitor({
          diagnosticPids,
          adminUrl: infra.pgAdminUrl,
          database: arm.database,
          engineSocket: kind === "isolated" ? isolation?.engineSocket : undefined,
          hostMetrics: kind === "isolated" ? { collect: arm.metrics } : undefined,
        });
        const meter = processMeter();
        const driver: ProcessReport = { role: "driver", pid: process.pid, phases: [] };
        const upstream: ProcessReport = { role: "upstream", pid: infra.upstream.pid, phases: [] };
        const heavyUpstream: ProcessReport | undefined = infra.heavyUpstream && {
          role: "heavy-upstream",
          pid: infra.heavyUpstream.pid,
          phases: [],
        };
        const replicaReports: ProcessReport[] = arm.replicas.map(({ index, pid }) => ({
          role: "replica",
          replica: index,
          pid,
          phases: [],
        }));
        let transition: Promise<void> | undefined;
        // One cumulative read at each transition. The middle read closes steady
        // and opens burst, so even a start between periodic ticks is counted once.
        const expected = modelPoolWindows && arm.replicas.map(({ index }) => index);
        const boundaries: Array<PoolCut & { points: MetricPoint[] }> = [];
        let openWindow: ExpectationWindowName | undefined;
        // The loaded chain probe runs during each window of both arms; only the control arm's
        // samples enter E, the isolated arm's are recorded for symmetry.
        const probeWindow = async (phase: Phase | null) => {
          if (!probe) return;
          if (
            openWindow !== undefined &&
            (phase === null || (phase === "steady-b" && burstWindows))
          ) {
            chainSamples[kind][openWindow] = await probe.stopLoaded();
            const reading = pressure[openWindow];
            if (kind === "control" && reading) reading.end = await readPressure();
            openWindow = undefined;
          }
          const opening =
            phase === "steady-a"
              ? expectationWindows[0]
              : phase === "steady-b" && burstWindows
                ? "burst"
                : undefined;
          if (!opening) return;
          if (kind === "control") pressure[opening] = { start: await readPressure(), end: null };
          else if (isolation) {
            // the burst window opens while the steady window is measured: no second forced GC
            const first = opening === "burst" ? (leakStart.steady ?? NOT_MEASURED) : undefined;
            leakStart[opening] = await leakMetrics(
              arm,
              isolation.engineSocket,
              infra.pgAdminUrl,
              first,
            );
          }
          await probe.startLoaded(windowMs(opening));
          openWindow = opening;
        };
        const onPhase = async (phase: Phase | null) => {
          await probeWindow(phase);
          if (phase === "steady-a" && options.scale) {
            await options.scale.sync(`steady-${kind}`);
            if (options.scale.soak && kind === "isolated") {
              transition = options.scale.roll(arm);
              void transition.catch(() => {});
            }
          }
          if (phase === "steady-b" && transition) await transition;
          if (
            (kind === "isolated" || expected) &&
            options.step?.schedule.burst &&
            phase !== "warmup"
          ) {
            const before = expected ? performance.now() : 0;
            const points = await arm.metrics();
            boundaries.push({ points, elapsedMs: expected ? performance.now() - before : 0 });
          }
          const local = meter.transition(phase);
          if (local) driver.phases.push(local);
          const [fake, children, heavyFake] = await Promise.all([
            infra.upstream.request("phase", { phase }),
            arm.phase(phase),
            infra.heavyUpstream?.request("phase", { phase }),
          ]);
          if (fake) upstream.phases.push(fake);
          if (heavyFake) heavyUpstream?.phases.push(heavyFake);
          children.forEach((sample, index) => {
            if (sample) replicaReports[index]?.phases.push(sample);
          });
        };
        const collectKernel = () =>
          replicaReports.reduce(
            (total, replica) => {
              const phases = replica.phases.filter((phase) => phase.phase !== "warmup");
              const elapsedMs = phases.reduce((sum, phase) => sum + phase.elapsedMs, 0);
              const cpu = phases.reduce((sum, phase) => sum + phase.cpu.user + phase.cpu.system, 0);
              total.cpuCores += elapsedMs > 0 ? cpu / elapsedMs / 1_000 : 0;
              total.rssPeakBytes += Math.max(0, ...phases.map((phase) => phase.rssPeakBytes));
              total.rssMeanBytes +=
                elapsedMs > 0
                  ? phases.reduce((sum, phase) => sum + phase.rssMeanBytes * phase.elapsedMs, 0) /
                    elapsedMs
                  : 0;
              return total;
            },
            { cpuCores: 0, rssPeakBytes: 0, rssMeanBytes: 0 },
          );
        log(`Driving the ${kind} arm for ${(profile.warmupMs + profile.durationMs) / 1000} s`);
        let driven: Awaited<ReturnType<typeof drive>>;
        let measured: Awaited<ReturnType<typeof monitor.stop>>;
        try {
          driven = await drive({
            arm,
            infra,
            profile,
            members: org.members,
            heavyPrincipals: org.heavyPrincipals,
            seed,
            ...(options.heavyRate !== undefined && { heavyRate: options.heavyRate }),
            ...(options.fairnessMix && { fairnessMix: options.fairnessMix }),
            ...(options.step && { schedule: options.step.schedule }),
            ...(infra.tracedWindow &&
              probe && {
                tracedWindow: {
                  maxMs: RULES.tracedWindowMaxMs * (selfTest ?? 1),
                  enough: tracedEnough,
                },
              }),
            onPhase,
          });
        } finally {
          meter.close();
          measured = await monitor.stop(collectKernel());
        }
        const loadStoppedAt = performance.now();
        infra.processes.signal.throwIfAborted();
        if (probe && kind === "isolated" && isolation) {
          // The leak check reads the resources again 30 s after the burst ends (#1519).
          const leakDelayMs = RULES.leakDelayMs * (selfTest ?? 1);
          log(`Leak check in ${leakDelayMs / 1000} s`);
          await delay(leakDelayMs);
          leakAfter = await leakMetrics(arm, isolation.engineSocket, infra.pgAdminUrl);
        }
        if (kind === "isolated") {
          // Every lane start with its reason and the phase it completed in (#1519): the lane start
          // rows' raw samples and the leak check's pressure starts.
          const starts = await arm.laneStarts();
          laneStartSamples.steady = starts
            .filter((s) => s.phase === "steady-a")
            .map((s) => s.milliseconds);
          laneStartSamples.burst = starts
            .filter((s) => s.phase === "steady-b")
            .map((s) => s.milliseconds);
          if (probe && isolation && leakAfter) {
            const phases: Record<ExpectationWindowName, readonly (Phase | null)[]> = {
              run: ["steady-a", "steady-b"],
              steady: ["steady-a", "steady-b"],
              burst: ["steady-b"],
            };
            const risen = expectationWindows.filter((window) => {
              const a = leakStart[window]?.lanes;
              const b = leakAfter?.lanes;
              return a != null && b != null && b > a * (1 + RULES.leakRise);
            });
            if (risen.length > 0) {
              // A lane-count rise is no leak when the extra lanes are pressure starts that the idle
              // reaper stops in time (coordinator ruling on the 4.3a gate round): wait for the
              // count to come back, bounded by the idle reap interval after the load stopped.
              const idleReapMs = resolveCapacity(capacity).idleReapMs;
              const baseline = Math.min(...risen.map((window) => leakStart[window]?.lanes ?? 0));
              const deadline = loadStoppedAt + laneReapWaitMs(idleReapMs, selfTest);
              log(
                `Lanes rose: waiting up to ${Math.round((deadline - performance.now()) / 1000)} s for the idle reap`,
              );
              let lanes = await countLanes(isolation.engineSocket);
              while ((lanes === null || lanes > baseline) && performance.now() < deadline) {
                await delay(1_000);
                lanes = await countLanes(isolation.engineSocket);
              }
              const reaped = { lanes, afterMs: performance.now() - loadStoppedAt };
              for (const window of risen)
                laneRise[window] = {
                  pressureStarts: starts.filter(
                    (s) => s.reason === "pressure" && phases[window].includes(s.phase),
                  ).length,
                  reaped,
                  idleReapMs,
                };
            }
          }
          // every idle reap the replicas observed, for the step's lane stop check (ruling on #2287)
          laneStops = (await arm.laneStops()).map(({ reapedAt, goneAt }) => ({ reapedAt, goneAt }));
        }
        // a subscriber records its error instead of throwing: its traces are incomplete
        for (const fault of await arm.subscriberFaults())
          subscriberFaults.push(
            `${kind} replica ${fault.replica} ${fault.subscriber} threw ${fault.count}x: ${fault.message}`,
          );
        // The persisted offer describes control. Validate the other arm independently too.
        if (options.fairnessMix) {
          const expected = mixLoad(org.members, options.fairnessMix).steady;
          const actual = driven.offered;
          if (
            actual.modelStreams !== expected.modelStreams ||
            actual.inboundEventsPerSecond !== expected.inboundEventsPerSecond ||
            actual.toolInvocationsPerSecond !== expected.toolInvocationsPerSecond
          )
            throw new Error(`Invalid ${kind} fairness offer`);
        }
        if (channelProbes) driven.channelProbes = channelProbes;
        driven.pgAcquires = await arm.pgAcquires();
        if (infra.spans && kind === "isolated")
          await writeFile(
            join(options.outDir, "pg-acquires.json"),
            JSON.stringify(driven.pgAcquires),
          );
        // #1519: RPC frame stages per replica and phase, beside the per-call kernel traces.
        if (infra.diagnostics && kind === "isolated")
          await writeFile(
            join(options.outDir, "rpc-frames.json"),
            JSON.stringify(await arm.rpcFrames()),
          );
        const samples = classify(driven);
        if (driven.tracedWindow) {
          tracedWindows[kind] = driven.tracedWindow;
          tracedSamples[kind] = samples.filter((sample) => sample.traced);
        }
        for (const window of expectationWindows)
          windowSamples[kind][window] = samples.filter((sample) =>
            window === "steady"
              ? sample.phase === "steady-a"
              : window === "burst"
                ? sample.phase === "steady-b"
                : sample.phase === "steady-a" || sample.phase === "steady-b",
          );
        let upstreamDropped: number | undefined;
        let diagnostics: Pick<ArmReport, "serviceProbes" | "resourceDiagnostics"> = {};
        if (infra.diagnostics) {
          const [shared, heavy, probes] = await Promise.all([
            infra.upstream.request("upstreamObservations", undefined),
            infra.heavyUpstream?.request("upstreamObservations", undefined),
            arm.serviceProbes(),
          ]);
          const traffic: McpTraffic[] = [
            ...shared.visits.map((visit) => ({ ...visit, role: "upstream" as const })),
            ...(heavy?.visits ?? []).map((visit) => ({
              ...visit,
              role: "heavy-upstream" as const,
            })),
          ];
          upstreamDropped = shared.dropped + (heavy?.dropped ?? 0);
          joinMcpTraffic(samples, traffic, upstreamDropped);
          const lanePressure =
            measured.laneCpu?.flatMap(({ laneId, at, diagnostics: values }) =>
              values ? [{ laneId, at, ...values }] : [],
            ) ?? [];
          diagnostics = {
            serviceProbes: summarizeServiceProbes(probes),
            resourceDiagnostics: summarizeResources(
              measured.diagnostics ?? [],
              lanePressure,
              driver.phases,
              Object.keys(diagnosticPids ?? {}),
            ),
          };
          await writeFile(
            join(options.outDir, `resources-${kind}.json`),
            JSON.stringify({
              snapshots: measured.diagnostics,
              lanePressure,
              probes,
            }),
          );
          await writeFile(
            join(options.outDir, `upstream-${kind}.jsonl`),
            traffic.map((visit) => JSON.stringify(visit)).join("\n"),
          );
        } else if (infra.tracedWindow) {
          // the traced calls' upstream time, for the net handler's T_c
          const [shared, heavy] = await Promise.all([
            infra.upstream.request("upstreamObservations", undefined),
            infra.heavyUpstream?.request("upstreamObservations", undefined),
          ]);
          const traffic: McpTraffic[] = [
            ...shared.visits.map((visit) => ({ ...visit, role: "upstream" as const })),
            ...(heavy?.visits ?? []).map((visit) => ({
              ...visit,
              role: "heavy-upstream" as const,
            })),
          ];
          joinMcpTraffic(samples, traffic, shared.dropped + (heavy?.dropped ?? 0));
        }
        if (kind === "isolated" && capacity.laneClass === "auto") {
          const manifest = {
            requested: capacity.laneClass,
            observedByPlugin: observedServingClasses(measured.host),
          };
          await writeFile(
            join(options.outDir, "lane-manifest.json"),
            JSON.stringify(manifest, null, 2),
          );
        }
        // Raw cgroup counters, so lane CPU can be recomputed over any interval from the artifact.
        if (measured.laneCpu?.length) {
          await writeFile(
            join(options.outDir, `lane-cpu-${kind}.jsonl`),
            measured.laneCpu
              .map(({ diagnostics: _pressure, ...counters }) => JSON.stringify(counters))
              .join("\n"),
          );
        }
        await writeFile(
          join(options.outDir, `samples-${kind}.jsonl`),
          samples.map((sample) => JSON.stringify(sample)).join("\n"),
        );
        if (options.step?.schedule.burst) {
          // Each window's own time bounds, so its host metrics (rejections, cold waits, lane
          // starts) are that window's, not the whole step's (2.7a review L1).
          const burstAt = driven.heavyStartedAt ?? driven.window.end;
          const [a, b, c] = boundaries;
          if (kind === "isolated" || expected) {
            if (!a || !b || !c) throw new Error("Missing ramp metric boundary");
            if (modelPoolWindows && expected) {
              const cuts = [a, b, c] as const;
              modelPoolWindows[kind] = {
                ...reduceModelPool(expected, cuts),
                ...(kind === "isolated" && {
                  callbackCoverage: callbackCoverage(expected, cuts, WORKLOADS.model.plugin),
                }),
              };
            }
          }
          const [start, shared, end] = boundaries.map(({ points }) => points);
          windowArms[kind] = {
            steady: armReport(
              kind,
              replicas,
              { ...driven, window: { start: driven.window.start, end: burstAt } },
              samples.filter((sample) => sample.phase === "steady-a"),
              measured,
              undefined,
              start && shared ? { start, end: shared } : undefined,
            ),
            burst: armReport(
              kind,
              replicas,
              { ...driven, window: { start: burstAt, end: driven.window.end } },
              samples.filter((sample) => sample.phase === "steady-b"),
              measured,
              undefined,
              shared && end ? { start: shared, end } : undefined,
            ),
          };
        }
        arms[kind] = {
          ...armReport(kind, replicas, driven, samples, measured, profile.name),
          ...(upstreamDropped !== undefined && { upstreamDropped }),
          ...(driven.offered.heavyRate && { heavyRate: driven.offered.heavyRate }),
          ...diagnostics,
          processes: [
            driver,
            upstream,
            ...(heavyUpstream ? [heavyUpstream] : []),
            ...replicaReports,
          ],
        };
        if (kind === "isolated" && options.stall) {
          // The replica wrote its files when the heavy phase ended; its log holds trace-gc-nvp.
          const heavyCalls = samples.filter(
            (s) => s.ok && s.principal === "heavy" && s.replica === 0 && s.phase === "steady-b",
          ).length;
          await writeStallReport(options.outDir, heavyCalls);
        }
        if (options.scale) await options.scale.sync(`drained-${kind}`);
        if (kind === "isolated" && options.scale?.soak) {
          await options.scale.authority(arm, infra);
        } else if (kind === "isolated") {
          log("Checking revocation on the sibling replica");
          const databaseUrl = new URL(infra.pgAdminUrl);
          databaseUrl.pathname = `/${arm.database}`;
          revocation = await checkSiblingRevocation({
            arm,
            databaseUrl: databaseUrl.toString(),
            deadlineMs: 3 * profile.budgets.revocationMs,
            probe: async (replica) => {
              const result = await arm.call(
                replica,
                "connector",
                { url: upstreamUrls(infra, arm.kind).mcp, key: "revocation" },
                "revocation-probe",
              );
              if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
            },
          });
        }
        infra.processes.signal.throwIfAborted();
        return driven.offered;
      } catch (error) {
        noteFailure(failure, `The ${kind} arm`, error);
        throw error;
      } finally {
        await closeAfter(failure, `The ${kind} arm`, () => arm.close());
      }
    };

    const offered = await runArm("control");
    if (probe && before) {
      // E and its inputs are written, with their SHA-256, before the isolated arm starts.
      const calibration = before;
      const calibrationSha256 = sha256(canonicalJson(calibration));
      for (const window of expectationWindows) {
        const loaded = chainSamples.control[window] ?? [];
        sealed[window] = sealExpectations({
          window,
          writtenAt: new Date().toISOString(),
          rulesSha256: expectationRulesHash(),
          calibrationSha256,
          expectations: [
            ...CHAIN_KINDS.map((kind) =>
              computeExpectation(
                kind,
                loaded.filter((sample) => sample.kind === kind).map((sample) => sample.ms),
                calibration.path,
              ),
            ),
            computeExpectation("lane-start", calibration.laneStart ?? [], calibration.path),
          ],
        });
      }
      await writeFile(
        join(options.outDir, "expectations.json"),
        `${JSON.stringify(Object.values(sealed), null, 2)}\n`,
      );
    }
    let isolatedOffer: OfferedLoad | undefined;
    if (isolation) {
      if (options.scale) {
        const target = new URL(infra.redisUrl);
        target.pathname = `/${Number(target.pathname.slice(1)) + 1}`;
        infra.redisUrl = target.href;
      } else await withRedis(infra.redisUrl, (redis) => redis.flushall());
      isolatedOffer = await runArm("isolated");
    }
    if (probe) {
      log("Recalibrating the run host");
      after = await probe.calibrate({ laneStart: false });
      await writeFile(join(options.outDir, "calibration-after.json"), JSON.stringify(after));
      await writeFile(join(options.outDir, "chain-samples.json"), JSON.stringify(chainSamples));
    }
    const controlP95: Partial<Record<ExpectationWindowName, number | null>> = {};
    for (const window of expectationWindows)
      controlP95[window] =
        (window === "run" ? arms.control : windowArms.control?.[window])?.workloads.connector.warm
          .p95 ?? null;
    let expectations: ExpectationReport | undefined;
    const judgedWindows: ExpectationWindow[] = [];
    // The reasons no variant can judge again make the run no data outright; a ratio above its pin
    // and a drifted path p50 are judged again with the other values, and void the run only when a
    // verdict flips (coordinator ruling on the 4.3a gate round, 2026-12-19).
    let variants: PathVariant[] = [];
    let hardReasons: string[] = [];
    let softReasons: string[] = [];
    const path = before ? pathStats(before.path) : {};
    const laneStop = laneStopCheck(laneStops);
    const traced = tracedWindows.isolated;
    const tracedIsolated = tracedSamples.isolated ?? [];
    // T_c and the tails' source: the sub-window, or the windows themselves (a diagnostics run);
    // the calls without the child's frame coding report are left out of both, and counted
    const tcSource = tracedSamples.isolated ?? windowSamples.isolated.run ?? [];
    const gaps = childCodingGaps(tcSource);
    const usableTraced = attributableSamples(tracedIsolated);
    const warmP95 = (samples: readonly Sample[]) =>
      summarize(kindSamples(samples, "warm").map((c) => c.ms)).p95;
    const tracedWindow = traced && {
      durationMs: traced.end - traced.start,
      complete: traced.complete,
      tails: Object.fromEntries(
        TAIL_KINDS.map((kind) => [
          kind,
          tailCount(kindSamples(usableTraced, kind).map((c) => c.ms)),
        ]),
      ) as Record<(typeof TAIL_KINDS)[number], number>,
      controlP95: warmP95(tracedSamples.control ?? []),
      verdictControlP95: warmP95(
        expectationWindows.flatMap((window) => windowSamples.control[window] ?? []),
      ),
    };
    if (before && after) {
      const beforeCheck = checkCalibration(before, mode);
      const afterCheck = checkCalibration(after, mode, { laneStart: false });
      const drift = recalibrationDrift(before, after);
      const aboveOnly = (reason: string) => /^path [a-z-]+: ratio above its pin$/.test(reason);
      const pinned = pinnedVariant(beforeCheck, path);
      const postRun = drift.ok ? undefined : postRunVariant(drift, path, after);
      variants = [pinned, postRun].filter((v): v is PathVariant => v !== undefined);
      const beyond = driftBeyondPath(drift);
      hardReasons = [
        ...(selfTest !== undefined
          ? [`a self-test run: calibration counts and the leak wait at ${selfTest}`]
          : []),
        ...beforeCheck.reasons.filter((reason) => !aboveOnly(reason)),
        ...(beyond.length > 0
          ? [`the recalibration after the run moved more than its pin (${beyond.join(", ")})`]
          : []),
        ...(subscriberFaults.length > 0
          ? [`a diagnostics subscriber threw: ${subscriberFaults.join("; ")}`]
          : []),
      ];
      softReasons = [
        ...beforeCheck.reasons.filter(aboveOnly),
        ...(postRun ? [`path p50 drifted over its pin: ${postRun.components.join(", ")}`] : []),
      ];
      expectations = {
        rulesSha256: expectationRulesHash(),
        mode,
        before: beforeCheck,
        after: afterCheck,
        drift,
        ...(variants.length > 0 && {
          variants: variants.map(({ name, components }) => ({ name, components })),
        }),
        usable: hardReasons.length === 0,
        reasons: hardReasons,
        windows: judgedWindows,
        ...(tracedWindow && { tracedWindow }),
        childCodingGaps: gaps,
        laneStop,
      };
    }
    const judgeExpectations = (
      window: ExpectationWindowName,
      budgets: BudgetResult[],
      calibration: { usable: boolean; reasons: string[] },
      record: boolean,
    ): { budgets: BudgetResult[]; flips: string[] } => {
      const seal = sealed[window];
      if (calibrationFailure !== undefined)
        return {
          budgets: budgets.map((budget) =>
            budget.status === "SKIPPED" || !LATENCY_ROWS.some((row) => row.id === budget.id)
              ? budget
              : {
                  ...budget,
                  status: "MISS" as const,
                  ...(budget.value === null && { nullPolicy: "expectation-no-data" as const }),
                  note: `no data: the calibration failed (${calibrationFailure})`,
                },
          ),
          flips: [],
        };
      if (!expectations || !seal || !before) return { budgets, flips: [] };
      const cpuPressure = averagePressure(
        pressure[window]?.start ?? null,
        pressure[window]?.end ?? null,
      );
      const judged = judgeExpectationWindow({
        budgets,
        reference: profile.budgets,
        window: {
          window,
          sealed: seal,
          isolatedChainSamples: chainSamples.isolated[window]?.length ?? 0,
          validity: windowValidity({
            controlP95: controlP95[window] ?? null,
            firstControlP95: options.firstControlP95?.[window] ?? controlP95[window] ?? null,
            cpuPressure,
            // a lane stop at or over the grace makes the step invalid, never silently leak-free:
            // it runs again (ruling on #2287)
            ...(!laneStop.ok && laneStop.maxMs !== null && { laneStopMs: laneStop.maxMs }),
          }),
          leak: leakCheck(
            leakStart[window] ?? NOT_MEASURED,
            leakAfter ?? NOT_MEASURED,
            laneRise[window],
          ),
        },
        calibration,
        isolatedSamples: windowSamples.isolated[window] ?? [],
        controlSamples: windowSamples.control[window] ?? [],
        ...(tracedSamples.isolated && { tracedSamples: tracedSamples.isolated }),
        path,
        variants,
      });
      if (record) judgedWindows.push(judged.window);
      return { budgets: judged.budgets, flips: judged.flips };
    };
    const overhead =
      arms.isolated && arms.control ? overheadOf(arms.isolated, arms.control) : undefined;
    const resolved = resolveCapacity(capacity);
    const windowBase = (window: "steady" | "burst") => {
      const isolatedWindow = windowArms.isolated?.[window];
      const controlWindow = windowArms.control?.[window];
      const budgets = evaluateBudgets({
        profile: profile.name,
        tokensPerSecond: profile.load.model.tokensPerSecond,
        budgets: profile.budgets,
        isolated: isolatedWindow,
        control: controlWindow,
        overhead:
          isolatedWindow && controlWindow ? overheadOf(isolatedWindow, controlWindow) : undefined,
        revocation: { status: "skipped", reason: "not part of a ramp step" },
        skipReason: isolationReason,
      });
      const judged = judgeWindow(budgets, {
        cold: isolatedWindow?.workloads.connector.cold.count ?? 0,
        minimum: options.step?.minColdSamples ?? COLD_P99_MIN_SAMPLES,
        warm: isolatedWindow?.workloads.connector.warm.count ?? 0,
        controlWarm: controlWindow?.workloads.connector.warm.count ?? 0,
        warmMinimum: options.step?.minWarmSamples ?? WARM_P99_MIN_SAMPLES,
        laneStarts: isolatedWindow?.host?.laneStarts.total,
        laneObservations: isolatedWindow?.host?.laneStarts.seconds.count,
      });
      return withRawLaneStarts(
        judged,
        laneStartSamples[window],
        isolatedWindow?.host?.laneStarts.total,
      );
    };
    const bases =
      windowArms.isolated && windowArms.control
        ? { steady: windowBase("steady"), burst: windowBase("burst") }
        : undefined;
    const fairnessChecks =
      arms.isolated && arms.control
        ? checkFairness(arms.isolated, arms.control, resolved.maxUnaryPerPrincipal)
        : undefined;
    const wholeRun = evaluateBudgets({
      profile: profile.name,
      ...(profile.correctnessOnly && { correctnessOnly: true }),
      tokensPerSecond: profile.load.model.tokensPerSecond,
      budgets: profile.budgets,
      isolated: arms.isolated,
      control: arms.control,
      overhead,
      revocation,
      skipReason: isolationReason,
    });
    // The judged windows: a ramp step judges its latency per window; any other run judges the
    // whole run (#1519).
    const judgedBases: Array<[ExpectationWindowName, BudgetResult[]]> = burstWindows
      ? bases
        ? [
            ["steady", bases.steady],
            ["burst", bases.burst],
          ]
        : []
      : profile.correctnessOnly
        ? []
        : [["run", wholeRun]];
    // First pass, only with a variant: does any verdict flip?
    const base = { usable: hardReasons.length === 0, reasons: hardReasons };
    const flips =
      variants.length > 0
        ? judgedBases.flatMap(
            ([window, budgets]) => judgeExpectations(window, budgets, base, false).flips,
          )
        : [];
    const calibration =
      flips.length > 0
        ? {
            usable: false,
            reasons: [...hardReasons, `a verdict flips (${softReasons.join("; ")})`],
          }
        : base;
    if (expectations) {
      expectations.usable = calibration.usable;
      expectations.reasons = calibration.reasons;
      if (variants.length > 0) expectations.flips = flips;
    }
    const final = new Map(
      judgedBases.map(([window, budgets]) => [
        window,
        judgeExpectations(window, budgets, calibration, true).budgets,
      ]),
    );
    const windows = bases
      ? { steady: final.get("steady") ?? bases.steady, burst: final.get("burst") ?? bases.burst }
      : undefined;
    const runBudgets =
      profile.correctnessOnly || burstWindows
        ? wholeRun.map((budget) =>
            burstWindows &&
            budget.status !== "SKIPPED" &&
            LATENCY_ROWS.some((row) => row.id === budget.id)
              ? {
                  ...budget,
                  status: "SKIPPED" as const,
                  note: "judged per window against the hardware-derived expectation",
                }
              : budget,
          )
        : (final.get("run") ?? wholeRun);
    const report: IsolationLoadReport = {
      harness: "isolation-load",
      version: 1,
      profile: profile.name,
      ...(profile.correctnessOnly && { correctnessOnly: true }),
      status: "completed",
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      host: hostInfo(),
      isolation: isolation
        ? { available: true, image: isolation.image }
        : { available: false, reason: isolationReason ?? "not configured" },
      load: {
        org: org.name,
        members: org.members,
        heavyPrincipals: org.heavyPrincipals,
        replicas,
        durationMs: profile.durationMs,
        warmupMs: profile.warmupMs,
        offered,
        ...(options.step?.schedule.burst && { burstOffered: options.step.schedule.burst.offered }),
        model: profile.load.model,
        channel: profile.load.channel,
        cold: profile.load.cold,
        seed,
      },
      capacity: { config: capacity, resolved },
      upstreamMode: infra.heavyUpstream ? "split" : "shared",
      diagnosticsEnabled: infra.diagnostics === true,
      source,
      arms,
      ...(fairnessChecks && { fairnessChecks }),
      ...(overhead && { overhead }),
      revocation,
      ...(modelPoolWindows && { modelPoolWindows }),
      ...(windows && {
        windows,
        callbackWindows: {
          steady: windowArms.isolated?.steady.host?.callbackPressure ?? null,
          burst: windowArms.isolated?.burst.host?.callbackPressure ?? null,
        },
      }),
      services,
      budgets: runBudgets,
      ...(expectations && { expectations }),
      ...(calibrationFailure !== undefined && { calibrationFailure }),
      notes: NOTES,
    };
    await writeReport(options.outDir, report);
    infra.processes.signal.throwIfAborted();
    const broken = brokenReason(report);
    const burst = options.step?.schedule.burst;
    const evidence =
      options.evidence === "scale400-v1" && isolatedOffer && burst
        ? projectScale400(windowArms, {
            control: offered,
            isolated: isolatedOffer,
            burst: burst.offered,
          })
        : undefined;
    return {
      report,
      ...(broken !== undefined && { broken }),
      ...(evidence && { evidence }),
      ...(before && { calibration: before }),
      controlP95,
    };
  } catch (error) {
    noteFailure(runFailure, "The run", error);
    throw error;
  } finally {
    await probe?.close().catch(() => {});
    disconnected?.removeEventListener("abort", cancel);
    await closeAfter(runFailure, "The run", () => infra.stop());
  }
}
