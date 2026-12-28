import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CAP_DECREASE, CAP_FLOOR, CAP_INCREASE, type CapacityConfig } from "@capybara-hq/kernel";
import { writeCapacityReport } from "./capacity-report.js";
import {
  type CgroupCounters,
  type CgroupPlacement,
  readCgroupCounters,
  readCgroupPlacement,
} from "./cgroup-placement.js";
import type { ChannelColdStart } from "./channel-windows.js";
import type { Sample } from "./driver.js";
import type { Calibration } from "./expectation.js";
import { describeHost, type ServiceDescription } from "./host.js";
import type { summarizePreflight } from "./kernel-trace.js";
import {
  MIX_NAMES,
  MIXES,
  type Mix,
  memberRating,
  mixLoad,
  type OfferedLoad,
} from "./load-model.js";
import { callbacksPerCall, type HeavyInFlight, heavyCalls, heavyInFlight } from "./observations.js";
import { defineProfile, type IsolationLoadProfile } from "./profile.js";
import { type RampConfig, runRamp, type StepVerdict } from "./ramp.js";
import {
  ISOLATED_CHANNEL_BACKLOG,
  ISOLATED_MODEL_FAILURE,
  type IsolationLoadReport,
  LANE_STOP,
  SATURATED,
  stepMisses,
} from "./report.js";
import type { RevocationResult } from "./revocation.js";
import {
  COLD_P99_MIN_SAMPLES,
  type ExpectationWindowName,
  type RevocationStepOptions,
  type RunOptions,
  type RunResult,
  runIsolationLoad,
  runRevocationStep,
  WARM_P99_MIN_SAMPLES,
} from "./run.js";

/** Planned resident memory per lane (capacity spec §4): `standard` and `stream` lanes. */
export const PLANNED_LANE_MIB = { standard: 80, stream: 300 } as const;
const MIB = 1024 ** 2;

export interface CapacityOptions {
  /** A profile with a `ramp` block (`capacity`). */
  profile: IsolationLoadProfile;
  outDir: string;
  /** Mixes to run (default: the profile's); lets an operator split a long run into windows. */
  mixes?: Mix[];
  /** Overrides of the profile's ramp. */
  ramp?: Partial<RampConfig & { steadyMs: number; burstMs: number }>;
  warmupMs?: number;
  /** Fairness phase length (default: the profile's `durationMs`, half without, half with heavy). */
  fairnessMs?: number;
  /** Cold samples a window needs before its cold p99 counts (default 100; self-tests lower it). */
  minColdSamples?: number;
  /**
   * Isolated warm member samples a window needs before its warm p99 counts (default 1000; self
   * tests lower it). Each step's windows are lengthened to reach it at the step's offered rate.
   */
  minWarmSamples?: number;
  /** Skip the fairness phase (self-tests). */
  skipFairness?: boolean;
  /**
   * The fairness phase's heavy demand in calls/s (`--heavy-rate`, set per business scenario);
   * default the profile's `load.heavy.fairnessRate`, a closed loop without either.
   */
  heavyRate?: number;
  seed?: number;
  /** `extensionHost.capacity` of both arms. */
  capacity?: CapacityConfig;
  /** A reference-host run (`--reference-host`): see `RunOptions.referenceHost`. */
  referenceHost?: boolean;
  /** The deployment's env file, whose isolation Engine the run refuses. */
  prodEnv?: Record<string, string>;
  /** The PostgreSQL and Redis hosts, as the operator states them (the harness cannot see them). */
  hosts?: { postgres?: string; redis?: string };
  log?: (line: string) => void;
  /** Test seam: the per-step runner. */
  runner?: (options: RunOptions) => Promise<RunResult>;
  /** Test seam: the revocation step's runner. */
  revocationRunner?: (options: RevocationStepOptions) => Promise<RevocationResult>;
  /** Skip the revocation step (self-tests); a formal round then fails its gate. */
  skipRevocation?: boolean;
  /** Test seam: adjust a step's verdict, e.g. to inject a budget miss. */
  adjustStep?: (verdict: StepVerdict<CapacityStep>) => StepVerdict<CapacityStep>;
}

