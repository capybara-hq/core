import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type CapacityConfig, resolveCapacity } from "@capybara-hq/kernel";
import type { Arm, ArmKind } from "../arm.js";
import type { CalibrationProbe } from "../calibration.js";
import type { LoadedSample } from "../calibration-entry.js";
import type { drive, Sample, TracedWindowResult } from "../driver.js";
import type { IsolationProfile } from "../environment.js";
import { type LaneRise, type LeakMetrics, laneReapWaitMs, RULES } from "../expectation.js";
import {
  callbackCoverage,
  type MetricPoint,
  observedServingClasses,
  type PoolCut,
  reduceModelPool,
} from "../host-metrics.js";
import { type Infra, WORKLOADS } from "../infra.js";
import { joinMcpTraffic, type McpTraffic } from "../member-stages.js";
import type { startMonitor } from "../monitor.js";
import type { Phase, ProcessReport } from "../process-metrics.js";
import type { LaneStop } from "../process-protocol.js";
import { type ArmReport, armReport, type IsolationLoadReport } from "../report.js";
import { summarizeResources, summarizeServiceProbes } from "../resource-diagnostics.js";
import type { RevocationResult } from "../revocation.js";
import { countLanes, leakMetrics, type PressureReading } from "./probes.js";
import type { ExpectationWindowName, WindowArms } from "./windows.js";

export type DrivenResult = Awaited<ReturnType<typeof drive>>;
export type MeasuredMonitor = Awaited<ReturnType<ReturnType<typeof startMonitor>["stop"]>>;

export interface ArmRunState {
  arms: Partial<Record<ArmKind, ArmReport>>;
  windowArms: WindowArms;
  modelPoolWindows: IsolationLoadReport["modelPoolWindows"];
  revocation: RevocationResult;
  chainSamples: Record<ArmKind, Partial<Record<ExpectationWindowName, LoadedSample[]>>>;
  windowSamples: Record<ArmKind, Partial<Record<ExpectationWindowName, Sample[]>>>;
  pressure: Partial<
    Record<ExpectationWindowName, { start: PressureReading | null; end: PressureReading | null }>
  >;
  leakStart: Partial<Record<ExpectationWindowName, LeakMetrics>>;
  leakAfter: LeakMetrics | undefined;
  laneRise: Partial<Record<ExpectationWindowName, LaneRise>>;
  laneStartSamples: Partial<Record<"steady" | "burst", number[]>>;
  tracedSamples: Partial<Record<ArmKind, Sample[]>>;
  tracedWindows: Partial<Record<ArmKind, TracedWindowResult>>;
  laneStops: LaneStop[];
  subscriberFaults: string[];
}

const WINDOW_PHASES: Record<ExpectationWindowName, readonly (Phase | null)[]> = {
  run: ["steady-a", "steady-b"],
  steady: ["steady-a", "steady-b"],
  burst: ["steady-b"],
};

async function waitForLaneReap(input: {
  engineSocket: string;
  baseline: number;
  loadStoppedAt: number;
  idleReapMs: number;
  waitScale: number | undefined;
  log: (line: string) => void;
}): Promise<{ lanes: number | null; afterMs: number }> {
  const deadline = input.loadStoppedAt + laneReapWaitMs(input.idleReapMs, input.waitScale);
  input.log(
    `Lanes rose: waiting up to ${Math.round((deadline - performance.now()) / 1000)} s for the idle reap`,
  );
  let lanes = await countLanes(input.engineSocket);
  while ((lanes === null || lanes > input.baseline) && performance.now() < deadline) {
    await delay(1_000);
    lanes = await countLanes(input.engineSocket);
  }
  return { lanes, afterMs: performance.now() - input.loadStoppedAt };
}

