import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type CapacityConfig, resolveCapacity } from "@capybara-hq/kernel";
import type { LoadedSample } from "../calibration-entry.js";
import type { Sample, StepSchedule } from "../driver.js";
import type { IsolationProfile } from "../environment.js";
import {
  averagePressure,
  type Calibration,
  CHAIN_KINDS,
  canonicalJson,
  checkCalibration,
  computeExpectation,
  driftBeyondPath,
  expectationRulesHash,
  laneStopCheck,
  leakCheck,
  type PathVariant,
  pathStats,
  pinnedVariant,
  postRunVariant,
  recalibrationDrift,
  type SealedExpectations,
  sealExpectations,
  sha256,
  tailCount,
  windowValidity,
} from "../expectation.js";
import {
  attributableSamples,
  childCodingGaps,
  type ExpectationReport,
  type ExpectationWindow,
  judgeExpectationWindow,
  kindSamples,
  LATENCY_ROWS,
  TAIL_KINDS,
} from "../expectation-run.js";
import type { Infra } from "../infra.js";
import type { IsolationLoadProfile } from "../profile.js";
import {
  type BudgetResult,
  brokenReason,
  checkFairness,
  evaluateBudgets,
  type IsolationLoadReport,
  overheadOf,
} from "../report.js";
import { summarize } from "../stats.js";
import type { ArmRunState, DrivenResult } from "./arm-diagnostics.js";
import { hostInfo, NOT_MEASURED, NOTES, writeReport } from "./probes.js";
import { type ExpectationWindowName, evaluateWindowBudgets, projectScale400 } from "./windows.js";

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

export async function sealControlExpectations(input: {
  outDir: string;
  calibration: Calibration;
  expectationWindows: readonly ExpectationWindowName[];
  controlChainSamples: Partial<Record<ExpectationWindowName, LoadedSample[]>>;
}): Promise<Partial<Record<ExpectationWindowName, SealedExpectations>>> {
  const { outDir, calibration, expectationWindows, controlChainSamples } = input;
  // E and its inputs are written, with their SHA-256, before the isolated arm starts.
  const calibrationSha256 = sha256(canonicalJson(calibration));
  const sealed: Partial<Record<ExpectationWindowName, SealedExpectations>> = {};
  for (const window of expectationWindows) {
    const loaded = controlChainSamples[window] ?? [];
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
    join(outDir, "expectations.json"),
    `${JSON.stringify(Object.values(sealed), null, 2)}\n`,
  );
  return sealed;
}

function warmP95(samples: readonly Sample[]): number | null {
  return summarize(kindSamples(samples, "warm").map((c) => c.ms)).p95;
}

function buildTracedWindowSummary(
  state: ArmRunState,
  expectationWindows: readonly ExpectationWindowName[],
) {
  const traced = state.tracedWindows.isolated;
  if (!traced) return undefined;
  const usableTraced = attributableSamples(state.tracedSamples.isolated ?? []);
  return {
    durationMs: traced.end - traced.start,
    complete: traced.complete,
    tails: Object.fromEntries(
      TAIL_KINDS.map((kind) => [kind, tailCount(kindSamples(usableTraced, kind).map((c) => c.ms))]),
    ) as Record<(typeof TAIL_KINDS)[number], number>,
    controlP95: warmP95(state.tracedSamples.control ?? []),
    verdictControlP95: warmP95(
      expectationWindows.flatMap((window) => state.windowSamples.control[window] ?? []),
    ),
  };
}

interface ExpectationEvaluation {
  expectations: ExpectationReport | undefined;
  judgedWindows: ExpectationWindow[];
  variants: PathVariant[];
  hardReasons: string[];
  softReasons: string[];
  path: ReturnType<typeof pathStats>;
  laneStop: ReturnType<typeof laneStopCheck>;
}