export interface CapacityStep {
  members: number;
  /** The step's directory, relative to the capacity report. */
  dir: string;
  durationMs: number;
  offered: { steady: OfferedLoad; burst: OfferedLoad };
  /** The step's window lengths: the ramp's, lengthened to reach the warm p99 sample floor. */
  windows?: { steadyMs: number; burstMs: number };
  channelColdStarts?: (ChannelColdStart & { arm: string })[];
  /** Each window's budgets as the step report judged them. */
  budgets: NonNullable<IsolationLoadReport["windows"]> | undefined;
}

export interface SustainableLoad {
  members: number;
  /** The ramp reached its step cap without a miss: the real capacity is at least this. */
  lowerBound: boolean;
  /** From the offered runs (2% and 3% of the members). */
  rating: ReturnType<typeof memberRating>;
  /**
   * From the measured concurrent runs: model streams in flight (completions/s × mean stream
   * duration, Little's law) over the mix's streams per run (2.7a review L2). It falls below
   * `rating` when the offered load was not actually sustained.
   */
  measuredRating: ReturnType<typeof memberRating> | null;
  streams: { steady: number; burst: number };
  /** Measured successful connector invocations per second in each window. */
  invocationsPerSecond: { steady: number | null; burst: number | null };
  /** Invocations/s × brokered callbacks per call (from the fairness phase's kernel trace). */
  callbacksPerSecond: { steady: number | null; burst: number | null };
  /** Unary calls in flight by Little's law (rate × mean latency), plus the streams. */
  concurrentCalls: { steady: number | null; burst: number | null };
  lanes: { peak: number; mean: number };
  memory: {
    perLaneMiB: number | null;
    nodeMiB: number | null;
    /** Whether memory per lane is within 20% of §4's 80 (measured) to 300 (planned) MiB. */
    withinPlan: boolean | null;
  };
  kernelCpuCores: number;
  postgresBackendsPeak: number;
}

export interface FairnessResult {
  members: number;
  /**
   * Whether `members` is the sustainable step's. The fairness phase runs at its fixed demand even
   * when no step was sustainable (coordinator ruling on the 4.3a gate round), then at the ramp's
   * first step.
   */
  atSustainable: boolean;
  memberRise: number | null;
  controlRise: number | null;
  /** Over the 20% budget: becomes a fix task before phase 3 (maintainer decision 2026-12-08). */
  overBudget: boolean | null;
  /** The heavy principal's fixed demand in calls/s; null for a closed loop. */
  heavyRate: number | null;
}

/** Record-only observations for 2.2g–2.2i (coordinator decision 2026-12-11). */
export interface Observations {
  heavyCalls: { capOn: number; capOff: number | null; change: number | null };
  loopTargets: { adaptiveCap: number; callbacks: number };
  constants: { decrease: number; increase: number; floor: number };
  inFlight: HeavyInFlight;
  adaptiveDeferrals: number | null;
  principalDeferrals: number | null;
  callbacksPerCall: number | null;
  preflight: ReturnType<typeof summarizePreflight> | undefined;
}

export interface MixResult {
  mix: Mix;
  durationMs: number;
  steps: (Omit<StepVerdict<CapacityStep>, "detail"> & CapacityStep)[];
  /** `saturated`: a step was `invalid: host saturated`, so the host saturated first (#1519). */
  /** `lane-stop`: a step was invalid by a lane stop twice in a row (ruling on #2287). */
  stop: "miss" | "max-steps" | "saturated" | "lane-stop";
  sustainable?: SustainableLoad;
  fairness?: FairnessResult;
  observations?: Observations;
}

