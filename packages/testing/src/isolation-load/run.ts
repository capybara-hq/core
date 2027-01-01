import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CapacityConfig } from "@capybara-hq/kernel";
import { withRedis } from "../containers.js";
import type { Arm } from "./arm.js";
import { type CalibrationProbe, startCalibrationProbe } from "./calibration.js";
import type { ChannelProbe } from "./channel-windows.js";
import type { StepSchedule } from "./driver.js";
import {
  dockerUnavailable,
  type IsolationProfile,
  probeIsolationProfile,
  productionProblem,
  publishedBeyondLoopback,
} from "./environment.js";
import type { Calibration, SealedExpectations } from "./expectation.js";
import { closeAfter, type Failure, noteFailure } from "./failed-steps.js";
import { describeServices } from "./host.js";
import { type Infra, startInfra } from "./infra.js";
import type { Mix } from "./load-model.js";
import { defineProfile, type IsolationLoadProfile } from "./profile.js";
import type { IsolationLoadReport } from "./report.js";
import type { ArmRunState, DrivenResult } from "./run/arm-diagnostics.js";
import { executeArm } from "./run/arm-runner.js";
import { finalizeRunReport, type RunResult, sealControlExpectations } from "./run/expectations.js";
import { assertReferenceHost, skippedReport, sourceRevision, writeReport } from "./run/probes.js";
import type { ExpectationWindowName } from "./run/windows.js";
import type { ScaleRound } from "./scale-round.js";
import { type SelfTestScale, selfTestScaleOf } from "./self-test.js";

export type { RunResult } from "./run/expectations.js";
export { type RevocationStepOptions, runRevocationStep } from "./run/revocation-step.js";
export {
  COLD_P99_MIN_SAMPLES,
  type ExpectationWindowName,
  judgeWindow,
  projectScale400,
  WARM_P99_MIN_SAMPLES,
  withRawLaneStarts,
} from "./run/windows.js";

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

function resolveProfileAndOrg(options: RunOptions) {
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
  return { profile, org, replicas };
}

type PreflightOutcome =
  | { kind: "skipped"; report: IsolationLoadReport }
  | { kind: "ready"; isolation: IsolationProfile | undefined; isolationReason: string | undefined };

async function resolvePreflight(
  options: RunOptions,
  profile: IsolationLoadProfile,
  startedAt: Date,
  selfTest: number | undefined,
): Promise<PreflightOutcome> {
  let isolation: IsolationProfile | undefined;
  let isolationReason: string | undefined;
  if (options.controlOnly) {
    isolationReason = "control arm only (--control-only)";
  } else {
    const probe = await probeIsolationProfile(options.env, options.platform);
    if (!probe.ok) {
      const report = skippedReport(profile, startedAt, probe.reason);
      await writeReport(options.outDir, report);
      return { kind: "skipped", report };
    }
    isolation = probe.profile;
    const engineCheck = options.engineCheck ?? (options.referenceHost ? "strict" : "running");
    const problem = await productionProblem(probe.profile, {
      ...(options.env && { env: options.env }),
      ...(options.prodEnv && { prodEnv: options.prodEnv }),
      strict: engineCheck === "strict",
    });
    if (problem) throw new Error(`Refusing to run: ${problem}`);
  }
  if (options.referenceHost) {
    if (selfTest !== undefined)
      throw new Error("Refusing to run on a reference host: a scaled run is for self-tests");
    await assertReferenceHost(options.env ?? process.env, isolation?.engineSocket, options.prodEnv);
  }
  const docker = dockerUnavailable();
  if (docker) {
    const report = skippedReport(profile, startedAt, docker);
    await writeReport(options.outDir, report);
    return { kind: "skipped", report };
  }
  return { kind: "ready", isolation, isolationReason };
}

async function startRunInfra(
  options: RunOptions,
  isolation: IsolationProfile | undefined,
  log: (line: string) => void,
): Promise<Infra> {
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
  return infra;
}

function createInitialRunState(
  options: RunOptions,
  isolationReason: string | undefined,
): ArmRunState {
  const modelPoolWindows: IsolationLoadReport["modelPoolWindows"] =
    options.step?.observeModelPool && options.step.members === 500 && options.step.schedule.burst
      ? {}
      : undefined;
  return {
    arms: {},
    // A ramp step judges the steady and the burst window separately (plan 2.7a).
    windowArms: {},
    modelPoolWindows,
    revocation: {
      status: "skipped",
      reason: isolationReason ?? "the isolated arm did not run",
    },
    chainSamples: { control: {}, isolated: {} },
    windowSamples: { control: {}, isolated: {} },
    pressure: {},
    leakStart: {},
    leakAfter: undefined,
    laneRise: {},
    laneStartSamples: {},
    // the traced sub-window's samples per arm (T_c and the tails) and its bounds (ruling on #2287)
    tracedSamples: {},
    tracedWindows: {},
    // every observed idle reap of the isolated arm: the lane stop check
    laneStops: [],
    // every replica's diagnostics subscriber that threw, both arms (#2287 review)
    subscriberFaults: [],
  };
}

