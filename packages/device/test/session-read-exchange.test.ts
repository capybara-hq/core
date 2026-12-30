import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES as cap,
  decodeLocalSessionReadRequestFrame,
  encodeLocalSessionReadReplyFrame,
  type LocalSessionReadReply,
  type LocalSessionReadRequest,
} from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionReadExchange } from "../src/services/session-read-exchange.js";

const id = (n: number) => `abcdef${n.toString(16).padStart(2, "0")}-abcd-4000-8000-0123456789ab`;
const launch = { placementId: id(1), launchId: id(2), readConnectionId: id(3) };
const digest = `sha256:${"a".repeat(64)}`;
const ready = { ...launch, digest, kind: "ready" } as const;
const revision = id(7);
function read(n = 0) {
  return {
    ...launch,
    kind: "read",
    requestId: id(10 + n),
    treeId: id(20 + n),
    turnId: null,
    method: "readLocalCommands",
    digest,
    orgId: "org",
    accountId: "account",
    deviceId: "device",
    conversationId: "chat",
    agent: "codex",
    mode: "read-only",
    modeDigest: "b".repeat(64),
    root: "~/demo",
    cwd: "~/demo",
    model: null,
    effort: null,
    remainingMs: 5000,
    expiresAt: Date.now() + 30000,
  } as const satisfies LocalSessionReadRequest;
}
function result(n = 0) {
  return {
    ...launch,
    kind: "result",
    requestId: id(10 + n),
    treeId: id(20 + n),
    turnId: null,
    method: "readLocalCommands",
    revision,
    observation: { state: "reported", source: "codex", controls: ["goal.read"] },
  } as const;
}
const checked = {
  ...launch,
  kind: "checked",
  requestId: id(10),
  treeId: id(20),
  turnId: null,
  method: "readLocalCommands",
  revision,
  current: true,
} as const;
function frame(reply: LocalSessionReadReply) {
  const bytes = encodeLocalSessionReadReplyFrame(reply, cap);
  if (!bytes) throw Error("Invalid fixture");
  return bytes;
}
function harness() {
  const sent: unknown[] = [];
  const current = vi.fn(() => true);
  const write = vi.fn((bytes: Uint8Array) => {
    sent.push(decodeLocalSessionReadRequestFrame(bytes, cap));
    return true;
  });
  const retire = vi.fn();
  const lane = new SessionReadExchange({
    ready,
    maxBytes: cap,
    transitMs: 10,
    current,
    write,
    retire,
  });
  const controller = new AbortController();
  const request = (value: unknown, signal = controller.signal) => lane.request(value, signal);
  return { lane, request, controller, current, write, retire, sent };
}
function open() {
  const h = harness();
  expect(h.lane.start()).toBe(true);
  expect(h.sent).toEqual([ready]);
  expect(h.lane.push(frame(ready))).toBe(true);
  expect(h.lane.ready).toBe(true);
  return h;
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it("requires the exact ready echo and retires a stalled handshake", async () => {
  const h = harness();
  expect(h.lane.start()).toBe(true);
  expect(await h.request(read())).toBeUndefined();
  expect(h.lane.push(frame({ ...ready, readConnectionId: id(9) }))).toBe(false);
  expect(h.retire).toHaveBeenCalledOnce();
  const other = harness();
  other.lane.start();
  vi.advanceTimersByTime(5000);
  expect(other.retire).toHaveBeenCalledOnce();
  expect(other.lane.push(frame(ready))).toBe(false);
});

it("holds a tree until the matching revision check and spends the original deadline", async () => {
  const h = open();
  const first = read();
  const check = { ...first, kind: "check", revision };
  expect(await h.request(check)).toBeUndefined();
  const p = h.request(first);
  expect(h.sent[1]).toEqual({ ...first, remainingMs: 4990 });
  const bytes = frame(result());
  h.lane.push(bytes.subarray(0, 3));
  h.lane.push(bytes.subarray(3));
  expect(await p).toEqual(result());
  vi.advanceTimersByTime(4300);
  expect(await h.request({ ...first, requestId: id(88) })).toBeUndefined();
  for (const change of [
    { revision: id(8) },
    { cwd: "~/other" },
    { model: "other" },
    { accountId: "other" },
    { turnId: id(9) },
    { expiresAt: first.expiresAt + 1 },
  ]) {
    expect(await h.request({ ...check, ...change })).toBeUndefined();
  }
  const q = h.request(check);
  expect(h.sent).toHaveLength(3);
  expect(h.sent[2]).toEqual({ ...check, remainingMs: 690 });
  expect(await h.request(check)).toBeUndefined();
  h.lane.push(frame(checked));
  expect(await q).toEqual(checked);
  expect(await h.request(check)).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds parallel reads, ignores a cancelled predecessor and releases all waiters on close", async () => {
  const h = open();
  const old = new AbortController();
  const p = h.request(read(), old.signal);
  const others = [1, 2, 3].map((n) => h.request(read(n)));
  expect(await h.request(read(4))).toBeUndefined();
  expect(await h.request({ ...read(), treeId: id(90) })).toBeUndefined();
  old.abort();
  expect(await p).toBeUndefined();
  const next = h.request({ ...read(), requestId: id(90) });
  expect(h.lane.push(frame(result()))).toBe(true);
  expect(h.sent).toHaveLength(6);
  h.lane.close();
  h.lane.close();
  expect(await Promise.all([...others, next])).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  expect(h.retire).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("withholds stale observations on a lost binding, a late response and a shortened check", async () => {
  const h = open();
  const p = h.request(read());
  h.current.mockReturnValue(false);
  expect(h.lane.push(frame(result()))).toBe(false);
  expect(await p).toBeUndefined();
  const active = open();
  const r = read();
  const old = active.request(r);
  vi.advanceTimersByTime(5000);
  expect(await old).toBeUndefined();
  expect(active.lane.push(frame(result()))).toBe(true);
  expect(await active.request({ ...r, kind: "check", revision })).toBeUndefined();
  const read2 = read(1);
  const next = active.request(read2);
  active.lane.push(frame(result(1)));
  await next;
  const verify = active.request({ ...read2, kind: "check", revision, remainingMs: 40 });
  expect(active.sent.at(-1)).toMatchObject({ remainingMs: 30 });
  vi.advanceTimersByTime(40);
  expect(await verify).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects invalid scope, insufficient time and failed writes without issuing further work", async () => {
  const h = open();
  for (const patch of [
    { remainingMs: 10 },
    { digest: `sha256:${"b".repeat(64)}` },
    { launchId: id(8) },
    { readConnectionId: id(8) },
    { expiresAt: Date.now() },
    { unexpected: true },
  ]) {
    expect(await h.request({ ...read(), ...patch })).toBeUndefined();
  }
  expect(h.sent).toHaveLength(1);
  h.write.mockReturnValueOnce(false);
  expect(await h.request(read())).toBeUndefined();
  expect(await h.request(read(1))).toBeUndefined();
  expect(h.retire).toHaveBeenCalledOnce();
});

it("refuses wrong turn or source and a malformed stream without delivering a result", async () => {
  for (const input of [
    frame({ ...result(), turnId: id(9) }),
    frame({ ...result(), observation: { state: "reported", source: "acp", commands: [] } }),
    new Uint8Array(4),
  ]) {
    const h = open();
    const p = h.request(read());
    expect(h.lane.push(input)).toBe(false);
    expect(await p).toBeUndefined();
    expect(h.retire).toHaveBeenCalledOnce();
  }
});

it("keeps unknown and absent separate and does not check an unknown observation", async () => {
  const h = open();
  const r = { ...read(), method: "readLocalGoal" } as const;
  const unknown = {
    ...result(),
    method: "readLocalGoal",
    observation: { state: "unknown" },
    revision: null,
  } as const;
  const first = h.request(r);
  h.lane.push(frame(unknown));
  expect(await first).toEqual(unknown);
  expect(await h.request({ ...r, kind: "check", revision })).toBeUndefined();
  const second = h.request({ ...r, requestId: id(11) });
  const absent = {
    ...unknown,
    requestId: id(11),
    observation: { state: "absent" },
    revision,
  } as const;
  h.lane.push(frame(absent));
  expect(await second).toEqual(absent);
  h.controller.abort();
  expect(vi.getTimerCount()).toBe(0);
});

it("preserves a negative final check and rejects replay even after completion", async () => {
  const h = open();
  const original = read();
  const p = h.request(original);
  h.lane.push(frame(result()));
  await p;
  const q = h.request({ ...original, kind: "check", revision });
  const stale = { ...checked, current: false };
  h.lane.push(frame(stale));
  expect(await q).toEqual(stale);
  expect(await h.request(original)).toBeUndefined();
  expect(h.sent).toHaveLength(3);
});

it("does not extend a DB deadline or release data across a clock jump", async () => {
  const h = open();
  const p = h.request({ ...read(), expiresAt: Date.now() + 100 });
  expect(h.sent.at(-1)).toMatchObject({ remainingMs: 90 });
  vi.setSystemTime(Date.now() + 101);
  h.lane.push(frame(result()));
  expect(await p).toBeUndefined();
});

it("does not reuse a prior connection after an aborted final check", async () => {
  const h = open();
  const first = read();
  const p = h.request(first);
  h.lane.push(frame(result()));
  await p;
  const abort = new AbortController();
  const q = h.request({ ...first, kind: "check", revision }, abort.signal);
  abort.abort();
  expect(await q).toBeUndefined();
  expect(h.lane.push(frame(checked))).toBe(true);
  expect(await h.request({ ...first, kind: "check", revision })).toBeUndefined();
  expect(h.sent).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["deadline", "abort", "close"])(
  "does not hand a request to the writer after a final authority check changes %s",
  async (reason) => {
    const h = open();
    h.current.mockReturnValueOnce(true).mockImplementationOnce(() => {
      if (reason === "deadline") vi.advanceTimersByTime(5100);
      if (reason === "abort") h.controller.abort();
      if (reason === "close") h.lane.close();
      return true;
    });
    const p = h.request(read());
    h.lane.close();
    expect(await p).toBeUndefined();
    expect(h.write).toHaveBeenCalledTimes(1);
  },
);

it("withdraws a completed check when the original caller cancels before delivery", async () => {
  const h = open();
  const first = read();
  const p = h.request(first);
  h.lane.push(frame(result()));
  await p;
  const q = h.request({ ...first, kind: "check", revision }, new AbortController().signal);
  h.lane.push(frame(checked));
  h.controller.abort();
  expect(await q).toBeUndefined();
});

it("rejects a wall clock rollback during the original deadline", async () => {
  const h = open();
  const p = h.request({ ...read(), expiresAt: Date.now() + 60 });
  vi.setSystemTime(Date.now() - 1000);
  h.lane.push(frame(result()));
  expect(await p).toBeUndefined();
});

it("limits a cancelled request to a single discarded reply", async () => {
  const h = open();
  const p = h.request(read());
  h.controller.abort();
  expect(await p).toBeUndefined();
  expect(h.lane.push(frame(result()))).toBe(true);
  expect(h.lane.push(frame(result()))).toBe(false);
  expect(h.retire).toHaveBeenCalledOnce();
});

it("never propagates transport cleanup failures or loses other pending requests", async () => {
  const h = open();
  const p = h.request(read());
  h.retire.mockImplementation(() => {
    throw Error("private details");
  });
  expect(() => h.lane.close()).not.toThrow();
  expect(await p).toBeUndefined();
  expect(h.lane.ready).toBe(false);
});

it("never extends a DB-clamped check after the local clock retreats", async () => {
  const h = open();
  const r = { ...read(), expiresAt: Date.now() + 100 };
  const p = h.request(r);
  h.lane.push(frame(result()));
  await p;
  vi.setSystemTime(Date.now() - 1000);
  const q = h.request({ ...r, kind: "check", revision });
  vi.advanceTimersByTime(101);
  h.lane.push(frame(checked));
  expect(await q).toBeUndefined();
  expect(h.sent).toHaveLength(2);
});

it("ignores a timed out predecessor arriving after the successor starts", async () => {
  const h = open();
  const p = h.request(read());
  vi.advanceTimersByTime(5001);
  await p;
  const next = h.request({ ...read(), requestId: id(11) });
  expect(h.lane.push(frame(result()))).toBe(true);
  const reply = { ...result(), requestId: id(11) };
  h.lane.push(frame(reply));
  expect(await next).toEqual(reply);
  h.lane.close();
});

it("invalidates only an exact pre-aborted check", async () => {
  const h = open();
  const r = read();
  const p = h.request(r);
  h.lane.push(frame(result()));
  await p;
  const check = { ...r, kind: "check", revision };
  await h.request({ ...check, cwd: "~/other" }, AbortSignal.abort());
  expect(vi.getTimerCount()).toBe(1);
  await h.request(check, AbortSignal.abort());
  expect(vi.getTimerCount()).toBe(0);
  expect(await h.request(check)).toBeUndefined();
  expect(h.sent).toHaveLength(2);
});

it("does not buffer an echo before the initial write", () => {
  const h = harness();
  expect(h.lane.push(frame(ready).subarray(0, 1))).toBe(false);
  expect(h.lane.start()).toBe(false);
});

it("bounds recent IDs without accumulating timers or a waiting queue", async () => {
  const h = open();
  for (let i = 0; i < 64; i++) {
    const r = read(i);
    const p = h.request(r);
    expect(
      h.lane.push(frame({ ...result(i), revision: null, observation: { state: "unknown" } })),
    ).toBe(true);
    expect(await p).toMatchObject({ requestId: r.requestId });
  }
  expect(await h.request(read(64))).toBeUndefined();
  expect(h.sent).toHaveLength(65);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(5001);
  const p = h.request(read(64));
  expect(h.sent).toHaveLength(66);
  h.lane.close();
  expect(await p).toBeUndefined();
});

it("treats a thrown authority check as loss of the private lane", async () => {
  const h = open();
  const p = h.request(read());
  h.current.mockImplementation(() => {
    throw Error("private details");
  });
  expect(h.lane.push(frame(result()))).toBe(false);
  expect(await p).toBeUndefined();
  expect(h.retire).toHaveBeenCalledOnce();
});

it("keeps the initial DB time limit even if wall time moves back but stays after admission", async () => {
  const h = open();
  const r = { ...read(), expiresAt: Date.now() + 100 };
  const p = h.request(r);
  h.lane.push(frame(result()));
  await p;
  vi.advanceTimersByTime(70);
  vi.setSystemTime(Date.now() - 40);
  const q = h.request({ ...r, kind: "check", revision });
  expect(h.sent.at(-1)).toMatchObject({ remainingMs: 20 });
  vi.advanceTimersByTime(31);
  expect(await q).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});