export interface CapacityReport {
  harness: "isolation-load";
  kind: "capacity";
  profile: string;
  status: "completed" | "skipped";
  skipReason?: string;
  startedAt: string;
  finishedAt: string;
  host: ReturnType<typeof describeHost> & {
    node: string;
    postgres?: string;
    redis?: string;
    services?: ServiceDescription;
    source?: IsolationLoadReport["source"];
    image?: string;
    /** The harness's cgroup and the CPU weights around it (#1519), on Linux. */
    cgroup?: CgroupPlacement;
    /** `system.slice` CPU pressure and the lanes slice's `cpu.stat` at the start and now. */
    cgroupCounters?: { start: CgroupCounters; end: CgroupCounters };
  };
  replicas: number;
  ramp: RampConfig & { steadyMs: number; burstMs: number };
  capacity: CapacityConfig;
  mixes: MixResult[];
  /** The round's revocation step: an isolated arm with two replicas on the same host. */
  revocation?: RevocationResult;
  /**
   * The functional gates of the round. A formal (reference-host) round with any of them skipped
   * or failed is a failed round (coordinator ruling on the 4.3a gate round, 2026-12-19).
   */
  gates?: { formal: boolean; failed: string[] };
}

function windowRate(samples: readonly Sample[], phase: Sample["phase"], seconds: number) {
  if (!(seconds > 0)) return null;
  const calls = samples.filter(
    (s) => s.principal === "member" && s.workload === "connector" && s.ok && s.phase === phase,
  );
  return calls.length / seconds;
}

function meanLatencySeconds(samples: readonly Sample[], phase: Sample["phase"]) {
  const calls = samples.filter(
    (s) => s.principal === "member" && s.workload === "connector" && s.ok && s.phase === phase,
  );
  if (calls.length === 0) return null;
  return calls.reduce((sum, s) => sum + s.latencyMs, 0) / calls.length / 1_000;
}

async function readSamples(dir: string, kind: "isolated" | "control"): Promise<Sample[]> {
  try {
    const text = await readFile(join(dir, `samples-${kind}.jsonl`), "utf8");
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Sample);
  } catch {
    return [];
  }
}

/** The sustainable step's measurements, from its report and its isolated samples. */
/** Model streams in flight in a window, by Little's law over the window's completed streams. */
function streamsInFlight(samples: readonly Sample[], phase: Sample["phase"], seconds: number) {
  const streams = samples.filter(
    (s) => s.workload === "model" && s.principal === "member" && s.ok && s.phase === phase,
  );
  if (streams.length === 0 || !(seconds > 0)) return null;
  const meanSeconds = streams.reduce((sum, s) => sum + s.latencyMs, 0) / streams.length / 1_000;
  return (streams.length / seconds) * meanSeconds;
}

/** Warm samples planned above the floor, for calls the window cannot count (cold, failures). */
const WARM_MARGIN = 1.1;

/**
 * A round's functional gates: the revocation step, and each mix's fairness phase (both runs of the
 * pair). A formal round fails when any is skipped or missed; rejections and the epoch fence are
 * judged per step window.
 */
export function roundGates(
  report: Pick<CapacityReport, "revocation" | "mixes" | "status">,
  revocationMs: number,
  formal: boolean,
): { formal: boolean; failed: string[] } {
  const failed: string[] = [];
  const revocation = report.revocation;
  if (!revocation) failed.push("revocation: not run");
  else if (revocation.status === "skipped")
    failed.push(`revocation: skipped (${revocation.reason})`);
  else if (revocation.latencyMs === null || revocation.latencyMs > revocationMs)
    failed.push(
      `revocation: ${revocation.latencyMs === null ? "no refusal" : `${Math.round(revocation.latencyMs)} ms`} (budget ${revocationMs} ms)`,
    );
  for (const mix of report.mixes) {
    if (!mix.fairness) failed.push(`fairness (${mix.mix}): not run`);
    else if (mix.fairness.overBudget !== false)
      failed.push(
        `fairness (${mix.mix}): ${mix.fairness.overBudget === null ? "no data" : "over budget"}`,
      );
  }
  return { formal, failed };
}

