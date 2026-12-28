import type { ArmKind } from "../arm.js";
import type { Sample, StepSchedule } from "../driver.js";
import type { OfferedLoad } from "../load-model.js";
import type { Phase } from "../process-metrics.js";
import type { IsolationLoadProfile } from "../profile.js";
import { type ArmReport, type BudgetResult, evaluateBudgets, overheadOf } from "../report.js";
import { percentile } from "../stats.js";

/** A window the expectation judges: a ramp step's steady and burst windows, else the whole run. */
export type ExpectationWindowName = "run" | "steady" | "burst";

export type WindowArms = Partial<Record<ArmKind, { steady: ArmReport; burst: ArmReport }>>;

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

export function windowDurationMs(
  window: ExpectationWindowName,
  schedule: StepSchedule | undefined,
  defaultMs: number,
): number {
  if (window === "steady") return schedule?.steadyMs ?? defaultMs;
  if (window === "burst") return schedule?.burst?.durationMs ?? defaultMs;
  return defaultMs;
}

export function openingExpectationWindow(
  phase: Phase | null,
  expectationWindows: readonly ExpectationWindowName[],
  burstWindows: boolean,
): ExpectationWindowName | undefined {
  if (phase === "steady-a") return expectationWindows[0];
  if (phase === "steady-b" && burstWindows) return "burst";
  return undefined;
}

export function matchesExpectationWindow(sample: Sample, window: ExpectationWindowName): boolean {
  if (window === "steady") return sample.phase === "steady-a";
  if (window === "burst") return sample.phase === "steady-b";
  return sample.phase === "steady-a" || sample.phase === "steady-b";
}

export function evaluateWindowBudgets(input: {
  window: "steady" | "burst";
  profile: IsolationLoadProfile;
  windowArms: WindowArms;
  laneStartSamples: Partial<Record<"steady" | "burst", number[]>>;
  minColdSamples: number | undefined;
  minWarmSamples: number | undefined;
  isolationReason: string | undefined;
}): BudgetResult[] {
  const { window, profile, windowArms, laneStartSamples } = input;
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
    skipReason: input.isolationReason,
  });
  const judged = judgeWindow(budgets, {
    cold: isolatedWindow?.workloads.connector.cold.count ?? 0,
    minimum: input.minColdSamples ?? COLD_P99_MIN_SAMPLES,
    warm: isolatedWindow?.workloads.connector.warm.count ?? 0,
    controlWarm: controlWindow?.workloads.connector.warm.count ?? 0,
    warmMinimum: input.minWarmSamples ?? WARM_P99_MIN_SAMPLES,
    laneStarts: isolatedWindow?.host?.laneStarts.total,
    laneObservations: isolatedWindow?.host?.laneStarts.seconds.count,
  });
  return withRawLaneStarts(
    judged,
    laneStartSamples[window],
    isolatedWindow?.host?.laneStarts.total,
  );
}
