const statuses = [
  "active",
  "paused",
  "complete",
  "blocked",
  "usageLimited",
  "budgetLimited",
] as const;
const reasons = ["unsupported", "disconnected", "stale", "pending-decision", "denied"] as const;

interface GoalInput {
  objective: string;
  tokenBudget?: number;
}

/** Owner-visible evidence only. The driver retains thread and goal identity. */
export type LocalGoalObservation =
  | { state: "unknown" }
  | { state: "unavailable"; reason: (typeof reasons)[number] }
  | { state: "absent" }
  | (GoalInput & {
      state: "present";
      status: (typeof statuses)[number];
      timeUsedSeconds: number;
      tokensUsed: number;
    });

/** A normalized value alone grants no authority to perform an action. */
export type LocalGoalAction =
  | (GoalInput & { kind: "goal.set" })
  | { kind: "goal.pause" }
  | { kind: "goal.resume" }
  | { kind: "goal.clear"; confirm: true }
  | { kind: "goal.stop" };

function requireValid(test: unknown): asserts test {
  if (!test) throw new TypeError("Invalid local goal value");
}

// Snapshot only enumerable own data. Undefined and hidden fields disappear in transit.
function data(value: object, key: PropertyKey): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  requireValid(d?.enumerable && Object.hasOwn(d, "value") && d.value !== undefined);
  return d.value;
}

function record(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  requireValid(value !== null && typeof value === "object" && !Array.isArray(value));
  const proto = Object.getPrototypeOf(value);
  requireValid(proto === Object.prototype || proto === null);
  const keys = Reflect.ownKeys(value);
  requireValid(keys.length <= allowed.length);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    requireValid(typeof key === "string" && allowed.includes(key));
    result[key] = data(value, key);
  }
  return result;
}

function member<T extends string>(value: unknown, allowed: readonly T[]): T {
  const match = allowed.find((item) => item === value);
  requireValid(match);
  return match;
}

function count(value: unknown): number {
  requireValid(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

function input({ objective, tokenBudget }: Record<string, unknown>): GoalInput {
  requireValid(
    typeof objective === "string" &&
      objective.length <= 4096 &&
      Buffer.byteLength(objective) <= 4096,
  );
  requireValid(objective.trim() && !objective.includes("\0") && !/\p{Cs}/u.test(objective));
  if (tokenBudget === undefined) return { objective };
  const budget = count(tokenBudget);
  requireValid(budget > 0);
  return { objective, tokenBudget: budget };
}

export function parseLocalGoalObservation(value: unknown): LocalGoalObservation | undefined {
  try {
    const row = record(value, [
      "state",
      "reason",
      "objective",
      "tokenBudget",
      "status",
      "timeUsedSeconds",
      "tokensUsed",
    ]);
    const size = Object.keys(row).length;
    if (row.state === "unknown" || row.state === "absent") {
      requireValid(size === 1);
      return { state: row.state };
    }
    if (row.state === "unavailable") {
      requireValid(size === 2);
      return { state: row.state, reason: member(row.reason, reasons) };
    }
    requireValid(row.state === "present" && row.reason === undefined);
    return {
      state: row.state,
      ...input(row),
      status: member(row.status, statuses),
      timeUsedSeconds: count(row.timeUsedSeconds),
      tokensUsed: count(row.tokensUsed),
    };
  } catch {
    return undefined;
  }
}

export function parseLocalGoalAction(value: unknown): LocalGoalAction | undefined {
  try {
    const row = record(value, ["kind", "objective", "tokenBudget", "confirm"]);
    if (row.kind === "goal.set") {
      requireValid(row.confirm === undefined);
      return { kind: row.kind, ...input(row) };
    }
    if (row.kind === "goal.clear") {
      requireValid(Object.keys(row).length === 2 && row.confirm === true);
      return { kind: row.kind, confirm: true };
    }
    requireValid(Object.keys(row).length === 1);
    return { kind: member(row.kind, ["goal.pause", "goal.resume", "goal.stop"] as const) };
  } catch {
    return undefined;
  }
}
