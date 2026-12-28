import { LANE_STOP_INVALID, type LeakCheck, type TailRow, type WindowValidity } from "./checks.js";
import type { Expectation } from "./formula.js";

export type LatencyStatus = "PASS" | "MISS" | "invalid: host saturated" | typeof LANE_STOP_INVALID;

export interface LatencyVerdict {
  status: LatencyStatus;
  /** The judged limit, E_q; null when it could not be computed. */
  expectation: number | null;
  reasons: string[];
  /** Why a row passed without E (nothing added). */
  note?: string;
}

interface JudgeLatencyInput {
  quantile: "p95" | "p99";
  added: number | null;
  expectation: Expectation | undefined;
  calibration: { usable: boolean; reasons: string[] };
  validity: WindowValidity;
  floors?: { isolated: number; control: number; minimum: number };
  leak: LeakCheck["status"];
  pathStages: "pass" | "miss" | "no data";
  tails: readonly Pick<TailRow, "verdict">[];
  /**
   * The row passes when isolation added nothing: a measured added value at or below zero (the
   * model first delta, coordinator ruling on the 4.3a gate round). E, the calibration, `T_c` and
   * the tails explain added time, so none of them is needed; the window's validity, its sample
   * floors and the leak check still apply.
   */
  nothingAddedPasses?: boolean;
}

function selectExpectationLimit(
  expectation: Expectation | undefined,
  quantile: "p95" | "p99",
): number | null {
  if (!expectation) return null;
  return quantile === "p95" ? expectation.e95 : expectation.e99;
}

function pushFloorAndLeakReasons(
  floors: JudgeLatencyInput["floors"],
  leak: LeakCheck["status"],
  reasons: string[],
): void {
  if (floors) {
    const { isolated, control, minimum } = floors;
    if (isolated < minimum || control < minimum)
      reasons.push(`no data: isolated N=${isolated}, control N=${control}, fewer than ${minimum}`);
  }
  if (leak !== "pass") reasons.push(leak === "leak" ? "leak" : "no data: leak check");
}

function judgeNothingAdded(input: JudgeLatencyInput, e: number | null): LatencyVerdict {
  const reasons: string[] = [];
  pushFloorAndLeakReasons(input.floors, input.leak, reasons);
  if (reasons.length === 0) {
    return {
      status: "PASS",
      expectation: e,
      reasons: [],
      note: "nothing added: isolated at or below the control",
    };
  }
  return { status: "MISS", expectation: e, reasons };
}

function collectLatencyReasons(input: JudgeLatencyInput, e: number | null): string[] {
  const reasons: string[] = [];
  if (!input.calibration.usable)
    reasons.push(`no data: calibration (${input.calibration.reasons.join("; ")})`);
  if (input.validity.status === "no data")
    reasons.push(`no data: validity (${input.validity.reason ?? "unknown"})`);
  if (!input.expectation) reasons.push("no data: no expectation");
  else if (input.expectation.noData) reasons.push(`no data: ${input.expectation.noData}`);
  pushFloorAndLeakReasons(input.floors, input.leak, reasons);
  if (input.added === null) reasons.push("no data: no measured added value");
  else if (e !== null && input.added > e) reasons.push("added value above E");
  if (input.pathStages !== "pass")
    reasons.push(input.pathStages === "miss" ? "T_c above L_c" : "no data: T_c");
  const own = input.tails.filter((t) => t.verdict === "own").length;
  const unattributed = input.tails.filter((t) => t.verdict === "unattributed").length;
  if (own > 0) reasons.push(`${own} tail sample(s) our own`);
  if (unattributed > 0) reasons.push(`${unattributed} tail sample(s) unattributed`);
  return reasons;
}

/**
 * A latency row of a window. It is judged only when the calibration is usable, the window valid
 * and E computed; then it passes when the added quantile is at most E_q, the sample floors hold,
 * no leak, the path stages are within L_c and no tail sample is ours or unattributed. An invalid
 * window is never a pass.
 */
export function judgeLatency(input: JudgeLatencyInput): LatencyVerdict {
  const e = selectExpectationLimit(input.expectation, input.quantile);
  if (input.validity.status === "invalid: host saturated")
    return {
      status: "invalid: host saturated",
      expectation: e,
      reasons: [input.validity.reason ?? "host saturated"],
    };
  if (input.validity.status === LANE_STOP_INVALID)
    return {
      status: LANE_STOP_INVALID,
      expectation: e,
      reasons: [input.validity.reason ?? "lane stop over grace"],
    };
  if (input.nothingAddedPasses && input.added !== null && input.added <= 0)
    return judgeNothingAdded(input, e);
  const reasons = collectLatencyReasons(input, e);
  return { status: reasons.length === 0 ? "PASS" : "MISS", expectation: e, reasons };
}
