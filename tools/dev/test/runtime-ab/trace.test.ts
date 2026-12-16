import { expect, it } from "vitest";
import type { RecordV1, Session } from "../../src/runtime-ab/contract.ts";
import { assessPair, compile, matchFirst, second } from "../../src/runtime-ab/trace.ts";

const base = {
  version: 1,
  candidateDigest: "a".repeat(64),
  fixtureDigest: "b".repeat(64),
  host: "local",
  roles: ["api", "worker"],
  layout: "split",
  window: "w",
  clock: "client-monotonic-ms",
  horizonMs: 60000,
  roster: Array.from({ length: 64 }, (_, i) => ({ account: String(i), route: "api" })),
  limits: { sseSlots: 640, postSlots: 64, maxLateMs: 250 },
} as const;

it("isolates occupancy passes and replays each burst with one stream per pair", () => {
  let total = 0;
  for (const layout of ["single", "split"] as const) {
    for (const batch of [5, 10, 15, 20] as const) {
      const burst = { ...base, batch, layout };
      const first = compile({ ...burst, arm: "first", window: "fresh" });
      const paired = compile({ ...burst, arm: "paired" });
      expect(first).toHaveLength(batch);
      expect(paired).toHaveLength(batch * 2);
      const starts = paired.filter((o) => o.turn === 1);
      expect(new Set(first.map((o) => o.account)).size).toBe(batch);
      expect(new Set([...first, ...paired].map((o) => o.conversation)).size).toBe(batch * 2);
      expect(first.map((o) => [o.account, o.org, o.plannedMs])).toEqual(
        starts.map((o) => [o.account, o.org, o.plannedMs]),
      );
      expect(first.filter((o) => o.org === "A")).toHaveLength(
        layout === "single" ? batch : batch === 5 ? 3 : Math.floor(batch / 2),
      );
      for (const start of starts) {
        expect(start).toMatchObject({ plannedMs: 0, openMs: -1000, cutoffMs: 60000 });
        expect(
          paired.find((o) => o.conversation === start.conversation && o.turn === 2),
        ).toMatchObject({ plannedMs: 2000, openMs: null, cutoffMs: 60000 });
      }
      total += first.length + paired.length;
    }
  }
  expect(total).toBe(300);
});

it.each([2, 5])("rotates fresh independent offers across matched arms at %i/s", (rate) => {
  const plan = { ...base, rate, durationMs: 360000, tickOriginMs: 0 } as const;
  const offers = compile({ ...plan, arm: "control" });
  expect(offers).toHaveLength(rate * 360);
  for (const arm of ["spread", "concentrated"] as const)
    expect(compile({ ...plan, arm })).toEqual(offers);
  expect(new Set(offers.map((o) => o.conversation)).size).toBe(offers.length);
  expect(new Set(offers.map((o) => o.marker)).size).toBe(offers.length);
  expect(
    offers.every(
      (o, i) =>
        o.turn === 1 &&
        o.account === String(i % 64) &&
        o.plannedMs === (i * 1000) / rate &&
        o.openMs === o.plannedMs - 1000 &&
        o.cutoffMs === o.plannedMs + 60000,
    ),
  ).toBe(true);
});

const session: Session = {
  window: "w",
  conversation: "c",
  firstPlanMs: 0,
  cutoffMs: 60000,
  firstAnswer: "one",
  secondAnswer: "two",
};
const event = {
  version: 1,
  producer: "client",
  window: "w",
  conversation: "c",
  turn: 1,
  run: "r",
  userSeq: 7,
  ms: 100,
  seq: 1,
} as const;
const ack = { ...event, kind: "ack202" } as const;
const consumed = { ...event, kind: "consumption", seq: 2, ms: 200 } as const;
const answer = { ...event, kind: "answer", text: "one", seq: 3, ms: 300 } as const;
const terminal = { ...event, kind: "terminal", success: true, seq: 4, ms: 4700 } as const;
const send = { ...event, kind: "admission", turn: 2, seq: 5, ms: 4725 } as const;
const evidence = [ack, consumed, answer, terminal];
const late = { ...ack, seq: 5, ms: 4900 };
const buffered = [consumed, answer, terminal];
function score(records: RecordV1[]) {
  return assessPair(session, records, base.limits);
}