export async function collectIsolatedPostDrive(input: {
  arm: Arm;
  infra: Infra;
  isolation: IsolationProfile | undefined;
  probe: CalibrationProbe | undefined;
  capacity: CapacityConfig;
  expectationWindows: readonly ExpectationWindowName[];
  state: ArmRunState;
  loadStoppedAt: number;
  waitScale: number | undefined;
  log: (line: string) => void;
}): Promise<void> {
  const { arm, infra, isolation, probe, state, expectationWindows, waitScale, log } = input;
  if (probe && isolation) {
    // The leak check reads the resources again 30 s after the burst ends (#1519).
    const leakDelayMs = RULES.leakDelayMs * (waitScale ?? 1);
    log(`Leak check in ${leakDelayMs / 1000} s`);
    await delay(leakDelayMs);
    state.leakAfter = await leakMetrics(arm, isolation.engineSocket, infra.pgAdminUrl);
  }
  // Every lane start with its reason and the phase it completed in (#1519): the lane start
  // rows' raw samples and the leak check's pressure starts.
  const starts = await arm.laneStarts();
  state.laneStartSamples.steady = starts
    .filter((s) => s.phase === "steady-a")
    .map((s) => s.milliseconds);
  state.laneStartSamples.burst = starts
    .filter((s) => s.phase === "steady-b")
    .map((s) => s.milliseconds);
  if (probe && isolation && state.leakAfter) {
    const leakAfterLanes = state.leakAfter.lanes;
    const risen = expectationWindows.filter((window) => {
      const a = state.leakStart[window]?.lanes;
      return a != null && leakAfterLanes != null && leakAfterLanes > a * (1 + RULES.leakRise);
    });
    if (risen.length > 0) {
      // A lane-count rise is no leak when the extra lanes are pressure starts that the idle
      // reaper stops in time (coordinator ruling on the 4.3a gate round): wait for the
      // count to come back, bounded by the idle reap interval after the load stopped.
      const idleReapMs = resolveCapacity(input.capacity).idleReapMs;
      const baseline = Math.min(...risen.map((window) => state.leakStart[window]?.lanes ?? 0));
      const reaped = await waitForLaneReap({
        engineSocket: isolation.engineSocket,
        baseline,
        loadStoppedAt: input.loadStoppedAt,
        idleReapMs,
        waitScale,
        log,
      });
      for (const window of risen) {
        state.laneRise[window] = {
          pressureStarts: starts.filter(
            (s) => s.reason === "pressure" && WINDOW_PHASES[window].includes(s.phase),
          ).length,
          reaped,
          idleReapMs,
        };
      }
    }
  }
  // every idle reap the replicas observed, for the step's lane stop check (ruling on #2287)
  state.laneStops = (await arm.laneStops()).map(({ reapedAt, goneAt }) => ({ reapedAt, goneAt }));
}

function mergeUpstreamVisits(
  shared: { visits: Omit<McpTraffic, "role">[]; dropped: number },
  heavy: { visits: Omit<McpTraffic, "role">[]; dropped: number } | undefined,
): { traffic: McpTraffic[]; dropped: number } {
  const traffic: McpTraffic[] = [
    ...shared.visits.map((visit) => ({ ...visit, role: "upstream" as const })),
    ...(heavy?.visits ?? []).map((visit) => ({
      ...visit,
      role: "heavy-upstream" as const,
    })),
  ];
  return { traffic, dropped: shared.dropped + (heavy?.dropped ?? 0) };
}

