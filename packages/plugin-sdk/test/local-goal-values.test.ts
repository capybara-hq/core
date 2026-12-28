import { describe, expect, it, vi } from "vitest";
import {
  parseLocalGoalAction as action,
  type LocalGoalAction,
  type LocalGoalObservation,
  parseLocalGoalObservation as observation,
} from "../src/local-goal-values.js";

const goal = {
  state: "present",
  status: "active",
  objective: "Review the change",
  timeUsedSeconds: 0,
  tokensUsed: 100,
} satisfies LocalGoalObservation;
const set = { kind: "goal.set", objective: goal.objective } satisfies LocalGoalAction;

describe("local goal observations", () => {
  it("distinguishes lack of evidence, verified absence and closed unavailable reasons", () => {
    for (const state of ["unknown", "absent"]) {
      expect(observation({ state })).toStrictEqual({ state });
      expect(observation({ state, reason: "denied" })).toBeUndefined();
      expect(observation({ ...goal, state })).toBeUndefined();
    }
    for (const reason of ["unsupported", "disconnected", "stale", "pending-decision", "denied"]) {
      const value = { state: "unavailable", reason };
      expect(observation(value)).toStrictEqual(value);
      expect(observation({ ...value, objective: "stale" })).toBeUndefined();
    }
    expect(observation({ state: "unavailable" })).toBeUndefined();
    expect(observation({ state: "unavailable", reason: "driver error" })).toBeUndefined();
    expect(observation({ state: "missing" })).toBeUndefined();
    expect(observation({ ...goal, reason: "denied" })).toBeUndefined();
  });

  it("copies distinct Codex states and requires both nonnegative usage counters", () => {
    for (const status of [
      "active",
      "paused",
      "complete",
      "blocked",
      "usageLimited",
      "budgetLimited",
    ]) {
      const value = { ...goal, status, tokensUsed: Number.MAX_SAFE_INTEGER };
      expect(observation(value)).toStrictEqual(value);
      expect(observation(value)).not.toBe(value);
    }
    for (const status of ["completed", "failed", "unknown", null, ["active"]]) {
      expect(observation({ ...goal, status })).toBeUndefined();
    }
    for (const field of Object.keys(goal)) {
      const partial: Record<string, unknown> = { ...goal };
      delete partial[field];
      expect(observation(partial)).toBeUndefined();
    }
    for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, "0"]) {
      expect(observation({ ...goal, tokensUsed: bad })).toBeUndefined();
      expect(observation({ ...goal, timeUsedSeconds: bad })).toBeUndefined();
    }
  });
});

describe("local goal actions", () => {
  it("requires explicit clear confirmation and takes no pause, resume or stop arguments", () => {
    const clear = { kind: "goal.clear", confirm: true } satisfies LocalGoalAction;
    expect(action(clear)).toStrictEqual(clear);
    expect(action({ kind: clear.kind })).toBeUndefined();
    for (const confirm of [false, "true", 1, null]) {
      expect(action({ ...clear, confirm })).toBeUndefined();
    }
    for (const kind of ["goal.pause", "goal.resume", "goal.stop"]) {
      expect(action({ kind })).toStrictEqual({ kind });
      expect(action({ kind, confirm: true })).toBeUndefined();
      expect(action({ kind, tokenBudget: 1 })).toBeUndefined();
      expect(action({ ...set, kind })).toBeUndefined();
    }
    expect(action({ ...clear, objective: "replacement" })).toBeUndefined();
    expect(action({ ...set, confirm: true })).toBeUndefined();
    for (const kind of ["goal.set", "goal.read", "goal.reset", "stop", "thread/goal/set"]) {
      expect(action({ kind })).toBeUndefined();
    }
  });
});

describe("local goal value boundaries", () => {
  it("preserves exact text up to 4096 UTF-8 bytes and rejects invalid objectives", () => {
    const limit = "🐾".repeat(1024);
    for (const objective of [limit, "  /goal e\u0301\r\n\tline two "]) {
      expect(action({ ...set, objective })).toStrictEqual({ ...set, objective });
      expect(observation({ ...goal, objective })).toStrictEqual({ ...goal, objective });
    }
    for (const objective of [null, 1, "", " \n\t", "x\0", "\ud800", "a\udfff", `${limit}a`]) {
      expect(action({ ...set, objective })).toBeUndefined();
      expect(observation({ ...goal, objective })).toBeUndefined();
    }
  });

  it("only accepts a positive safe integer as an optional budget", () => {
    expect(action(set)).toStrictEqual(set);
    expect(action(set)).not.toBe(set);
    for (const tokenBudget of [1, Number.MAX_SAFE_INTEGER]) {
      expect(action({ ...set, tokenBudget })).toStrictEqual({ ...set, tokenBudget });
      expect(observation({ ...goal, tokenBudget })).toStrictEqual({ ...goal, tokenBudget });
    }
    for (const tokenBudget of [undefined, null, 0, -1, 1.5, Infinity, NaN, 2 ** 53, "1"]) {
      expect(action({ ...set, tokenBudget })).toBeUndefined();
      expect(observation({ ...goal, tokenBudget })).toBeUndefined();
    }
  });

  it("rejects metadata, hidden properties and accessors without invoking them", () => {
    for (const [parse, value] of [
      [action, set],
      [observation, goal],
    ] as const) {
      const get = vi.fn(() => "text");
      for (const key of [
        "threadId",
        "turnId",
        "accountId",
        "method",
        "revision",
        "origin",
        "error",
        Symbol(),
      ]) {
        expect(parse({ ...value, [key]: "extra" })).toBeUndefined();
      }
      for (const bad of [
        null,
        [],
        Object.create(value),
        Object.assign(Object.create({ inherited: true }), value),
        Object.defineProperty({ ...value }, "objective", { enumerable: false }),
        Object.defineProperty({ ...value }, "objective", { get }),
        new Proxy(value, {
          ownKeys() {
            throw Error("private");
          },
        }),
      ])
        expect(parse(bad)).toBeUndefined();
      expect(get).not.toHaveBeenCalled();
    }
  });
});
