import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CapacityConfig } from "@capybara-hq/kernel";
import { type Arm, type ArmKind, startArm } from "../arm.js";
import type { CalibrationProbe } from "../calibration.js";
import type { ChannelProbe } from "../channel-windows.js";
import { classify, drive, type StepSchedule } from "../driver.js";
import type { IsolationProfile } from "../environment.js";
import { RULES } from "../expectation.js";
import { tracedEnough } from "../expectation-run.js";
import { closeAfter, type Failure, noteFailure } from "../failed-steps.js";
import type { MetricPoint, PoolCut } from "../host-metrics.js";
import type { Infra } from "../infra.js";
import { type Mix, mixLoad, type OfferedLoad } from "../load-model.js";
import { startMonitor } from "../monitor.js";
import { type Phase, type ProcessReport, processMeter } from "../process-metrics.js";
import type { IsolationLoadProfile } from "../profile.js";
import { armReport } from "../report.js";
import type { ScaleRound } from "../scale-round.js";
import { writeStallReport } from "../stall-report.js";
import {
  type ArmRunState,
  buildBurstWindowReports,
  collectIsolatedPostDrive,
  collectUpstreamAndDiagnostics,
  type DrivenResult,
  type MeasuredMonitor,
  writeArmArtifacts,
} from "./arm-diagnostics.js";
import { leakMetrics, NOT_MEASURED, probeRevocation, readPressure } from "./probes.js";
import {
  type ExpectationWindowName,
  matchesExpectationWindow,
  openingExpectationWindow,
  windowDurationMs,
} from "./windows.js";

export interface ArmRunConfig {
  infra: Infra;
  profile: IsolationLoadProfile;
  org: { name: string; members: number; heavyPrincipals: number };
  replicas: number;
  seed: number;
  capacity: CapacityConfig;
  outDir: string;
  isolation: IsolationProfile | undefined;
  probe: CalibrationProbe | undefined;
  scale: ScaleRound | undefined;
  stall: boolean | undefined;
  heavyRate: number | undefined;
  fairnessMix: Mix | undefined;
  stepSchedule: StepSchedule | undefined;
  beforeDrive: ((arm: Arm, infra: Infra) => Promise<ChannelProbe[]>) | undefined;
  burstWindows: boolean;
  expectationWindows: readonly ExpectationWindowName[];
  waitScale: number | undefined;
  log: (line: string) => void;
}

function buildDiagnosticPids(infra: Infra, arm: Arm): Record<string, number> | undefined {
  if (!infra.diagnostics) return undefined;
  return {
    driver: process.pid,
    upstream: infra.upstream.pid,
    ...(infra.heavyUpstream && { "heavy-upstream": infra.heavyUpstream.pid }),
    ...(infra.isolation?.guardPid !== undefined && { guard: infra.isolation.guardPid }),
    ...Object.fromEntries(arm.replicas.map(({ index, pid }) => [`replica ${index}`, pid])),
  };
}

function collectKernelSummary(replicaReports: readonly ProcessReport[]) {
  return replicaReports.reduce(
    (total, replica) => {
      const phases = replica.phases.filter((phase) => phase.phase !== "warmup");
      const elapsedMs = phases.reduce((sum, phase) => sum + phase.elapsedMs, 0);
      const cpu = phases.reduce((sum, phase) => sum + phase.cpu.user + phase.cpu.system, 0);
      total.cpuCores += elapsedMs > 0 ? cpu / elapsedMs / 1_000 : 0;
      total.rssPeakBytes += Math.max(0, ...phases.map((phase) => phase.rssPeakBytes));
      total.rssMeanBytes +=
        elapsedMs > 0
          ? phases.reduce((sum, phase) => sum + phase.rssMeanBytes * phase.elapsedMs, 0) / elapsedMs
          : 0;
      return total;
    },
    { cpuCores: 0, rssPeakBytes: 0, rssMeanBytes: 0 },
  );
}

function validateFairnessOffer(
  kind: ArmKind,
  members: number,
  fairnessMix: Mix,
  actual: OfferedLoad,
): void {
  const expected = mixLoad(members, fairnessMix).steady;
  if (
    actual.modelStreams !== expected.modelStreams ||
    actual.inboundEventsPerSecond !== expected.inboundEventsPerSecond ||
    actual.toolInvocationsPerSecond !== expected.toolInvocationsPerSecond
  ) {
    throw new Error(`Invalid ${kind} fairness offer`);
  }
}

