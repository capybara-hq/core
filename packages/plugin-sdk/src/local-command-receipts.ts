import { member, record, requireValid } from "./local-command-fields.js";
import type { LocalGoalAction, LocalGoalStatus } from "./local-goal-values.js";

const kinds = [
  "goal.set",
  "goal.pause",
  "goal.resume",
  "goal.clear",
  "goal.stop",
] as const satisfies readonly LocalGoalAction["kind"][];

// "no-goal" means an ordinary turn verified before Stop. "absent" is a missing goal at readback.
const goals = [
  "active",
  "paused",
  "complete",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "no-goal",
  "absent",
  "changed",
  "unknown",
] as const;
// "unchanged" means the pinned turn is still running. A successor is never the interrupt target.
const turns = ["interrupted", "ended", "unchanged", "successor", "unknown"] as const;

/** A terminal report. Observations alone cannot upgrade an uncertain dispatch to confirmed. */
export type LocalCommandResult =
  | { kind: LocalGoalAction["kind"]; state: "refused" | "expired" }
  | { kind: Exclude<LocalGoalAction["kind"], "goal.stop">; state: "confirmed" | "unknown" }
  | {
      kind: "goal.stop";
      state: "confirmed";
      goal: "paused" | "no-goal";
      turn: "interrupted" | "ended";
    }
  | {
      kind: "goal.stop";
      state: "unknown";
      goal: LocalGoalStatus | "no-goal" | "absent" | "changed" | "unknown";
      turn: "interrupted" | "ended" | "unchanged" | "successor" | "unknown";
    };

/** A repeated submission can return any current state, including a terminal result. */
export type LocalCommandReceipt =
  | { kind: LocalGoalAction["kind"]; state: "queued" }
  | { kind: LocalGoalAction["kind"]; state: "dispatching" }
  | LocalCommandResult;

export function parseLocalCommandReceipt(value: unknown): LocalCommandReceipt | undefined {
  try {
    const row = record(value, ["kind", "state", "goal", "turn"]);
    const kind = member(row.kind, kinds);
    const { state } = row;
    if (
      state === "queued" ||
      state === "dispatching" ||
      state === "refused" ||
      state === "expired"
    ) {
      requireValid(Object.keys(row).length === 2);
      return { kind, state };
    }
    requireValid(state === "confirmed" || state === "unknown");
    if (kind !== "goal.stop") {
      requireValid(Object.keys(row).length === 2);
      return { kind, state };
    }
    const goal = member(row.goal, goals);
    const turn = member(row.turn, turns);
    if (state === "unknown") return { kind, state, goal, turn };
    requireValid(goal === "paused" || goal === "no-goal");
    requireValid(turn === "interrupted" || turn === "ended");
    return { kind, state, goal, turn };
  } catch {
    return undefined;
  }
}

export function parseLocalCommandResult(value: unknown): LocalCommandResult | undefined {
  const receipt = parseLocalCommandReceipt(value);
  if (!receipt || receipt.state === "queued" || receipt.state === "dispatching") return undefined;
  return receipt;
}
