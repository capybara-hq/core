import type { Budgets } from "../profile.js";
import type { RevocationResult } from "../revocation.js";
import { round } from "../stats.js";
import { appliesToStep, modelBasis, ms, ratio, reasons, shortWindow } from "./helpers.js";
import {
  type ArmReport,
  type BudgetResult,
  FAIRNESS_RISE_LIMIT,
  type IsolationLoadReport,
  LANE_STOP,
  MAX_CROSSING_SHARE,
  type Overhead,
  SATURATED,
} from "./types.js";

const CORRECTNESS_ONLY = "smoke: correctness only";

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
): string | undefined {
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

type AtMostFn = (
  id: string,
  label: string,
  limit: number,
  unit: BudgetResult["unit"],
  value: number | null | undefined,
  note?: string,
) => BudgetResult;

function createAtMost(
  isolated: ArmReport | undefined,
  overhead: Overhead | undefined,
  skipped: string,
): AtMostFn {
  return (id, label, limit, unit, value, note) => {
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
}

function evaluateRevocationBudget(
  isolated: ArmReport | undefined,
  revocation: RevocationResult,
  limitMs: number,
  skipped: string,
  atMost: AtMostFn,
): BudgetResult {
  const revocationTarget = `<= ${limitMs} ms`;
  if (!isolated) {
    return {
      id: "revocation",
      label: "Revocation on the sibling replica",
      target: revocationTarget,
      value: null,
      unit: "ms",
      status: "SKIPPED",
      note: skipped,
    };
  }
  if (revocation.status === "skipped") {
    return {
      id: "revocation",
      label: "Revocation on the sibling replica",
      target: revocationTarget,
      value: null,
      unit: "ms",
      status: "SKIPPED",
      note: revocation.reason,
    };
  }
  return atMost(
    "revocation",
    "Revocation on the sibling replica",
    limitMs,
    "ms",
    revocation.latencyMs === null ? null : round(revocation.latencyMs),
    revocation.latencyMs === null
      ? `no refusal within ${Math.round(revocation.waitedMs)} ms`
      : undefined,
  );
}

interface EvaluateBudgetsInput {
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
}

interface ValidityOverrideContext {
  saturated: boolean;
  controlRise: number | null | undefined;
  shortage: string | undefined;
  saturation: string | undefined;
  risk: string | undefined;
}

function applyBudgetValidityOverride(result: BudgetResult, ctx: ValidityOverrideContext): void {
  if (result.status === "SKIPPED") return;
  const model = result.id === "model-first-delta" || result.id === "model-throughput";
  if (ctx.saturated && result.id === "heavy-principal") {
    result.status = "invalid: host/harness saturated";
    result.note = `Control rose ${ratio(ctx.controlRise)}`;
  } else if (model && ctx.shortage) {
    result.status = "SKIPPED";
    result.note = ctx.shortage;
    result.value = null;
  } else if (model && ctx.saturation) {
    result.status = "invalid: host/harness saturated";
    result.note = ctx.saturation;
  } else if (model && ctx.risk) {
    result.status = "invalid: boundary sensitive";
    result.note = ctx.risk;
  }
}

function applyValidityOverrides(results: BudgetResult[], input: EvaluateBudgetsInput): void {
  const { budgets, isolated, overhead } = input;
  const controlRise = input.control?.fairness.rise;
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
  const ctx: ValidityOverrideContext = { saturated, controlRise, shortage, saturation, risk };
  for (const result of results) applyBudgetValidityOverride(result, ctx);
  if (input.correctnessOnly) {
    for (const result of results) {
      result.status = "SKIPPED";
      result.note = CORRECTNESS_ONLY;
    }
  }
}

/** Compare the measured values with advisory D3 budgets. */
export function evaluateBudgets(input: EvaluateBudgetsInput): BudgetResult[] {
  const { budgets, isolated, overhead } = input;
  const skipped = input.skipReason ?? "the isolated arm did not run";
  const atMost = createAtMost(isolated, overhead, skipped);
  const warm = isolated?.workloads.connector.warm.count ?? 0;
  const cold = isolated?.workloads.connector.cold.count ?? 0;
  const few = (count: number) => (count < 20 ? `only ${count} samples` : undefined);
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
    atMost(
      "heavy-principal",
      "Isolated member connector p95 rise",
      budgets.heavyPrincipalP95Rise,
      "ratio",
      isolated?.fairness.rise,
    ),
    evaluateRevocationBudget(isolated, input.revocation, budgets.revocationMs, skipped, atMost),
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
  ];
  applyValidityOverrides(results, input);
  return results;
}