it.each([
  [1500, 2020, 2000, 0, 20, "on-time"],
  [4700, 4725, 4700, 2700, 25, "on-time"],
  [4700, 4699, 4700, 2700, -1, "early"],
  [4700, 4990, 4700, 2700, 290, "late"],
] as const)(
  "scores receipt %i and admission %i",
  (ms, actual, eligibleMs, blockedMs, errorMs, status) => {
    expect(
      score([
        ack,
        consumed,
        answer,
        { ...terminal, ms, seq: actual < ms ? 5 : 4 },
        { ...send, ms: actual, seq: actual < ms ? 4 : 5 },
      ]),
    ).toMatchObject({ nominalMs: 2000, eligibleMs, blockedMs, errorMs, status });
  },
);

it("keeps the original terminal and waits for the last client evidence", () => {
  expect(matchFirst(session, [...buffered, late])).toEqual({
    terminalReceiptMs: 4700,
    firstVerifiedMs: 4900,
    verifiedSeq: 5,
  });
  expect(score([...buffered, late, { ...send, seq: 6, ms: 4925 }])).toMatchObject({
    eligibleMs: 4900,
    blockedMs: 2900,
    errorMs: 25,
  });
  expect(score([...buffered, { ...send, seq: 5, ms: 4899 }, { ...late, seq: 6 }])).toMatchObject({
    status: "early",
  });
  expect(
    matchFirst(session, [ack, consumed, terminal, { ...answer, ms: 5100, seq: 6 }]),
  ).toMatchObject({ terminalReceiptMs: 4700, firstVerifiedMs: 5100 });
  expect(score([...evidence, send, { ...terminal, ms: 4900, seq: 6 }])).toMatchObject({
    eligibleMs: 4700,
    errorMs: 25,
    dispatches: 1,
  });
});

it("uses observation sequence for equal milliseconds", () => {
  const same = { ...send, ms: 4900 };
  expect(score([...buffered, same, { ...late, seq: 6 }])).toMatchObject({ status: "early" });
  expect(score([...buffered, late, { ...same, seq: 6 }])).toMatchObject({
    status: "on-time",
    errorMs: 0,
  });
  expect(score([...buffered, late, same])).toMatchObject({ status: "unknown", errorMs: null });
});

it("censors unavailable or unrelated evidence without inventing omissions", () => {
  for (const records of [
    [],
    [...buffered, { ...late, ms: 60000 }],
    [ack, consumed, answer, { ...terminal, ms: 60000 }],
    [ack, consumed, answer, { ...terminal, success: false }],
    [ack, consumed, answer, { ...terminal, conversation: "other", ms: 1500 }],
    [ack, consumed, answer, { ...terminal, turn: 2 }],
    [ack, consumed, answer, { ...terminal, run: "other" }],
    [ack, { ...consumed, userSeq: 6 }, answer, terminal],
    [ack, consumed, { ...answer, text: "one!" }, terminal],
    [ack, consumed, answer, { ...terminal, producer: "server" }],
  ]) {
    expect(score(records as RecordV1[])).toMatchObject({
      status: "locked",
      eligibleMs: null,
      blockedMs: null,
      censoredMs: 58000,
      errorMs: null,
      omissions: 0,
      successfulPairs: 0,
    });
  }
  expect(score([...buffered, { ...late, ms: 60000 }])).toMatchObject({
    first: null,
    firstTerminals: [{ run: "r", ms: 4700 }],
    lockedTurns: 1,
    eligibleTurns: 0,
  });
  expect(score(evidence)).toMatchObject({ status: "omitted", omissions: 1, successfulPairs: 0 });
  expect(second(500, 4900)).toEqual({ nominalMs: 2500, eligibleMs: 4900, blockedMs: 2400 });
  expect(
    assessPair(
      { ...session, cutoffMs: 2000 },
      [ack, consumed, answer, { ...terminal, ms: 1500 }],
      base.limits,
    ),
  ).toMatchObject({ status: "locked", omissions: 0 });
});

it("counts a completed pair once and measures both second-turn latencies", () => {
  const reply = { ...event, turn: 2, run: "second", userSeq: 9 } as const;
  expect(
    score([
      ...evidence,
      send,
      { ...reply, kind: "ack202", ms: 4800, seq: 6 },
      { ...reply, kind: "consumption", ms: 4850, seq: 7 },
      { ...reply, kind: "answer", text: "two", ms: 4900, seq: 8 },
      { ...reply, kind: "terminal", success: true, ms: 5000, seq: 9 },
    ]),
  ).toMatchObject({
    plannedSessions: 1,
    eligibleTurns: 1,
    blockedTurns: 1,
    lockedTurns: 0,
    dispatches: 1,
    successfulPairs: 1,
    nominalToTerminalMs: 3000,
    sendToTerminalMs: 275,
  });
});
