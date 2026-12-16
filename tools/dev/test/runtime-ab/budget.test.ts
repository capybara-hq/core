import { expect, it } from "vitest";
import {
  budget,
  dispatchDue,
  finishStream,
  type Intent,
  observedPeak,
  outcomes,
  reconnect,
  type State,
  schedule,
} from "../../src/runtime-ab/budget.ts";
import type { TransportRecord } from "../../src/runtime-ab/contract.ts";
import { compile } from "../../src/runtime-ab/trace.ts";

const limits = {
  sseSlots: 640,
  postSlots: 64,
  maxLateMs: 250,
  postCancelMs: 15000,
  postReleaseGraceMs: 2000,
  streamLingerMs: 2000,
};
const sink = { open: () => true, reconnect: () => true, post: () => true };
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture");
  return value;
}

function batch(kind: Intent["kind"], count: number, dueMs = 0): Intent[] {
  return Array.from({ length: count }, (_, i) => ({ id: kind + i, kind, dueMs, cutoffMs: 60000 }));
}
it("keeps all POSTs on time under 610 competing attempts at total capacity 640", () => {
  const streams = [...batch("open", 305), ...batch("reconnect", 305)];
  const posts = batch("post", 64);
  const state = { limits: { ...limits, sseSlots: 576 }, work: [...streams, ...posts] };
  dispatchDue(0, state, sink);
  expect(posts.filter((i) => i.enqueuedMs === 0)).toHaveLength(64);
  expect(outcomes(state.work)).toMatchObject({ pendingSse: 34, starvation: 34 });
  for (const i of streams) if (i.admittedMs === 0) i.closedMs = 300;
  dispatchDue(300, state, sink);
  expect(posts.filter((i) => i.admittedMs === 0).length).toBe(64);
  expect(posts.filter((i) => i.admittedMs === 300).length).toBe(0);
  expect(streams.filter((i) => i.admittedMs === 0)).toHaveLength(576);
  expect(streams.filter((i) => i.admittedMs === 300)).toHaveLength(34);
});

it.each([640, 704])("keeps the shared %i control as a counterexample", (capacity) => {
  const posts = batch("post", 64);
  let free = capacity - 610;
  const shared = {
    ...sink,
    post: () => {
      if (free === 0) return false;
      free--;
      return true;
    },
  };
  const state = { limits, work: posts };
  dispatchDue(0, state, shared);
  expect(free).toBe(capacity === 640 ? 0 : 30);
  free += 610;
  dispatchDue(300, state, shared);
  expect(posts.filter((i) => i.enqueuedMs === 0)).toHaveLength(64);
  expect(posts.filter((i) => i.admittedMs === 0)).toHaveLength(capacity === 640 ? 30 : 64);
  expect(outcomes(posts).latePosts).toBe(capacity === 640 ? 34 : 0);
});

it.each([true, false])("respects slot ownership with POST released first = %s", (postFirst) => {
  const streams = batch("open", 640);
  const posts = batch("post", 65);
  const queued = batch("reconnect", 2, 1);
  const last = required(posts[64]);
  last.dueMs = 2;
  const state = { limits, work: [...streams, ...queued, ...posts] };
  dispatchDue(0, state, sink);
  dispatchDue(1, state, sink);
  dispatchDue(2, state, sink);
  expect(outcomes(state.work).pendingSse).toBe(2);
  expect(last.admittedMs).toBeUndefined();
  const releases = postFirst ? ([posts, streams] as const) : ([streams, posts] as const);
  required(releases[0][0]).closedMs = 3;
  dispatchDue(3, state, sink);
  expect(last.admittedMs).toBe(postFirst ? 3 : undefined);
  expect(queued[0]?.admittedMs).toBe(postFirst ? undefined : 3);
  required(releases[1][0]).closedMs = 4;
  dispatchDue(4, state, sink);
  expect(last.admittedMs).toBe(postFirst ? 3 : 4);
  expect(queued[0]?.admittedMs).toBe(postFirst ? 4 : 3);
  expect(queued[1]?.admittedMs).toBeUndefined();
});

const manifest = {
  version: 1,
  candidateDigest: "a".repeat(64),
  fixtureDigest: "b".repeat(64),
  host: "local",
  roles: ["api"],
  layout: "split",
  window: "w",
  clock: "client-monotonic-ms",
  horizonMs: 60000,
  roster: Array.from({ length: 64 }, (_, i) => ({ account: String(i), route: "r" })),
  limits,
} as const;
function trace(rate: number) {
  return compile({ ...manifest, arm: "control", rate, durationMs: 360000, tickOriginMs: 0 });
}
it.each([
  [2, 122, 2, 254],
  [5, 305, 5, 636],
] as const)("sweeps exact %i/s boundaries", (rate, global, perAccount, expanded) => {
  const peak = budget(trace(rate), limits);
  expect(peak.logical).toEqual({ global, perAccount, perAccountReplica: perAccount });
  expect(peak.overlap?.global).toBe(2 * global);
  expect(peak.sse).toEqual({
    global: expanded,
    perAccount: 2 * perAccount,
    perAccountReplica: 2 * perAccount,
  });
  expect(peak.post.global).toBe(64);
  expect(peak.sseShortfall).toBe(0);
  if (rate === 5) expect(budget(trace(rate), { ...limits, sseSlots: 576 }).sseShortfall).toBe(60);
  expect(budget(trace(rate), { ...limits, streamLingerMs: 3000 }).sse.global).toBeGreaterThan(
    expanded,
  );
});