/**
 * A step's window lengths (#1519, 2026-12-18): each the ramp's, or longer when the step's offered
 * connector rate would leave its isolated warm p99 under `minWarm` samples. Longer windows, not
 * merged repeat bursts: samples come at the offered rate either way, and one window has no extra
 * ramp-up or transition.
 */
export function stepWindows(
  offered: { steady: OfferedLoad; burst: OfferedLoad },
  ramp: { steadyMs: number; burstMs: number },
  minWarm: number,
): { steadyMs: number; burstMs: number } {
  const size = (perSecond: number, base: number) =>
    perSecond > 0 ? Math.max(base, Math.ceil((minWarm * WARM_MARGIN) / perSecond) * 1_000) : base;
  return {
    steadyMs: size(offered.steady.toolInvocationsPerSecond, ramp.steadyMs),
    burstMs: size(offered.burst.toolInvocationsPerSecond, ramp.burstMs),
  };
}

/**
 * A ramp step's plan: its window lengths ({@link stepWindows}) and its cold probe bursts. Cold
 * probes spread over the windows so each still gets the cold p99's minimum, and a lengthened step
 * keeps the ramp windows' cold probe rate (#2217 review M1): longer windows change the sample
 * count, never the load the budgets are judged under. `runCapacity` runs each step from it and
 * the scale400 admission derives its expected step reports from it, so the two cannot drift.
 */
export function stepPlan(
  profile: Pick<IsolationLoadProfile, "load">,
  ramp: { steadyMs: number; burstMs: number },
  offered: { steady: OfferedLoad; burst: OfferedLoad },
  {
    minWarmSamples = WARM_P99_MIN_SAMPLES,
    minColdSamples = COLD_P99_MIN_SAMPLES,
  }: { minWarmSamples?: number; minColdSamples?: number } = {},
): { steadyMs: number; burstMs: number; coldBursts: number } {
  const { bursts, burstSize } = profile.load.cold;
  const floor = (w: { steadyMs: number; burstMs: number }) =>
    Math.max(
      bursts,
      Math.ceil(
        (Math.ceil(minColdSamples / burstSize) * (w.steadyMs + w.burstMs) * 1.1) /
          Math.min(w.steadyMs, w.burstMs),
      ),
    );
  const windows = stepWindows(offered, ramp, minWarmSamples);
  const coldBursts = Math.max(
    Math.ceil(
      (floor(ramp) * (windows.steadyMs + windows.burstMs)) / (ramp.steadyMs + ramp.burstMs),
    ),
    floor(windows),
  );
  return { ...windows, coldBursts };
}

