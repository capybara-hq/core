import { describe, expect, it } from "vitest";
import type { KernelConfig } from "../../src/config/schema.js";
import { orgRoleTopic } from "../../src/invalidation/hints.js";
import {
  ME_STREAM_MAX_BACKLOG_BYTES,
  type MeStreamAccessState,
  MeStreams,
} from "../../src/invalidation/me-stream.js";
import type { StreamHandle } from "../../src/runtime/stream.js";
import { waitFor } from "../helpers/runs.js";

/**
 * MeStreams without a database or Redis: the per-account cap (limit 1, a hot-lowered limit, the
 * account entry after the last close), a failed open or a gone client superseding nothing, the cap
 * counting from begin(), slow and broken clients, a recheck that throws, and a topic dropped and
 * re-added delivering once.
 */

type Handler = (m: unknown) => void;

/** An in-memory bus; `failSubscribe` makes subscribes throw, `holdUnsubscribe` defers removals. */
function fakeBus() {
  const handlers = new Map<string, Set<Handler>>();
  const held: (() => void)[] = [];
  const bus = {
    failSubscribe: false,
    holdUnsubscribe: false,
    async subscribe(topic: string, h: Handler) {
      if (bus.failSubscribe) throw new Error("redis down");
      const set = handlers.get(topic) ?? new Set<Handler>();
      handlers.set(topic, set);
      set.add(h);
      return async () => {
        if (!bus.holdUnsubscribe) {
          set.delete(h);
          return;
        }
        await new Promise<void>((resolve) =>
          held.push(() => {
            set.delete(h);
            resolve();
          }),
        );
      };
    },
    publish(topic: string, payload: unknown) {
      for (const h of [...(handlers.get(topic) ?? [])]) h(payload);
    },
    handlerCount: (topic: string) => handlers.get(topic)?.size ?? 0,
    release() {
      for (const r of held.splice(0)) r();
    },
  };
  return bus;
}

/** A recording output; `backlog` and `failWrites` simulate a slow or broken client. */
function output(o: { backlog?: () => number; failWrites?: () => boolean } = {}) {
  const chunks: string[] = [];
  let ended = false;
  let aborted = false;
  return {
    chunks,
    text: () => chunks.join(""),
    ended: () => ended,
    aborted: () => aborted,
    out: {
      write: (c: string) => {
        if (o.failWrites?.()) throw new Error("socket gone");
        chunks.push(c);
      },
      backlog: o.backlog ?? (() => 0),
      end: () => {
        ended = true;
      },
      abort: () => {
        ended = true;
        aborted = true;
      },
    },
  };
}

const SUPERSEDED = 'event: closed\ndata: {"reason":"superseded"}';

function setup(o: { max?: number; recheckMs?: number } = {}) {
  const runtime = {
    sseHeartbeatMs: 60_000,
    sseRecheckMs: o.recheckMs ?? 60_000,
    meStreamMaxPerAccount: o.max ?? 8,
  };
  const config = { get: () => ({ runtime }) as unknown as KernelConfig };
  const bus = fakeBus();
  const state: MeStreamAccessState & { throws: boolean } = {
    status: "active",
    superAdmin: false,
    role: "member",
    throws: false,
  };
  const access = {
    state: async (): Promise<MeStreamAccessState> => {
      if (state.throws) throw new Error("pg down");
      return { status: state.status, superAdmin: state.superAdmin, role: state.role };
    },
  };
  const streams = new MeStreams(bus, access, config, { warn() {} });
  const params = { orgId: "o1", accountId: "a1", credential: async () => null };
  const open = async (opts: Parameters<typeof output>[0] = {}) => {
    const o = output(opts);
    const h = await streams.open(params, o.out);
    return { ...o, h };
  };
  return { runtime, bus, state, streams, open };
}

it.each(["conversation-state", "conversation-read"])(
  "forwards %s only from the signed-in account topic",
  async (kind) => {
    const t = setup();
    const s = await t.open();
    s.h.begin();
    try {
      const hint = { kind };
      t.bus.publish("acct.a2", hint);
      t.bus.publish(orgRoleTopic("o1", "member"), hint);
      t.bus.publish("acct.a1", { ...hint, conversationId: "c1" });
      expect(s.chunks).toEqual([]);
      t.bus.publish("acct.a1", hint);
      expect(s.chunks).toEqual([`event: hint\ndata: {"kind":"${kind}"}\n\n`]);
    } finally {
      s.h.close();
    }
  },
);