function contention() {
  const work = schedule(trace(5).slice(0, 65)).filter((i) => i.kind === "post");
  const state: State = { limits, work };
  for (let ms = 0; ms <= 12800; ms += 200) dispatchDue(ms, state, sink);
  expect(work.filter((i) => i.admittedMs !== undefined)).toHaveLength(64);
  expect(work[64]?.enqueuedMs).toBe(12800);
  required(work[0]).serverDelayed = true;
  return state;
}

it.each([12800, 13050, 13051])("measures one actual admission at %i", (ms) => {
  const state = contention();
  required(state.work[0]).closedMs = ms;
  dispatchDue(ms, state, sink);
  dispatchDue(ms + 1, state, sink);
  expect(state.work[64]?.admittedMs).toBe(ms);
  expect(outcomes(state.work)).toMatchObject({
    latePosts: ms > 13050 ? 1 : 0,
    omissions: 0,
    serverDelays: 1,
    starvation: 1,
  });
});
it("expires exactly the unsent eligible offer at the observation cutoff", () => {
  const state = contention();
  for (const i of state.work) i.cutoffMs = 14000;
  dispatchDue(14000, state, sink);
  expect(outcomes(state.work)).toMatchObject({
    omissions: 1,
    latePosts: 0,
    serverDelays: 1,
    outstanding: [],
  });
  expect(state.work[0]?.closeRequestedMs).toBeUndefined();
});
it.each([17000, 17001, Infinity])("charges through cancellation until close at %i", (close) => {
  const state = contention();
  const first = required(state.work[0]);
  dispatchDue(15000, state, sink);
  expect(first.closeRequestedMs).toBe(15000);
  first.cancellationAckMs = 15000;
  dispatchDue(16999, state, sink);
  expect(state.work[64]?.admittedMs).toBeUndefined();
  if (Number.isFinite(close)) first.closedMs = close;
  dispatchDue(17000, state, sink);
  expect(state.stoppedMs).toBeUndefined();
  dispatchDue(17001, state, sink);
  if (close === 17000) {
    expect(state.work[64]?.admittedMs).toBe(17000);
    expect(outcomes(state.work).overruns).toBe(0);
  } else {
    expect(state.stoppedMs).toBe(17001);
    expect(outcomes(state.work)).toMatchObject({ overruns: 1, outstanding: [state.work[64]?.id] });
    required(state.work[1]).closedMs = 17002;
    dispatchDue(17002, state, sink);
    expect(state.work[64]?.admittedMs).toBeUndefined();
    dispatchDue(72800, state, sink);
    expect(outcomes(state.work).omissions).toBe(1);
  }
});

it("counts idle, delayed and unresolved sockets on actual replicas with releases first", () => {
  function row(
    seq: number,
    ms: number,
    socket: string,
    kind: TransportRecord["kind"],
    replica = "r",
    pool: TransportRecord["pool"] = "sse",
  ): TransportRecord {
    return {
      version: 1,
      producer: "transport",
      window: "w",
      account: "a",
      seq,
      ms,
      socket,
      kind,
      replica,
      pool,
    };
  }
  const records = [
    row(1, -1000, "old", "acquire"),
    row(2, 0, "old", "idle"),
    row(3, 1, "replacement", "acquire", "other"),
    row(4, 70000, "next", "acquire"),
    row(5, 70000, "old", "close"),
    row(6, 70001, "p", "acquire", "r", "post"),
  ];
  expect(observedPeak(records)).toEqual({
    sse: { global: 2, perAccount: 2, perAccountReplica: 1 },
    post: { global: 1, perAccount: 1, perAccountReplica: 1 },
  });
  expect(observedPeak(records.filter((r) => r.kind !== "close")).sse.global).toBe(3);
  expect(() => observedPeak(records.slice(1))).toThrow("Unmatched");
});
it("opens once per pair and preserves the horizon through a single replacement", () => {
  const offers = compile({ ...manifest, arm: "paired", batch: 5 });
  const conversation = required(offers[0]).conversation;
  expect(budget(offers, limits).logical?.global).toBe(5);
  const state = { limits, work: schedule(offers, new Map([[conversation, 4900]])) };
  expect(state.work).toHaveLength(11);
  const open = required(state.work[0]);
  dispatchDue(-1000, state, { ...sink, open: () => false });
  dispatchDue(0, state, { ...sink, open: () => false });
  expect(state.work.filter((i) => i.admittedMs === 0)).toHaveLength(5);
  dispatchDue(1, state, sink);
  expect(() => reconnect(state, open, 60000)).toThrow();
  reconnect(state, open, 2);
  expect(() => reconnect(state, open, 3)).toThrow();
  dispatchDue(2, state, sink);
  open.superseded = true;
  const follow = required(state.work.find((i) => i.dueMs === 4900));
  dispatchDue(4900, state, sink);
  expect(follow.admittedMs).toBe(4900);
  const replacement = required(state.work.at(-1));
  expect(replacement.cutoffMs).toBe(60000);
  finishStream(state, conversation, 5000);
  dispatchDue(5000, state, sink);
  expect(replacement.closeRequestedMs).toBe(5000);
  expect(replacement.closedMs).toBeUndefined();
  dispatchDue(60000, state, sink);
  expect(state.work[1]?.closeRequestedMs).toBe(60000);
  expect(outcomes(state.work)).toMatchObject({ lateOpens: 5, supersessions: 1, starvation: 5 });
});
