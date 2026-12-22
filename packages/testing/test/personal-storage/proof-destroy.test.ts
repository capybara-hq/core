import { expect, it } from "vitest";
import {
  encodeLocal,
  envelope,
  localVerdict,
  projectLocal,
  readLocal,
  receiveLocal,
  Witness,
} from "./proof-destroy.ts";
import { finalTrace } from "./proof-read.ts";
import { checkControl, encodeTrace } from "./proof-report.ts";
import { ProofTrace } from "./proof-trace.ts";

function run(fault = "", label: "known" | "pending" = "known") {
  const w = new Witness(label),
    op = {},
    error = Error("private"),
    promise = Promise.resolve();
  w.cancel(100);
  w.confirm(101);
  w.start(op, promise);
  if (fault === "remote") w.loss();
  w.deny(op, error, fault !== "stale", 102.1);
  w.propagate(fault === "round" ? {} : op, error);
  if (fault !== "late")
    w.consume(op, fault === "promise" ? {} : promise, error, fault !== "expired", 102.2);
  w.caught(
    fault === "lookalike" ? Error("private") : error,
    true,
    fault === "clock" ? 102.15 : 102.2,
  );
  if (fault === "late") w.consume(op, promise, error, true, 102.2);
  w.enter(true, 102.2);
  if (fault !== "async") w.socket(true, 102.2);
  if (fault === "duplicate") w.socket(true, 102.2);
  w.returned(true, 102.2);
  if (fault === "async") w.socket(true, 102.2);
  w.disconnect(true, 102.2);
  w.outcome(true, 102.2);
  w.settle(103);
  w.loss();
  return w.report(fault !== "unrelated");
}
it("preserves same-tick order and reparses a closed pair without references", () => {
  const pair = { known: run(), pending: run("", "pending") };
  expect(pair.known.result).toBe("credential_destroy");
  expect(readLocal(encodeLocal(pair))).toEqual(pair);
  expect(encodeLocal(pair)).not.toContain("private");
  for (const bad of [
    { ...pair, unexpected: "private" },
    { ...pair, known: pair.pending },
    { ...pair, pending: { ...pair.pending, stack: "private" } },
  ]) {
    expect(projectLocal(bad)).toEqual({ error: "malformed" });
    expect(encodeLocal(bad)).not.toContain("private");
  }
  expect(readLocal(" ".repeat(65536) + encodeLocal(pair))).toEqual({ error: "malformed" });
  if (pair.known.result !== "credential_destroy") throw Error();
  pair.known.events.catch.order--;
  expect(projectLocal(pair)).toEqual({ error: "malformed" });
});
it.each([
  "promise",
  "remote",
  "stale",
  "round",
  "late",
  "expired",
  "lookalike",
  "clock",
  "async",
  "duplicate",
  "unrelated",
])("rejects %s without late backfill", (fault) => {
  expect(run(fault).result).not.toBe("credential_destroy");
});

it("isolates only the missing notification while preserving the original red report", () => {
  const trace = new ProofTrace();
  trace.cancel(100);
  trace.withdrawal("confirmed", 101);
  trace.withdrawal("disconnect", 102);
  expect(trace.report().incomplete).toBe(true);
  expect(trace.notificationMissingOnly).toBe(true);
  trace.withdrawal("disconnect", 102);
  expect(trace.notificationMissingOnly).toBe(false);
});

function fixture() {
  const t = new ProofTrace();
  t.cancel(100);
  const finish = (phase: "initial" | "reservation_finish", at: number) => {
    const mark = t.start(phase, at);
    for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const)
      mark(edge, at);
  };
  finish("initial", 100);
  const mark = t.start("revalidate", 101);
  t.withdrawal("confirmed", 101);
  mark("denied", 102.1);
  mark("consumed", 102.2);
  t.withdrawal("disconnect", 102.2);
  t.start("settle", 103);
  finish("reservation_finish", 104);
  t.start("guard_finish", 105);
  t.start("terminal", 106);
  const slot = {
    trace: t.report(),
    terminal: {
      reason: "connection_lost",
      idBound: true,
      claimed: false,
      handedOff: false,
      acknowledged: false,
      httpStatus: 0,
      releaseConfirmed: true,
    },
    withdrawalLost: false,
    beforeRelease: "connection_lost",
    clean: true,
    removed: true,
    present: false,
  };
  return {
    role: "A",
    localDrain: true,
    sampler: "ok",
    chain: "not_observed",
    slots: { known: slot, pending: structuredClone(slot) },
    injection: { mode: "withdrawal", result: "observed" },
  };
}
it("keeps the original withdrawal failure and requires two separate local chains", async () => {
  const a = fixture(),
    pair = { known: run(), pending: run("", "pending") };
  const issues = checkControl("withdrawal", "A", a, "drained").map((i) => `A.${i}`);
  expect(issues).toHaveLength(6);
  expect(envelope("private", pair)).not.toContain("private");
  const frame = envelope(encodeTrace("A", a), pair);
  async function read(raw: string) {
    return finalTrace(
      "A",
      (async function* () {
        yield `PS6 ${raw}`;
        yield "DRAIN drained";
        yield "PROOF-END";
      })(),
      () => {},
      true,
    );
  }
  const r = await read(frame);
  expect(r).toMatchObject({ trace: a, local: pair });
  expect(localVerdict(issues, pair, a)).toBe("paired");
  expect(localVerdict([...issues, "acceptance"], pair, a)).toBe("failed");
  expect(localVerdict([...issues, "A.pg_drain"], pair, a)).toBe("failed");
  expect(localVerdict(issues, { ...pair, pending: run("remote", "pending") }, a)).toBe("mixed");
  for (const fault of ["missing", "late", "swap", "unknown"]) {
    const bad = JSON.parse(frame);
    if (fault === "missing") delete bad.local;
    if (fault === "late") bad.local.known.events.settle.ms++;
    if (fault === "swap") bad.local.pending = bad.local.known;
    if (fault === "unknown") bad.secret = "private";
    const out = await read(JSON.stringify(bad));
    expect(out).not.toMatchObject({ local: pair });
    expect(JSON.stringify(out)).not.toContain("private");
  }
  a.slots.pending.terminal.releaseConfirmed = false;
  expect(localVerdict(issues, pair, a)).toBe("failed");
});

it("rejects conflicting outcomes even when only the notification witness is missing", () => {
  const a = fixture();
  const pair = { known: run(), pending: run("", "pending") };
  a.slots.known.trace.phases.revalidate.counts.error = 1;
  const original = encodeTrace("A", a);
  const issues = checkControl("withdrawal", "A", a, "drained").map((i) => `A.${i}`);
  expect(issues).toHaveLength(6);
  expect.soft(localVerdict(issues, pair, a)).toBe("failed");
  expect.soft(JSON.parse(envelope(original, pair)).local).toEqual({ error: "malformed" });
  const frame = JSON.stringify({ op: "credential_destroy", original, local: pair });
  expect.soft(receiveLocal(frame)).toMatchObject({ trace: a, local: { error: "malformed" } });
});