export function sustainableLoad(
  step: CapacityStep,
  report: IsolationLoadReport,
  samples: readonly Sample[],
  perCall: number | null,
  ramp: { steadyMs: number; burstMs: number },
  context: { mix: Mix; lowerBound: boolean } = { mix: "reference", lowerBound: false },
): SustainableLoad {
  const isolated = report.arms.isolated;
  const windows = step.windows ?? ramp;
  const steady = windowRate(samples, "steady-a", windows.steadyMs / 1_000);
  const burst = windowRate(samples, "steady-b", windows.burstMs / 1_000);
  const littles = (rate: number | null, phase: Sample["phase"], streams: number) => {
    const latency = meanLatencySeconds(samples, phase);
    return rate === null || latency === null ? null : rate * latency + streams;
  };
  const saturation = Object.values(isolated?.host?.saturation ?? {});
  const sandboxes = isolated?.resources.sandboxes;
  const perLaneMiB =
    sandboxes && sandboxes.peakCount > 0
      ? sandboxes.peakMemoryBytes / sandboxes.peakCount / MIB
      : null;
  const perRun = MIXES[context.mix].modelStreams;
  const steadyStreams = streamsInFlight(samples, "steady-a", windows.steadyMs / 1_000);
  const burstStreams = streamsInFlight(samples, "steady-b", windows.burstMs / 1_000);
  return {
    members: step.members,
    lowerBound: context.lowerBound,
    measuredRating:
      steadyStreams === null || burstStreams === null
        ? null
        : memberRating({ steadyRuns: steadyStreams / perRun, burstRuns: burstStreams / perRun }),
    rating: memberRating({
      steadyRuns: Math.round(step.members * 0.02),
      burstRuns: Math.round(step.members * 0.03),
    }),
    streams: { steady: step.offered.steady.modelStreams, burst: step.offered.burst.modelStreams },
    invocationsPerSecond: { steady, burst },
    callbacksPerSecond: {
      steady: steady === null || perCall === null ? null : steady * perCall,
      burst: burst === null || perCall === null ? null : burst * perCall,
    },
    concurrentCalls: {
      steady: littles(steady, "steady-a", step.offered.steady.modelStreams),
      burst: littles(burst, "steady-b", step.offered.burst.modelStreams),
    },
    lanes: {
      peak: saturation.reduce((sum, s) => sum + s.peakLanes, 0),
      mean: saturation.reduce((sum, s) => sum + s.meanLanes, 0),
    },
    memory: {
      perLaneMiB,
      nodeMiB: isolated
        ? (isolated.resources.kernel.rssPeakBytes + (sandboxes?.peakMemoryBytes ?? 0)) / MIB
        : null,
      withinPlan:
        perLaneMiB === null
          ? null
          : perLaneMiB >= PLANNED_LANE_MIB.standard * 0.8 &&
            perLaneMiB <= PLANNED_LANE_MIB.stream * 1.2,
    },
    kernelCpuCores: isolated?.resources.kernel.cpuCores ?? 0,
    postgresBackendsPeak: isolated?.resources.postgres.peakBackends ?? 0,
  };
}

function resolveStepMisses(
  skipped: string | undefined,
  overloaded: string | undefined,
  report: IsolationLoadReport,
): string[] {
  if (skipped) return ["skipped"];
  if (overloaded) return [`overloaded: ${overloaded}`];
  if (report.windows) return stepMisses(report.windows, report.load);
  return ["no data"];
}

function buildInitialCapacityReport(
  options: CapacityOptions,
  ramp: RampConfig & { mixes: readonly Mix[]; steadyMs: number; burstMs: number },
  replicas: number,
  capacity: CapacityConfig,
  startedAt: Date,
  cgroup: Awaited<ReturnType<typeof readCgroupPlacement>>,
): CapacityReport {
  return {
    harness: "isolation-load",
    kind: "capacity",
    profile: options.profile.name,
    status: "completed",
    startedAt: startedAt.toISOString(),
    finishedAt: startedAt.toISOString(),
    host: {
      ...describeHost(),
      node: process.version,
      ...(options.hosts?.postgres && { postgres: options.hosts.postgres }),
      ...(options.hosts?.redis && { redis: options.hosts.redis }),
      ...(cgroup && { cgroup }),
    },
    replicas,
    ramp: {
      startMembers: ramp.startMembers,
      growth: ramp.growth,
      maxSteps: ramp.maxSteps,
      bisect: ramp.bisect,
      steadyMs: ramp.steadyMs,
      burstMs: ramp.burstMs,
    },
    capacity,
    mixes: [],
  };
}

/**
 * Runs the `capacity` profile: per mix, the ramp (both arms on every step, each a steady window and
 * a burst), then at the sustainable load the fairness phase with the adaptive cap and without it.
 * Writes `capacity-report.json` and `capacity-report.md`, each step's own report in its directory.
 */