async function startRunCalibration(
  options: RunOptions,
  infra: Infra,
  isolation: IsolationProfile,
  selfTest: number | undefined,
  log: (line: string) => void,
): Promise<{
  probe: CalibrationProbe | undefined;
  before: Calibration | undefined;
  calibrationFailure: string | undefined;
}> {
  let probe: CalibrationProbe | undefined;
  let before: Calibration | undefined = options.calibration;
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
    return { probe, before, calibrationFailure: undefined };
  } catch (error) {
    // The calibration failed: the latency rows are no data, judged a miss; the run goes on
    // for its other gates.
    const calibrationFailure = error instanceof Error ? error.message : String(error);
    log(`The calibration failed: ${calibrationFailure}`);
    await probe?.close().catch(() => {});
    return { probe: undefined, before: undefined, calibrationFailure };
  }
}

async function prepareIsolatedRedis(infra: Infra, scale: ScaleRound | undefined): Promise<void> {
  if (scale) {
    const target = new URL(infra.redisUrl);
    target.pathname = `/${Number(target.pathname.slice(1)) + 1}`;
    infra.redisUrl = target.href;
  } else {
    await withRedis(infra.redisUrl, (redis) => redis.flushall());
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
  const { profile, org, replicas } = resolveProfileAndOrg(options);
  const seed = options.seed ?? 1;
  const capacity: CapacityConfig = { laneClass: "standard", ...options.capacity };
  const preflight = await resolvePreflight(options, profile, startedAt, selfTest);
  if (preflight.kind === "skipped") return { report: preflight.report };
  const { isolation, isolationReason } = preflight;

  const infra = await startRunInfra(options, isolation, log);
  const disconnected = options.scale?.peer.disconnected.signal;
  const cancel = () => infra.processes.cancel();
  disconnected?.addEventListener("abort", cancel, { once: true });
  if (disconnected?.aborted) cancel();
  const services = await describeServices(infra.pgAdminUrl, infra.redisUrl);
  const state = createInitialRunState(options, isolationReason);
  const runFailure: Failure = { failed: false };
  // Hardware-derived expectations (#1519): the calibration probe, the loaded chain samples per
  // arm and window, the control arm's CPU pressure and the leak check's resources.
  const mode = options.referenceHost ? "formal" : "ci";
  const burstWindows = Boolean(options.step?.schedule.burst);
  const expectationWindows: ExpectationWindowName[] = burstWindows ? ["steady", "burst"] : ["run"];
  let probe: CalibrationProbe | undefined;
  let before: Calibration | undefined = options.calibration;
  let after: Calibration | undefined;
  let sealed: Partial<Record<ExpectationWindowName, SealedExpectations>> = {};
  let calibrationFailure: string | undefined;
  try {
    if (isolation) {
      ({ probe, before, calibrationFailure } = await startRunCalibration(
        options,
        infra,
        isolation,
        selfTest,
        log,
      ));
    }
    const armConfig = {
      infra,
      profile,
      org,
      replicas,
      seed,
      capacity,
      outDir: options.outDir,
      isolation,
      probe,
      scale: options.scale,
      stall: options.stall,
      heavyRate: options.heavyRate,
      fairnessMix: options.fairnessMix,
      stepSchedule: options.step?.schedule,
      beforeDrive: options.beforeDrive,
      burstWindows,
      expectationWindows,
      waitScale: selfTest,
      log,
    };
    const offered = await executeArm("control", armConfig, state);
    if (probe && before) {
      sealed = await sealControlExpectations({
        outDir: options.outDir,
        calibration: before,
        expectationWindows,
        controlChainSamples: state.chainSamples.control,
      });
    }
    let isolatedOffer: DrivenResult["offered"] | undefined;
    if (isolation) {
      await prepareIsolatedRedis(infra, options.scale);
      isolatedOffer = await executeArm("isolated", armConfig, state);
    }
    if (probe) {
      log("Recalibrating the run host");
      after = await probe.calibrate({ laneStart: false });
      await writeFile(join(options.outDir, "calibration-after.json"), JSON.stringify(after));
      await writeFile(
        join(options.outDir, "chain-samples.json"),
        JSON.stringify(state.chainSamples),
      );
    }
    const extraHardReasons =
      selfTest !== undefined
        ? [`a self-test run: calibration counts and the leak wait at ${selfTest}`]
        : [];
    return await finalizeRunReport({
      profile,
      org,
      replicas,
      seed,
      capacity,
      outDir: options.outDir,
      startedAt,
      source,
      infra,
      isolation,
      isolationReason,
      services,
      mode,
      burstWindows,
      expectationWindows,
      step: options.step,
      evidenceMode: options.evidence,
      firstControlP95: options.firstControlP95,
      extraHardReasons,
      offered,
      isolatedOffer,
      before,
      after,
      sealed,
      calibrationFailure,
      state,
    });
  } catch (error) {
    noteFailure(runFailure, "The run", error);
    throw error;
  } finally {
    await probe?.close().catch(() => {});
    disconnected?.removeEventListener("abort", cancel);
    await closeAfter(runFailure, "The run", () => infra.stop());
  }
}