describe("MeStreams per-account cap", () => {
  it("at limit 1, ten opens leave exactly one stream", async () => {
    const t = setup({ max: 1 });
    const all = [];
    for (let i = 0; i < 10; i++) {
      const s = await t.open();
      s.h.begin();
      all.push(s);
    }
    expect(t.streams.size).toBe(1);
    expect(t.streams.countOf("a1")).toBe(1);
    for (const s of all.slice(0, 9)) {
      expect(s.ended()).toBe(true);
      expect(s.text()).toContain(SUPERSEDED);
    }
    const last = all[9];
    expect(last?.ended()).toBe(false);
    // the superseded streams' unsubscribes run after their close
    await waitFor(async () => t.bus.handlerCount("acct.a1") === 1, 2_000, "one subscription left");
  });

  it("a limit lowered by hot config applies at the next open", async () => {
    const t = setup({ max: 8 });
    const all = [];
    for (let i = 0; i < 5; i++) {
      const s = await t.open();
      s.h.begin();
      all.push(s);
    }
    t.runtime.meStreamMaxPerAccount = 2;
    const next = await t.open();
    next.h.begin();
    expect(t.streams.countOf("a1")).toBe(2);
    expect(t.streams.size).toBe(2);
    expect(all.slice(0, 4).map((s) => s.ended())).toEqual([true, true, true, true]);
    expect(all[4]?.ended()).toBe(false);
    expect(next.ended()).toBe(false);
  });

  it("closing the streams releases their slots", async () => {
    const t = setup();
    const a = await t.open();
    const b = await t.open();
    a.h.begin();
    b.h.begin();
    expect(t.streams.countOf("a1")).toBe(2);
    a.h.close();
    b.h.close();
    expect(t.streams.countOf("a1")).toBe(0);
    expect(t.streams.size).toBe(0);
  });

  it("a failed open supersedes nothing", async () => {
    const t = setup({ max: 1 });
    const live = await t.open();
    live.h.begin();
    t.bus.failSubscribe = true;
    await expect(t.open()).rejects.toThrow("redis down");
    expect(live.ended()).toBe(false);
    expect(live.text()).not.toContain(SUPERSEDED);
    expect(t.streams.countOf("a1")).toBe(1);
    expect(t.streams.size).toBe(1);
  });

  it("at limit 1, a client already gone (closed before begin) supersedes nothing", async () => {
    const t = setup({ max: 1 });
    const live = await t.open();
    live.h.begin();
    for (let i = 0; i < 5; i++) {
      // what the controller does when the socket is gone before the headers: close, no begin
      const gone = await t.open();
      gone.h.close();
    }
    expect(live.ended()).toBe(false);
    expect(live.text()).not.toContain(SUPERSEDED);
    expect(t.streams.countOf("a1")).toBe(1);
    expect(t.streams.size).toBe(1);
  });

  it("a stream counts against the cap only once it begins", async () => {
    const t = setup({ max: 1 });
    const early = await t.open();
    const next = await t.open();
    next.h.begin();
    expect(early.ended()).toBe(false);
    expect(t.streams.countOf("a1")).toBe(1);
    early.h.begin();
    expect(next.text()).toBe(`${SUPERSEDED}\n\n`);
    expect(next.ended()).toBe(true);
    expect(early.ended()).toBe(false);
    expect(t.streams.countOf("a1")).toBe(1);
  });
});

describe("MeStreams slow and broken clients", () => {
  it("a backlog over ME_STREAM_MAX_BACKLOG_BYTES aborts the stream", async () => {
    const t = setup();
    let backlog = 0;
    const s = await t.open({ backlog: () => backlog });
    s.h.begin();
    t.bus.publish("acct.a1", { kind: "inbox" });
    expect(s.ended()).toBe(false);
    backlog = ME_STREAM_MAX_BACKLOG_BYTES + 1;
    t.bus.publish("acct.a1", { kind: "inbox" });
    expect(s.aborted()).toBe(true);
    expect(t.streams.size).toBe(0);
    expect(t.streams.countOf("a1")).toBe(0);
  });

  it("a write that throws aborts the stream", async () => {
    const t = setup();
    let fail = false;
    const s = await t.open({ failWrites: () => fail });
    s.h.begin();
    fail = true;
    t.bus.publish("acct.a1", { kind: "inbox" });
    expect(s.aborted()).toBe(true);
    expect(t.streams.size).toBe(0);
  });
});

describe("MeStreams recheck", () => {
  it("a recheck that throws fails closed with event: error internal", async () => {
    const t = setup({ recheckMs: 10 });
    const s = await t.open();
    s.h.begin();
    t.state.throws = true;
    await waitFor(async () => s.ended(), 2_000, "the stream to close");
    expect(s.text()).toContain('event: error\ndata: {"code":"internal"}');
    expect(t.streams.size).toBe(0);
  });

  it("a topic dropped and quickly re-added delivers each hint once", async () => {
    const t = setup();
    t.state.role = "admin";
    const s = await t.open();
    s.h.begin();
    const conn = s.h as StreamHandle & {
      apply(role: string, superAdmin: boolean, notify: boolean): Promise<void>;
    };
    const admin = orgRoleTopic("o1", "admin");
    // the old subscription's removal is still in flight when the topic comes back
    t.bus.holdUnsubscribe = true;
    await conn.apply("member", false, false);
    await conn.apply("admin", false, false);
    expect(t.bus.handlerCount(admin)).toBe(2);
    t.bus.publish(admin, { kind: "inbox" });
    expect(s.chunks.filter((c) => c.startsWith("event: hint"))).toEqual([
      'event: hint\ndata: {"kind":"inbox"}\n\n',
    ]);
    t.bus.release();
    await waitFor(async () => t.bus.handlerCount(admin) === 1, 2_000, "the stale handler gone");
  });
});