function buildExpectationEvaluation(input: {
  mode: "formal" | "ci";
  before: Calibration | undefined;
  after: Calibration | undefined;
  state: ArmRunState;
  expectationWindows: readonly ExpectationWindowName[];
  extraHardReasons: readonly string[];
}): ExpectationEvaluation {
  const { mode, before, after, state, expectationWindows, extraHardReasons } = input;
  const judgedWindows: ExpectationWindow[] = [];
  // The reasons no variant can judge again make the run no data outright; a ratio above its pin
  // and a drifted path p50 are judged again with the other values, and void the run only when a
  // verdict flips (coordinator ruling on the 4.3a gate round, 2026-12-19).
  let variants: PathVariant[] = [];
  let hardReasons: string[] = [];
  let softReasons: string[] = [];
  const path = before ? pathStats(before.path) : {};
  const laneStop = laneStopCheck(state.laneStops);
  // T_c and the tails' source: the sub-window, or the windows themselves (a diagnostics run);
  // the calls without the child's frame coding report are left out of both, and counted
  const tcSource = state.tracedSamples.isolated ?? state.windowSamples.isolated.run ?? [];
  const gaps = childCodingGaps(tcSource);
  const tracedWindow = buildTracedWindowSummary(state, expectationWindows);
  let expectations: ExpectationReport | undefined;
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
      ...extraHardReasons,
      ...beforeCheck.reasons.filter((reason) => !aboveOnly(reason)),
      ...(beyond.length > 0
        ? [`the recalibration after the run moved more than its pin (${beyond.join(", ")})`]
        : []),
      ...(state.subscriberFaults.length > 0
        ? [`a diagnostics subscriber threw: ${state.subscriberFaults.join("; ")}`]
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
  return { expectations, judgedWindows, variants, hardReasons, softReasons, path, laneStop };
}

function judgeWindowExpectations(input: {
  window: ExpectationWindowName;
  budgets: BudgetResult[];
  calibration: { usable: boolean; reasons: string[] };
  record: boolean;
  calibrationFailure: string | undefined;
  before: Calibration | undefined;
  sealed: Partial<Record<ExpectationWindowName, SealedExpectations>>;
  evaluation: ExpectationEvaluation;
  profile: IsolationLoadProfile;
  state: ArmRunState;
  controlP95: Partial<Record<ExpectationWindowName, number | null>>;
  firstControlP95: Partial<Record<ExpectationWindowName, number | null>> | undefined;
}): { budgets: BudgetResult[]; flips: string[] } {
  const { window, budgets, calibrationFailure, sealed, evaluation, state, controlP95 } = input;
  const seal = sealed[window];
  if (calibrationFailure !== undefined) {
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
  }
  if (!evaluation.expectations || !seal || !input.before) return { budgets, flips: [] };
  const cpuPressure = averagePressure(
    state.pressure[window]?.start ?? null,
    state.pressure[window]?.end ?? null,
  );
  const { laneStop } = evaluation;
  const judged = judgeExpectationWindow({
    budgets,
    reference: input.profile.budgets,
    window: {
      window,
      sealed: seal,
      isolatedChainSamples: state.chainSamples.isolated[window]?.length ?? 0,
      validity: windowValidity({
        controlP95: controlP95[window] ?? null,
        firstControlP95: input.firstControlP95?.[window] ?? controlP95[window] ?? null,
        cpuPressure,
        // a lane stop at or over the grace makes the step invalid, never silently leak-free:
        // it runs again (ruling on #2287)
        ...(!laneStop.ok && laneStop.maxMs !== null && { laneStopMs: laneStop.maxMs }),
      }),
      leak: leakCheck(
        state.leakStart[window] ?? NOT_MEASURED,
        state.leakAfter ?? NOT_MEASURED,
        state.laneRise[window],
      ),
    },
    calibration: input.calibration,
    isolatedSamples: state.windowSamples.isolated[window] ?? [],
    controlSamples: state.windowSamples.control[window] ?? [],
    ...(state.tracedSamples.isolated && { tracedSamples: state.tracedSamples.isolated }),
    path: evaluation.path,
    variants: evaluation.variants,
  });
  if (input.record) evaluation.judgedWindows.push(judged.window);
  return { budgets: judged.budgets, flips: judged.flips };
}

function selectJudgedBases(
  burstWindows: boolean,
  bases: { steady: BudgetResult[]; burst: BudgetResult[] } | undefined,
  correctnessOnly: boolean | undefined,
  wholeRun: BudgetResult[],
): Array<[ExpectationWindowName, BudgetResult[]]> {
  if (burstWindows) {
    if (!bases) return [];
    return [
      ["steady", bases.steady],
      ["burst", bases.burst],
    ];
  }
  if (correctnessOnly) return [];
  return [["run", wholeRun]];
}

function resolveRunBudgets(
  profile: IsolationLoadProfile,
  burstWindows: boolean,
  wholeRun: BudgetResult[],
  final: Map<ExpectationWindowName, BudgetResult[]>,
): BudgetResult[] {
  if (!profile.correctnessOnly && !burstWindows) return final.get("run") ?? wholeRun;
  return wholeRun.map((budget) => {
    if (
      burstWindows &&
      budget.status !== "SKIPPED" &&
      LATENCY_ROWS.some((row) => row.id === budget.id)
    ) {
      return {
        ...budget,
        status: "SKIPPED" as const,
        note: "judged per window against the hardware-derived expectation",
      };
    }
    return budget;
  });
}

export interface FinalizeRunInput {
  profile: IsolationLoadProfile;
  org: { name: string; members: number; heavyPrincipals: number };
  replicas: number;
  seed: number;
  capacity: CapacityConfig;
  outDir: string;
  startedAt: Date;
  source: { checkout: string | null; mainBase: string | null };
  infra: Infra;
  isolation: IsolationProfile | undefined;
  isolationReason: string | undefined;
  services: NonNullable<IsolationLoadReport["services"]>;
  mode: "formal" | "ci";
  burstWindows: boolean;
  expectationWindows: readonly ExpectationWindowName[];
  step:
    | {
        schedule: StepSchedule;
        minColdSamples?: number;
        minWarmSamples?: number;
      }
    | undefined;
  evidenceMode: "scale400-v1" | undefined;
  firstControlP95: Partial<Record<ExpectationWindowName, number | null>> | undefined;
  extraHardReasons: readonly string[];
  offered: DrivenResult["offered"];
  isolatedOffer: DrivenResult["offered"] | undefined;
  before: Calibration | undefined;
  after: Calibration | undefined;
  sealed: Partial<Record<ExpectationWindowName, SealedExpectations>>;
  calibrationFailure: string | undefined;
  state: ArmRunState;
}

function evaluateFinalBudgets(
  input: FinalizeRunInput,
  evaluation: ExpectationEvaluation,
  controlP95: Partial<Record<ExpectationWindowName, number | null>>,
) {
  const { profile, capacity, state } = input;
  const overhead =
    state.arms.isolated && state.arms.control
      ? overheadOf(state.arms.isolated, state.arms.control)
      : undefined;
  const resolved = resolveCapacity(capacity);
  const windowInput = {
    profile,
    windowArms: state.windowArms,
    laneStartSamples: state.laneStartSamples,
    minColdSamples: input.step?.minColdSamples,
    minWarmSamples: input.step?.minWarmSamples,
    isolationReason: input.isolationReason,
  };
  const bases =
    state.windowArms.isolated && state.windowArms.control
      ? {
          steady: evaluateWindowBudgets({ window: "steady", ...windowInput }),
          burst: evaluateWindowBudgets({ window: "burst", ...windowInput }),
        }
      : undefined;
  const fairnessChecks =
    state.arms.isolated && state.arms.control
      ? checkFairness(state.arms.isolated, state.arms.control, resolved.maxUnaryPerPrincipal)
      : undefined;
  const wholeRun = evaluateBudgets({
    profile: profile.name,
    ...(profile.correctnessOnly && { correctnessOnly: true }),
    tokensPerSecond: profile.load.model.tokensPerSecond,
    budgets: profile.budgets,
    isolated: state.arms.isolated,
    control: state.arms.control,
    overhead,
    revocation: state.revocation,
    skipReason: input.isolationReason,
  });
  // The judged windows: a ramp step judges its latency per window; any other run judges the
  // whole run (#1519).
  const judgedBases = selectJudgedBases(
    input.burstWindows,
    bases,
    profile.correctnessOnly,
    wholeRun,
  );
  const judge = (
    window: ExpectationWindowName,
    budgets: BudgetResult[],
    calibration: { usable: boolean; reasons: string[] },
    record: boolean,
  ) =>
    judgeWindowExpectations({
      window,
      budgets,
      calibration,
      record,
      calibrationFailure: input.calibrationFailure,
      before: input.before,
      sealed: input.sealed,
      evaluation,
      profile,
      state,
      controlP95,
      firstControlP95: input.firstControlP95,
    });
  // First pass, only with a variant: does any verdict flip?
  const base = { usable: evaluation.hardReasons.length === 0, reasons: evaluation.hardReasons };
  const flips =
    evaluation.variants.length > 0
      ? judgedBases.flatMap(([window, budgets]) => judge(window, budgets, base, false).flips)
      : [];
  const calibration =
    flips.length > 0
      ? {
          usable: false,
          reasons: [
            ...evaluation.hardReasons,
            `a verdict flips (${evaluation.softReasons.join("; ")})`,
          ],
        }
      : base;
  if (evaluation.expectations) {
    evaluation.expectations.usable = calibration.usable;
    evaluation.expectations.reasons = calibration.reasons;
    if (evaluation.variants.length > 0) evaluation.expectations.flips = flips;
  }
  const final = new Map(
    judgedBases.map(([window, budgets]) => [
      window,
      judge(window, budgets, calibration, true).budgets,
    ]),
  );
  const windows = bases
    ? { steady: final.get("steady") ?? bases.steady, burst: final.get("burst") ?? bases.burst }
    : undefined;
  const runBudgets = resolveRunBudgets(profile, input.burstWindows, wholeRun, final);
  return { overhead, resolved, fairnessChecks, windows, runBudgets };
}

function buildCompletedReport(
  input: FinalizeRunInput,
  evaluation: ExpectationEvaluation,
  evaluated: ReturnType<typeof evaluateFinalBudgets>,
): IsolationLoadReport {
  const { profile, org, replicas, seed, capacity, infra, isolation, state } = input;
  const { overhead, resolved, fairnessChecks, windows, runBudgets } = evaluated;
  return {
    harness: "isolation-load",
    version: 1,
    profile: profile.name,
    ...(profile.correctnessOnly && { correctnessOnly: true }),
    status: "completed",
    startedAt: input.startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    host: hostInfo(),
    isolation: isolation
      ? { available: true, image: isolation.image }
      : { available: false, reason: input.isolationReason ?? "not configured" },
    load: {
      org: org.name,
      members: org.members,
      heavyPrincipals: org.heavyPrincipals,
      replicas,
      durationMs: profile.durationMs,
      warmupMs: profile.warmupMs,
      offered: input.offered,
      ...(input.step?.schedule.burst && { burstOffered: input.step.schedule.burst.offered }),
      model: profile.load.model,
      channel: profile.load.channel,
      cold: profile.load.cold,
      seed,
    },
    capacity: { config: capacity, resolved },
    upstreamMode: infra.heavyUpstream ? "split" : "shared",
    diagnosticsEnabled: infra.diagnostics === true,
    source: input.source,
    arms: state.arms,
    ...(fairnessChecks && { fairnessChecks }),
    ...(overhead && { overhead }),
    revocation: state.revocation,
    ...(state.modelPoolWindows && { modelPoolWindows: state.modelPoolWindows }),
    ...(windows && {
      windows,
      callbackWindows: {
        steady: state.windowArms.isolated?.steady.host?.callbackPressure ?? null,
        burst: state.windowArms.isolated?.burst.host?.callbackPressure ?? null,
      },
    }),
    services: input.services,
    budgets: runBudgets,
    ...(evaluation.expectations && { expectations: evaluation.expectations }),
    ...(input.calibrationFailure !== undefined && { calibrationFailure: input.calibrationFailure }),
    notes: NOTES,
  };
}

export async function finalizeRunReport(input: FinalizeRunInput): Promise<RunResult> {
  const { outDir, infra, state } = input;
  const controlP95: Partial<Record<ExpectationWindowName, number | null>> = {};
  for (const window of input.expectationWindows) {
    const targetArm = window === "run" ? state.arms.control : state.windowArms.control?.[window];
    controlP95[window] = targetArm?.workloads.connector.warm.p95 ?? null;
  }
  const evaluation = buildExpectationEvaluation({
    mode: input.mode,
    before: input.before,
    after: input.after,
    state,
    expectationWindows: input.expectationWindows,
    extraHardReasons: input.extraHardReasons,
  });
  const evaluated = evaluateFinalBudgets(input, evaluation, controlP95);
  const report = buildCompletedReport(input, evaluation, evaluated);
  await writeReport(outDir, report);
  infra.processes.signal.throwIfAborted();
  const broken = brokenReason(report);
  const burst = input.step?.schedule.burst;
  const evidence =
    input.evidenceMode === "scale400-v1" && input.isolatedOffer && burst
      ? projectScale400(state.windowArms, {
          control: input.offered,
          isolated: input.isolatedOffer,
          burst: burst.offered,
        })
      : undefined;
  return {
    report,
    ...(broken !== undefined && { broken }),
    ...(evidence && { evidence }),
    ...(input.before && { calibration: input.before }),
    controlP95,
  };
}