export async function collectUpstreamAndDiagnostics(input: {
  kind: ArmKind;
  arm: Arm;
  infra: Infra;
  outDir: string;
  samples: Sample[];
  measured: MeasuredMonitor;
  driver: ProcessReport;
  diagnosticPids: Record<string, number> | undefined;
}): Promise<{
  upstreamDropped: number | undefined;
  diagnostics: Pick<ArmReport, "serviceProbes" | "resourceDiagnostics">;
}> {
  const { kind, arm, infra, outDir, samples, measured, driver, diagnosticPids } = input;
  if (infra.diagnostics) {
    const [shared, heavy, probes] = await Promise.all([
      infra.upstream.request("upstreamObservations", undefined),
      infra.heavyUpstream?.request("upstreamObservations", undefined),
      arm.serviceProbes(),
    ]);
    const { traffic, dropped } = mergeUpstreamVisits(shared, heavy);
    joinMcpTraffic(samples, traffic, dropped);
    const lanePressure =
      measured.laneCpu?.flatMap(({ laneId, at, diagnostics: values }) =>
        values ? [{ laneId, at, ...values }] : [],
      ) ?? [];
    const diagnostics: Pick<ArmReport, "serviceProbes" | "resourceDiagnostics"> = {
      serviceProbes: summarizeServiceProbes(probes),
      resourceDiagnostics: summarizeResources(
        measured.diagnostics ?? [],
        lanePressure,
        driver.phases,
        Object.keys(diagnosticPids ?? {}),
      ),
    };
    await writeFile(
      join(outDir, `resources-${kind}.json`),
      JSON.stringify({
        snapshots: measured.diagnostics,
        lanePressure,
        probes,
      }),
    );
    await writeFile(
      join(outDir, `upstream-${kind}.jsonl`),
      traffic.map((visit) => JSON.stringify(visit)).join("\n"),
    );
    return { upstreamDropped: dropped, diagnostics };
  }
  if (infra.tracedWindow) {
    // the traced calls' upstream time, for the net handler's T_c
    const [shared, heavy] = await Promise.all([
      infra.upstream.request("upstreamObservations", undefined),
      infra.heavyUpstream?.request("upstreamObservations", undefined),
    ]);
    const { traffic, dropped } = mergeUpstreamVisits(shared, heavy);
    joinMcpTraffic(samples, traffic, dropped);
  }
  return { upstreamDropped: undefined, diagnostics: {} };
}

export async function writeArmArtifacts(input: {
  kind: ArmKind;
  outDir: string;
  capacity: CapacityConfig;
  measured: MeasuredMonitor;
  samples: Sample[];
}): Promise<void> {
  const { kind, outDir, capacity, measured, samples } = input;
  if (kind === "isolated" && capacity.laneClass === "auto") {
    const manifest = {
      requested: capacity.laneClass,
      observedByPlugin: observedServingClasses(measured.host),
    };
    await writeFile(join(outDir, "lane-manifest.json"), JSON.stringify(manifest, null, 2));
  }
  // Raw cgroup counters, so lane CPU can be recomputed over any interval from the artifact.
  if (measured.laneCpu?.length) {
    await writeFile(
      join(outDir, `lane-cpu-${kind}.jsonl`),
      measured.laneCpu
        .map(({ diagnostics: _pressure, ...counters }) => JSON.stringify(counters))
        .join("\n"),
    );
  }
  await writeFile(
    join(outDir, `samples-${kind}.jsonl`),
    samples.map((sample) => JSON.stringify(sample)).join("\n"),
  );
}

export function buildBurstWindowReports(input: {
  kind: ArmKind;
  replicas: number;
  driven: DrivenResult;
  samples: Sample[];
  measured: MeasuredMonitor;
  boundaries: Array<PoolCut & { points: MetricPoint[] }>;
  expected: number[] | undefined;
  state: ArmRunState;
}): void {
  const { kind, replicas, driven, samples, measured, boundaries, expected, state } = input;
  // Each window's own time bounds, so its host metrics (rejections, cold waits, lane
  // starts) are that window's, not the whole step's (2.7a review L1).
  const burstAt = driven.heavyStartedAt ?? driven.window.end;
  const [a, b, c] = boundaries;
  if (kind === "isolated" || expected) {
    if (!a || !b || !c) throw new Error("Missing ramp metric boundary");
    if (state.modelPoolWindows && expected) {
      const cuts = [a, b, c] as const;
      state.modelPoolWindows[kind] = {
        ...reduceModelPool(expected, cuts),
        ...(kind === "isolated" && {
          callbackCoverage: callbackCoverage(expected, cuts, WORKLOADS.model.plugin),
        }),
      };
    }
  }
  const [start, shared, end] = boundaries.map(({ points }) => points);
  state.windowArms[kind] = {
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
