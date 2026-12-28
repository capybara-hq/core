import { describe, expect, it, vi } from "vitest";
import {
  type LocalCommandReceipt,
  type LocalCommandResult,
  parseLocalCommandReceipt as receipt,
  parseLocalCommandResult as result,
} from "../src/local-command-receipts.js";

const ordinary = ["goal.set", "goal.pause", "goal.resume", "goal.clear"] as const;
const stop = {
  kind: "goal.stop",
  state: "confirmed",
  goal: "paused",
  turn: "interrupted",
} satisfies LocalCommandResult;

describe("local command receipts", () => {
  it("keeps pending work separate from results and refuses premature evidence", () => {
    for (const kind of [...ordinary, "goal.stop"] as const) {
      for (const state of ["queued", "dispatching"] as const) {
        const value = { kind, state } satisfies LocalCommandReceipt;
        expect(receipt(value)).toStrictEqual(value);
        expect(receipt(value)).not.toBe(value);
        expect(result(value)).toBeUndefined();
        expect(receipt({ ...stop, kind, state })).toBeUndefined();
        expect(receipt({ ...value, success: true })).toBeUndefined();
      }
    }
  });

  it("returns the current result on a repeated request without echoing inputs", () => {
    for (const kind of ordinary) {
      for (const state of ["confirmed", "refused", "expired", "unknown"] as const) {
        const value = { kind, state } satisfies LocalCommandResult;
        for (const parse of [receipt, result]) {
          expect(parse(value)).toStrictEqual(value);
          expect(parse({ ...value, goal: "paused" })).toBeUndefined();
          expect(parse({ ...value, turn: "interrupted" })).toBeUndefined();
          expect(parse({ ...value, confirm: true })).toBeUndefined();
        }
      }
    }
  });
});

describe("local Stop results", () => {
  it("retains independent observations even when only one effect was observed", () => {
    for (const goal of [
      "paused",
      "active",
      "complete",
      "blocked",
      "usageLimited",
      "budgetLimited",
      "absent",
      "changed",
      "unknown",
      "no-goal",
    ]) {
      for (const turn of ["interrupted", "ended", "unchanged", "unknown", "successor"]) {
        const value = { ...stop, state: "unknown", goal, turn };
        expect(result(value)).toStrictEqual(value);
        expect(receipt(value)).toStrictEqual(value);
        const confirmed = { ...value, state: "confirmed" };
        if (["paused", "no-goal"].includes(goal) && ["interrupted", "ended"].includes(turn)) {
          expect(result(confirmed)).toStrictEqual(confirmed);
          expect(receipt(confirmed)).toStrictEqual(confirmed);
        } else {
          expect(result(confirmed)).toBeUndefined();
          expect(receipt(confirmed)).toBeUndefined();
        }
      }
    }
  });

  it("keeps pre-dispatch refusals and expiry free of effect claims", () => {
    for (const state of ["refused", "expired"] as const) {
      const value = { kind: stop.kind, state } satisfies LocalCommandResult;
      for (const parse of [receipt, result]) {
        expect(parse(value)).toStrictEqual(value);
        expect(parse({ ...stop, state })).toBeUndefined();
        expect(parse({ ...value, goal: "unknown" })).toBeUndefined();
        expect(parse({ ...value, turn: "successor" })).toBeUndefined();
      }
    }
  });

  it("never invents evidence for missing or malformed observations", () => {
    for (const state of ["unknown", "confirmed"]) {
      const value = { ...stop, state };
      expect(result(value)).toStrictEqual(value);
      for (const parse of [receipt, result]) {
        expect(parse({ kind: stop.kind, state })).toBeUndefined();
        expect(parse({ kind: stop.kind, state, goal: stop.goal })).toBeUndefined();
        expect(parse({ kind: stop.kind, state, turn: stop.turn })).toBeUndefined();
        for (const bad of ["ok", "completed", "failed", null, undefined, 0, ["paused"], {}]) {
          expect(parse({ ...value, goal: bad })).toBeUndefined();
          expect(parse({ ...value, turn: bad })).toBeUndefined();
        }
      }
    }
  });
});

it("rejects invalid actions, diagnostics, hidden fields and authority without invoking getters", () => {
  const get = vi.fn(() => "confirmed");
  for (const parse of [receipt, result]) {
    const value = { kind: "goal.set", state: "confirmed" };
    for (const key of [
      "objective",
      "tokenBudget",
      "revision",
      "threadId",
      "turnId",
      "origin",
      "deviceId",
      "accountId",
      "error",
      "message",
      "method",
      "permit",
      Symbol(),
    ]) {
      expect(parse({ ...value, [key]: "extra" })).toBeUndefined();
      expect(parse({ ...stop, [key]: "extra" })).toBeUndefined();
    }
    for (const bad of [
      null,
      [],
      {},
      { kind: "goal.pause" },
      { state: "queued" },
      { ...value, state: "accepted" },
      { ...value, state: "success" },
      { ...value, kind: "thread/goal/set" },
      { ...value, kind: ["goal.set"] },
      Object.create(value),
      Object.assign(Object.create({ secret: true }), value),
      Object.defineProperty({ ...value }, "state", { get }),
      Object.defineProperty({ ...stop }, "goal", { enumerable: false }),
      new Proxy(stop, {
        ownKeys() {
          throw Error("private");
        },
      }),
    ])
      expect(parse(bad)).toBeUndefined();
    expect(parse(stop)).not.toBe(stop);
  }
  expect(get).not.toHaveBeenCalled();
});