export async function runCapacity(options: CapacityOptions): Promise<CapacityReport> {
  const { profile } = options;
  const base = profile.ramp;
  if (!base) throw new Error(`The ${profile.name} profile has no ramp`);
  const ramp = { ...base, ...options.ramp };
  const mixes = options.mixes ?? ramp.mixes;
  for (const mix of mixes) if (!MIX_NAMES.includes(mix)) throw new Error(`Unknown mix "${mix}"`);
  const org = profile.deployments[0]?.orgs[0];
  if (!org) throw new Error("The profile names no org");
  const replicas = profile.replicas[0] ?? 1;
  const run = options.runner ?? runIsolationLoad;
  const log = options.log ?? (() => {});
  const capacity: CapacityConfig = { laneClass: "standard", ...options.capacity };
  const startedAt = new Date();
  const cgroup = await readCgroupPlacement();
  const countersAtStart = await readCgroupCounters();
  /** The report with the counters read now: the run so far is their difference. */
  const withCounters = async (report: CapacityReport): Promise<CapacityReport> => {
    const end = countersAtStart && (await readCgroupCounters());
    return end && countersAtStart
      ? { ...report, host: { ...report.host, cgroupCounters: { start: countersAtStart, end } } }
      : report;
  };
  const result = buildInitialCapacityReport(options, ramp, replicas, capacity, startedAt, cgroup);
  // Cold probes spread over a step so its shorter window still gets the cold p99's minimum.
  const minColdSamples = options.minColdSamples ?? COLD_P99_MIN_SAMPLES;
  const minWarmSamples = options.minWarmSamples ?? WARM_P99_MIN_SAMPLES;
  const stepProfile = (
    members: number,
    durationMs: number,
    coldBursts = profile.load.cold.bursts,
  ) =>
    defineProfile({
      ...profile,
      ramp: undefined,
      durationMs,
      ...(options.warmupMs !== undefined && { warmupMs: options.warmupMs }),
      load: { ...profile.load, cold: { ...profile.load.cold, bursts: coldBursts } },
      deployments: [{ name: profile.name, orgs: [{ ...org, members }] }],
    });
  let skipped: string | undefined;
  // The Engine must be entirely free before the first run; later runs follow the harness's own.
  let first = true;
  // Calibrated before the first step and reused by the later runs (#1519); the first step's
  // control p95 is the base of every later step's control rise.
  let calibration: Calibration | undefined;
  let firstControlP95: Partial<Record<ExpectationWindowName, number | null>> | undefined;
  /**
   * Only a ramp step can turn isolated load shedding into a miss and bisect.
   * Missing measurements, control failures and broken fairness runs end the ramp.
   */
  const execute = async (
    runOptions: RunOptions,
    overload?: (reason: string) => void,
  ): Promise<IsolationLoadReport> => {
    const outcome = await run({
      ...runOptions,
      ...(calibration && { calibration }),
      ...(firstControlP95 && runOptions.step && { firstControlP95 }),
      ...(options.seed !== undefined && { seed: options.seed }),
      ...(options.referenceHost && { referenceHost: true }),
      ...(options.prodEnv && { prodEnv: options.prodEnv }),
      engineCheck: first && options.referenceHost ? "strict" : "running",
      log,
    });
    const { report, broken } = outcome;
    first = false;
    calibration ??= outcome.calibration;
    if (runOptions.step && !broken) firstControlP95 ??= outcome.controlP95;
    if (
      broken &&
      overload &&
      (broken.startsWith("the isolated arm") ||
        broken.startsWith(ISOLATED_MODEL_FAILURE) ||
        broken.startsWith(ISOLATED_CHANNEL_BACKLOG))
    )
      overload(broken);
    else if (broken) throw new Error(`The harness produced no usable data: ${broken}`);
    if (report.status === "skipped") skipped = report.skipReason ?? "skipped";
    if (!result.host.services && report.services) result.host.services = report.services;
    if (!result.host.source && report.source) result.host.source = report.source;
    if (!result.host.image && report.isolation.image) result.host.image = report.isolation.image;
    return report;
  };

  const runMixStep = async (
    mix: Mix,
    members: number,
    index: number,
    reports: Map<number, IsolationLoadReport>,
  ): Promise<StepVerdict<CapacityStep>> => {
    const offered = mixLoad(members, mix);
    const { coldBursts, ...windows } = stepPlan(profile, ramp, offered, {
      minWarmSamples,
      minColdSamples,
    });
    const dir = join(mix, `step-${String(index + 1).padStart(2, "0")}-${members}`);
    const began = Date.now();
    log(`Step ${index + 1}: ${members} members`);
    let overloaded: string | undefined;
    const report = await execute(
      {
        profile: stepProfile(members, windows.steadyMs + windows.burstMs, coldBursts),
        outDir: join(options.outDir, dir),
        capacity,
        step: {
          ...(mix === "model-heavy" && members === 500 && { observeModelPool: true }),
          members,
          heavyPrincipals: 0,
          schedule: {
            offered: offered.steady,
            steadyMs: windows.steadyMs,
            burst: { offered: offered.burst, durationMs: windows.burstMs },
          },
          minColdSamples,
          minWarmSamples,
        },
      },
      (reason) => {
        overloaded = reason;
      },
    );
    reports.set(members, report);
    const misses = resolveStepMisses(skipped, overloaded, report);
    const verdict: StepVerdict<CapacityStep> = {
      members,
      pass: misses.length === 0,
      misses,
      ...(misses.some((miss) => miss.endsWith(SATURATED)) && { saturated: true }),
      ...(misses.some((miss) => miss.endsWith(LANE_STOP)) && { laneStop: true }),
      detail: {
        members,
        dir,
        durationMs: Date.now() - began,
        offered,
        windows,
        budgets: report.windows,
        channelColdStarts: Object.values(report.arms).flatMap(
          (arm) => arm?.channelColdStarts?.map((c) => ({ ...c, arm: arm.kind })) ?? [],
        ),
      },
    };
    return options.adjustStep ? options.adjustStep(verdict) : verdict;
  };

  const runMixFairness = async (
    mix: Mix,
    fairnessMembers: number,
    atSustainable: boolean,
    mixResult: MixResult,
  ): Promise<{ completed: boolean; perCall: number | null }> => {
    const fairnessMs = options.fairnessMs ?? profile.durationMs;
    const heavyRate = options.heavyRate ?? profile.load.heavy.fairnessRate;
    const fairness = async (name: string, override: CapacityConfig) => {
      log(`Fairness phase at ${fairnessMembers} members (${name})`);
      const outDir = join(options.outDir, mix, `fairness-${name}`);
      const report = await execute({
        profile: stepProfile(fairnessMembers, fairnessMs),
        fairnessMix: mix,
        outDir,
        capacity: { ...capacity, ...override },
        diagnostics: true,
        ...(heavyRate !== undefined && { heavyRate }),
      });
      if (report.status === "skipped") return undefined;
      return { report, samples: await readSamples(outDir, "isolated") };
    };
    const on = await fairness("cap-on", {});
    // The adaptive cap off: its loop target at 100% never engages (observation 1).
    const off = on && (await fairness("cap-off", { adaptiveCapLoopTargetPercent: 100 }));
    if (!on || !off) return { completed: false, perCall: null };
    const perCall = callbacksPerCall(on.samples);
    const isolated = on.report.arms.isolated;
    const resolved = on.report.capacity?.resolved;
    const capOn = heavyCalls(on.samples);
    const capOff = off.samples.length > 0 ? heavyCalls(off.samples) : null;
    mixResult.fairness = {
      members: fairnessMembers,
      atSustainable,
      memberRise: isolated?.fairness.rise ?? null,
      controlRise: on.report.arms.control?.fairness.rise ?? null,
      overBudget:
        isolated?.fairness.rise == null
          ? null
          : isolated.fairness.rise > profile.budgets.heavyPrincipalP95Rise,
      heavyRate: heavyRate ?? null,
    };
    mixResult.observations = {
      heavyCalls: {
        capOn,
        capOff,
        change: capOff === null || capOff === 0 ? null : capOn / capOff - 1,
      },
      loopTargets: {
        adaptiveCap: resolved?.adaptiveCapLoopTargetPercent ?? 40,
        callbacks: resolved?.callbackLoopTargetPercent ?? 60,
      },
      constants: { decrease: CAP_DECREASE, increase: CAP_INCREASE, floor: CAP_FLOOR },
      inFlight: heavyInFlight(on.samples, resolved?.maxUnaryPerPrincipal ?? 8),
      adaptiveDeferrals: isolated?.fairness.adaptiveDeferrals ?? null,
      principalDeferrals: isolated?.fairness.principalDeferrals ?? null,
      callbacksPerCall: perCall,
      preflight: isolated?.preflight,
    };
    return { completed: true, perCall };
  };

  const runMix = async (mix: Mix): Promise<boolean> => {
    const mixStarted = Date.now();
    log(`Capacity ramp for the ${mix} mix`);
    const reports = new Map<number, IsolationLoadReport>();
    const ramped = await runRamp(ramp, (members, index) =>
      runMixStep(mix, members, index, reports),
    );
    const mixResult: MixResult = {
      mix,
      durationMs: 0,
      steps: ramped.steps.map(({ detail, ...verdict }) => ({ ...verdict, ...detail })),
      stop: ramped.stop,
    };
    const sustainable = ramped.sustainable;
    // Fixed demand is the point of the fairness test: it runs whether or not a step was
    // sustainable, at the sustainable step or else at the ramp's first step.
    const fairnessMembers = sustainable?.members ?? ramped.steps[0]?.members;
    if (fairnessMembers !== undefined && !skipped) {
      let perCall: number | null = null;
      if (!options.skipFairness) {
        const fairnessResult = await runMixFairness(
          mix,
          fairnessMembers,
          sustainable !== undefined,
          mixResult,
        );
        if (!fairnessResult.completed) {
          // Retain the measured steps, but never publish a rating for an incomplete pair.
          mixResult.durationMs = Date.now() - mixStarted;
          result.mixes.push(mixResult);
          return false;
        }
        perCall = fairnessResult.perCall;
      }
      const report = sustainable && reports.get(sustainable.members);
      if (sustainable && report) {
        const dir = join(options.outDir, sustainable.detail.dir);
        mixResult.sustainable = sustainableLoad(
          sustainable.detail,
          report,
          await readSamples(dir, "isolated"),
          perCall,
          ramp,
          { mix, lowerBound: ramped.stop === "max-steps" },
        );
      }
    }
    mixResult.durationMs = Date.now() - mixStarted;
    result.mixes.push(mixResult);
    // Written after every mix: a run split over several windows keeps what it measured.
    await writeCapacityReport(
      options.outDir,
      await withCounters({ ...result, finishedAt: new Date().toISOString() }),
    );
    return true;
  };

  for (const mix of mixes) {
    if (skipped) break;
    if (!(await runMix(mix))) break;
  }
  if (!skipped && !options.skipRevocation) {
    const revoke = options.revocationRunner ?? runRevocationStep;
    result.revocation = await revoke({
      profile,
      outDir: join(options.outDir, "revocation"),
      capacity,
      ...(options.referenceHost && { referenceHost: true }),
      ...(options.prodEnv && { prodEnv: options.prodEnv }),
      log,
    });
  }
  if (skipped) {
    result.status = "skipped";
    result.skipReason = skipped;
  }
  // a round without its revocation step (self-tests, a scale host's measurement) judges no gates
  if (!options.skipRevocation)
    result.gates = roundGates(result, profile.budgets.revocationMs, options.referenceHost === true);
  result.finishedAt = new Date().toISOString();
  const final = await withCounters(result);
  await writeCapacityReport(options.outDir, final);
  return final;
}