function createProbeWindowHandler(input: {
  kind: ArmKind;
  arm: Arm;
  config: ArmRunConfig;
  state: ArmRunState;
}): (phase: Phase | null) => Promise<void> {
  const { kind, arm, config, state } = input;
  const { probe, isolation, infra, burstWindows, expectationWindows, stepSchedule, profile } =
    config;
  let openWindow: ExpectationWindowName | undefined;
  // The loaded chain probe runs during each window of both arms; only the control arm's
  // samples enter E, the isolated arm's are recorded for symmetry.
  return async (phase: Phase | null) => {
    if (!probe) return;
    if (openWindow !== undefined && (phase === null || (phase === "steady-b" && burstWindows))) {
      state.chainSamples[kind][openWindow] = await probe.stopLoaded();
      const reading = state.pressure[openWindow];
      if (kind === "control" && reading) reading.end = await readPressure();
      openWindow = undefined;
    }
    const opening = openingExpectationWindow(phase, expectationWindows, burstWindows);
    if (!opening) return;
    if (kind === "control") {
      state.pressure[opening] = { start: await readPressure(), end: null };
    } else if (isolation) {
      // the burst window opens while the steady window is measured: no second forced GC
      const first = opening === "burst" ? (state.leakStart.steady ?? NOT_MEASURED) : undefined;
      state.leakStart[opening] = await leakMetrics(
        arm,
        isolation.engineSocket,
        infra.pgAdminUrl,
        first,
      );
    }
    await probe.startLoaded(windowDurationMs(opening, stepSchedule, profile.durationMs));
    openWindow = opening;
  };
}

function createPhaseHandler(input: {
  kind: ArmKind;
  arm: Arm;
  config: ArmRunConfig;
  state: ArmRunState;
  expected: number[] | undefined;
  boundaries: Array<PoolCut & { points: MetricPoint[] }>;
  meter: ReturnType<typeof processMeter>;
  driver: ProcessReport;
  upstream: ProcessReport;
  heavyUpstream: ProcessReport | undefined;
  replicaReports: ProcessReport[];
}): (phase: Phase | null) => Promise<void> {
  const { kind, arm, config, expected, boundaries, meter, driver, upstream } = input;
  const { heavyUpstream, replicaReports } = input;
  const probeWindow = createProbeWindowHandler({ kind, arm, config, state: input.state });
  let transition: Promise<void> | undefined;
  return async (phase: Phase | null) => {
    await probeWindow(phase);
    if (phase === "steady-a" && config.scale) {
      await config.scale.sync(`steady-${kind}`);
      if (config.scale.soak && kind === "isolated") {
        transition = config.scale.roll(arm);
        void transition.catch(() => {});
      }
    }
    if (phase === "steady-b" && transition) await transition;
    if ((kind === "isolated" || expected) && config.stepSchedule?.burst && phase !== "warmup") {
      const before = expected ? performance.now() : 0;
      const points = await arm.metrics();
      boundaries.push({ points, elapsedMs: expected ? performance.now() - before : 0 });
    }
    const local = meter.transition(phase);
    if (local) driver.phases.push(local);
    const [fake, children, heavyFake] = await Promise.all([
      config.infra.upstream.request("phase", { phase }),
      arm.phase(phase),
      config.infra.heavyUpstream?.request("phase", { phase }),
    ]);
    if (fake) upstream.phases.push(fake);
    if (heavyFake) heavyUpstream?.phases.push(heavyFake);
    children.forEach((sample, index) => {
      if (sample) replicaReports[index]?.phases.push(sample);
    });
  };
}

async function finalizeArmResults(input: {
  kind: ArmKind;
  arm: Arm;
  config: ArmRunConfig;
  state: ArmRunState;
  driven: DrivenResult;
  measured: MeasuredMonitor;
  channelProbes: ChannelProbe[] | undefined;
  diagnosticPids: Record<string, number> | undefined;
  boundaries: Array<PoolCut & { points: MetricPoint[] }>;
  expected: number[] | undefined;
  processes: ProcessReport[];
  driver: ProcessReport;
}): Promise<void> {
  const { kind, arm, config, state, driven, measured, channelProbes, diagnosticPids } = input;
  const { infra, outDir, capacity, profile, replicas } = config;
  // a subscriber records its error instead of throwing: its traces are incomplete
  for (const fault of await arm.subscriberFaults()) {
    state.subscriberFaults.push(
      `${kind} replica ${fault.replica} ${fault.subscriber} threw ${fault.count}x: ${fault.message}`,
    );
  }
  // The persisted offer describes control. Validate the other arm independently too.
  if (config.fairnessMix) {
    validateFairnessOffer(kind, config.org.members, config.fairnessMix, driven.offered);
  }
  if (channelProbes) driven.channelProbes = channelProbes;
  driven.pgAcquires = await arm.pgAcquires();
  if (infra.spans && kind === "isolated") {
    await writeFile(join(outDir, "pg-acquires.json"), JSON.stringify(driven.pgAcquires));
  }
  // #1519: RPC frame stages per replica and phase, beside the per-call kernel traces.
  if (infra.diagnostics && kind === "isolated") {
    await writeFile(join(outDir, "rpc-frames.json"), JSON.stringify(await arm.rpcFrames()));
  }
  const samples = classify(driven);
  if (driven.tracedWindow) {
    state.tracedWindows[kind] = driven.tracedWindow;
    state.tracedSamples[kind] = samples.filter((sample) => sample.traced);
  }
  for (const window of config.expectationWindows) {
    state.windowSamples[kind][window] = samples.filter((sample) =>
      matchesExpectationWindow(sample, window),
    );
  }
  const { upstreamDropped, diagnostics } = await collectUpstreamAndDiagnostics({
    kind,
    arm,
    infra,
    outDir,
    samples,
    measured,
    driver: input.driver,
    diagnosticPids,
  });
  await writeArmArtifacts({ kind, outDir, capacity, measured, samples });
  if (config.stepSchedule?.burst) {
    buildBurstWindowReports({
      kind,
      replicas,
      driven,
      samples,
      measured,
      boundaries: input.boundaries,
      expected: input.expected,
      state,
    });
  }
  state.arms[kind] = {
    ...armReport(kind, replicas, driven, samples, measured, profile.name),
    ...(upstreamDropped !== undefined && { upstreamDropped }),
    ...(driven.offered.heavyRate && { heavyRate: driven.offered.heavyRate }),
    ...diagnostics,
    processes: input.processes,
  };
  if (kind === "isolated" && config.stall) {
    // The replica wrote its files when the heavy phase ended; its log holds trace-gc-nvp.
    const heavyCalls = samples.filter(
      (s) => s.ok && s.principal === "heavy" && s.replica === 0 && s.phase === "steady-b",
    ).length;
    await writeStallReport(outDir, heavyCalls);
  }
}

export async function executeArm(
  kind: ArmKind,
  config: ArmRunConfig,
  state: ArmRunState,
): Promise<DrivenResult["offered"]> {
  const { infra, profile, org, replicas, capacity, outDir, isolation, probe, log } = config;
  log(`Starting the ${kind} arm (${replicas} replicas)`);
  const arm: Arm = await startArm({
    kind,
    scale: config.scale,
    replicas,
    infra,
    workDir: outDir,
    capacity,
    ...(config.stall && { stallDirectory: join(outDir, "stall") }),
  });
  const failure: Failure = { failed: false };
  try {
    const channelProbes = await config.beforeDrive?.(arm, infra);
    const diagnosticPids = buildDiagnosticPids(infra, arm);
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
    // One cumulative read at each transition. The middle read closes steady
    // and opens burst, so even a start between periodic ticks is counted once.
    const expected = state.modelPoolWindows && arm.replicas.map(({ index }) => index);
    const boundaries: Array<PoolCut & { points: MetricPoint[] }> = [];
    const onPhase = createPhaseHandler({
      kind,
      arm,
      config,
      state,
      expected,
      boundaries,
      meter,
      driver,
      upstream,
      heavyUpstream,
      replicaReports,
    });
    log(`Driving the ${kind} arm for ${(profile.warmupMs + profile.durationMs) / 1000} s`);
    let driven: DrivenResult;
    let measured: MeasuredMonitor;
    try {
      driven = await drive({
        arm,
        infra,
        profile,
        members: org.members,
        heavyPrincipals: org.heavyPrincipals,
        seed: config.seed,
        ...(config.heavyRate !== undefined && { heavyRate: config.heavyRate }),
        ...(config.fairnessMix && { fairnessMix: config.fairnessMix }),
        ...(config.stepSchedule && { schedule: config.stepSchedule }),
        ...(infra.tracedWindow &&
          probe && {
            tracedWindow: {
              maxMs: RULES.tracedWindowMaxMs * (config.waitScale ?? 1),
              enough: tracedEnough,
            },
          }),
        onPhase,
      });
    } finally {
      meter.close();
      measured = await monitor.stop(collectKernelSummary(replicaReports));
    }
    const loadStoppedAt = performance.now();
    infra.processes.signal.throwIfAborted();
    if (kind === "isolated") {
      await collectIsolatedPostDrive({
        arm,
        infra,
        isolation,
        probe,
        capacity,
        expectationWindows: config.expectationWindows,
        state,
        loadStoppedAt,
        waitScale: config.waitScale,
        log,
      });
    }
    const processes = [
      driver,
      upstream,
      ...(heavyUpstream ? [heavyUpstream] : []),
      ...replicaReports,
    ];
    await finalizeArmResults({
      kind,
      arm,
      config,
      state,
      driven,
      measured,
      channelProbes,
      diagnosticPids,
      boundaries,
      expected,
      processes,
      driver,
    });
    if (config.scale) await config.scale.sync(`drained-${kind}`);
    if (kind === "isolated" && config.scale?.soak) {
      await config.scale.authority(arm, infra);
    } else if (kind === "isolated") {
      log("Checking revocation on the sibling replica");
      state.revocation = await probeRevocation(arm, infra, 3 * profile.budgets.revocationMs);
    }
    infra.processes.signal.throwIfAborted();
    return driven.offered;
  } catch (error) {
    noteFailure(failure, `The ${kind} arm`, error);
    throw error;
  } finally {
    await closeAfter(failure, `The ${kind} arm`, () => arm.close());
  }
}
