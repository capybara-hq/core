import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeServiceEventFrame } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import {
  HostServiceEvents,
  SERVICE_EVENT_RESEND_MS,
  SERVICE_EVENT_RESTART_MS,
  SERVICE_EVENT_WINDOW,
  type ServiceEventMessage,
} from "../src/services/host-events.js";

const A = "agents.a";
const B = "agents.b";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function root(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cap-he-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Events kept by an earlier run of the program: `<root>/<name>/<seq>` plus the seq record. */
async function seedBacklog(dir: string, name: string, count: number): Promise<void> {
  await mkdir(join(dir, name), { recursive: true });
  // Independent fixtures can be prepared together before the first delivery.
  for (let first = 1; first <= count; first += 16) {
    await Promise.all(
      range(first, Math.min(first + 15, count)).map((seq) =>
        writeFile(join(dir, name, String(seq).padStart(16, "0")), `${name}-${seq}`),
      ),
    );
  }
  await writeFile(join(dir, name, ".seq"), `${count}\n`);
}

it("does not warn on an empty queue without a sink or after the deadline", async () => {
  const dir = await root();
  const queue = events(dir);
  expect(await queue.flush(new AbortController().signal)).toBe(true);
  expect(await queue.flush(AbortSignal.abort())).toBe(true);
  await seedBacklog(dir, A, 1);
  expect(await events(dir).flush(AbortSignal.abort())).toBe(false);
});

/** No timer resends during a test: only acknowledgements move the window. */
function events(dir: string): HostServiceEvents {
  const e = new HostServiceEvents(dir, undefined, { resendMs: 600_000 });
  cleanups.push(async () => e.setSink(undefined));
  return e;
}

/**
 * A provider on one connection: records every event sent and the most in flight at once (sent,
 * not acknowledged); `auto` acknowledges each one on a later turn of the event loop.
 */
function provider(e: HostServiceEvents, auto: boolean) {
  const sent: ServiceEventMessage[] = [];
  const inFlight = new Set<string>();
  let maxInFlight = 0;
  const ack = async (m: { name: string; seq: number }) => {
    inFlight.delete(`${m.name}/${m.seq}`);
    await e.ack(m.name, m.seq);
  };
  const sink = (m: ServiceEventMessage) => {
    sent.push(m);
    inFlight.add(`${m.name}/${m.seq}`);
    maxInFlight = Math.max(maxInFlight, inFlight.size);
    if (auto) setImmediate(() => void ack(m));
    return true;
  };
  return { sent, sink, ack, inFlight, max: () => maxInFlight };
}

const seqsOf = (sent: ServiceEventMessage[], name: string) =>
  sent.filter((m) => m.name === name).map((m) => m.seq);
/** Events in flight at most: the window's last place is the probe's. */
const IN_FLIGHT = SERVICE_EVENT_WINDOW - 1;
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

it("delivers a backlog of 500 events completely without exceeding the window", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 500);
  const e = events(dir);
  const p = provider(e, true);
  e.setSink(p.sink);
  await vi.waitFor(async () => expect(await readdir(join(dir, A))).toEqual([".seq"]), {
    timeout: 20_000,
  });
  expect(seqsOf(p.sent, A)).toEqual(range(1, 500));
  expect(p.sent[0]?.body).toBe(Buffer.from(`${A}-1`).toString("base64"));
  expect(p.max()).toBeLessThanOrEqual(IN_FLIGHT);
});

it("the window is one per connection across services, each service in order", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 200);
  await seedBacklog(dir, B, 200);
  const e = events(dir);
  const p = provider(e, true);
  e.setSink(p.sink);
  await vi.waitFor(() => expect(p.sent).toHaveLength(400), { timeout: 20_000 });
  expect(seqsOf(p.sent, A)).toEqual(range(1, 200));
  expect(seqsOf(p.sent, B)).toEqual(range(1, 200));
  expect(p.max()).toBeLessThanOrEqual(IN_FLIGHT);
  // the services take turns: B does not wait for all of A
  expect(p.sent.slice(0, IN_FLIGHT).some((m) => m.name === B)).toBe(true);
});

it("live events wait behind the backlog, in order, and the window holds", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 40);
  const e = events(dir);
  const socketPath = join(dir, "e");
  const server = await e.listen(A, socketPath);
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const p = provider(e, false);
  e.setSink(p.sink);
  await vi.waitFor(() => expect(p.sent).toHaveLength(IN_FLIGHT));

  const conn = createConnection(socketPath);
  cleanups.push(async () => {
    conn.destroy();
  });
  await new Promise<void>((resolve) => conn.once("connect", () => resolve()));
  for (const body of ["l1", "l2", "l3"])
    conn.write(encodeServiceEventFrame({ seq: 0, body: new TextEncoder().encode(body) }));
  // numbered after the backlog, kept, and not sent while the window is full
  await vi.waitFor(async () =>
    expect((await readdir(join(dir, A))).filter((f) => f !== ".seq")).toHaveLength(43),
  );
  expect(p.sent).toHaveLength(IN_FLIGHT);

  // the provider acknowledges what is in flight, oldest first, until all is delivered
  while (p.sent.length < 43 || p.inFlight.size > 0) {
    const oldest = p.sent.find((m) => p.inFlight.has(`${m.name}/${m.seq}`));
    if (oldest) await p.ack(oldest);
    else await new Promise<void>((resolve) => setImmediate(resolve));
    expect(p.inFlight.size).toBeLessThanOrEqual(IN_FLIGHT);
  }
  expect(p.sent.map((m) => m.seq)).toEqual(range(1, 43));
  expect(p.sent.slice(40).map((m) => Buffer.from(m.body, "base64").toString())).toEqual([
    "l1",
    "l2",
    "l3",
  ]);
  expect(p.max()).toBe(IN_FLIGHT);
});

it("a reconnect, and a restart of the program, resume from the unacknowledged events", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 50);
  const e = events(dir);
  const first = provider(e, false);
  e.setSink(first.sink);
  await vi.waitFor(() => expect(first.sent).toHaveLength(IN_FLIGHT));
  // 10 stored and acknowledged; the window refills behind them; then the connection drops
  for (const m of first.sent.slice(0, 10)) await first.ack(m);
  await vi.waitFor(() => expect(first.sent).toHaveLength(IN_FLIGHT + 10));
  expect(seqsOf(first.sent, A)).toEqual(range(1, IN_FLIGHT + 10));
  e.clearSink(first.sink);

  // the new connection starts again from the oldest unacknowledged event, in order
  const second = provider(e, false);
  e.setSink(second.sink);
  await vi.waitFor(() => expect(second.sent).toHaveLength(IN_FLIGHT));
  expect(seqsOf(second.sent, A)).toEqual(range(11, IN_FLIGHT + 10));
  for (const m of second.sent.slice(0, 5)) await second.ack(m);
  await vi.waitFor(() => expect(second.sent).toHaveLength(IN_FLIGHT + 5));
  e.setSink(undefined);

  // a restarted program reads what is kept and resumes the same way
  const again = events(dir);
  const third = provider(again, true);
  again.setSink(third.sink);
  await vi.waitFor(async () => expect(await readdir(join(dir, A))).toEqual([".seq"]));
  expect(seqsOf(third.sent, A)).toEqual(range(16, 50));
  expect(third.max()).toBeLessThanOrEqual(IN_FLIGHT);
});

/** The kernel's dial-in gateway cap (`MAX_EVENTS_IN_FLIGHT`, packages/kernel/src/dial-in/gateway.ts). */
const GATEWAY_MAX_EVENTS_IN_FLIGHT = 32;
/** The frames host service events may put in the gateway: the window plus the one being acked. */
const FRAME_BOUND = SERVICE_EVENT_WINDOW + 1;

/**
 * A fake dial-in gateway with its provider, as the kernel runs them: frames wait in order and are
 * handled one at a time; handling stores the event and awaits the device's ack. `failStore`: the
 * store of each listed seq fails once; `alwaysFail`: every time; `loseAck`: stored once, that ack
 * never arrives; `down`: every store fails while it returns true (a deployment outage); `cap`: a
 * frame arriving while that many wait is dropped (the kernel's cap for host service events).
 * Counts the frames waiting, duplicates included, with the one being handled, at every send.
 */
function gateway(
  e: HostServiceEvents,
  o: {
    failStore?: number[];
    alwaysFail?: string[];
    loseAck?: number[];
    down?: () => boolean;
    cap?: number;
  } = {},
) {
  const queue: ServiceEventMessage[] = [];
  const sent: ServiceEventMessage[] = [];
  const stored = new Set<string>();
  const failStore = new Set(o.failStore ?? []);
  const alwaysFail = new Set(o.alwaysFail ?? []);
  const loseAck = new Set(o.loseAck ?? []);
  let handling = 0;
  let maxFrames = 0;
  let dropped = 0;
  const sink = (m: ServiceEventMessage) => {
    sent.push(m);
    if (o.cap !== undefined && queue.length + handling >= o.cap) {
      dropped++;
      return true;
    }
    queue.push(m);
    maxFrames = Math.max(maxFrames, queue.length + handling);
    return true;
  };
  const handleOne = async () => {
    const m = queue.shift();
    if (!m) return;
    handling = 1;
    try {
      if (o.down?.() || alwaysFail.has(`${m.name}/${m.seq}`) || failStore.delete(m.seq)) return;
      stored.add(`${m.name}/${m.seq}`);
      if (loseAck.delete(m.seq)) return;
      await e.ack(m.name, m.seq);
    } finally {
      handling = 0;
    }
  };
  return {
    queue,
    sent,
    stored,
    sink,
    handleOne,
    maxFrames: () => maxFrames,
    dropped: () => dropped,
  };
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
/** File system requests still running in this process (the device's reads, writes and closes). */
const fsBusy = () =>
  process.getActiveResourcesInfo().some((r) => r.startsWith("FSReq") || r === "CloseReq");
/**
 * Lets the device's real file I/O finish while timers are fake: returns once a turn of the event
 * loop ends with no file system request running, so the fake clock never runs ahead of a read the
 * device started (on a slow disk a fixed number of turns is not enough).
 */
async function io(): Promise<void> {
  do await turn();
  while (fsBusy());
}

/** With fake timers: handles frames until `done`, advancing the clock whenever none waits. */
async function run(
  gw: ReturnType<typeof gateway> | (() => ReturnType<typeof gateway>),
  done: () => Promise<boolean>,
  stepMs = 10,
): Promise<void> {
  for (let i = 0; i < 100_000; i++) {
    if (await done()) return;
    const g = typeof gw === "function" ? gw() : gw;
    if (g.queue.length > 0) await g.handleOne();
    else {
      await io();
      await vi.advanceTimersByTimeAsync(stepMs);
    }
  }
  throw new Error("the events were not delivered");
}

function fakeTimers(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  cleanups.push(async () => {
    vi.useRealTimers();
  });
}

/** Kept events left per service (the `.seq` record aside). */
const left = async (dir: string, name: string) =>
  (await readdir(join(dir, name)).catch(() => [] as string[])).filter((f) => f !== ".seq");
const allAcked =
  (dir: string, ...names: string[]) =>
  async () => {
    for (const name of names) if ((await left(dir, name)).length > 0) return false;
    return true;
  };

function events50(dir: string, resendMs = 50): HostServiceEvents {
  const e = new HostServiceEvents(dir, undefined, { resendMs });
  cleanups.push(async () => e.setSink(undefined));
  return e;
}

it("a stalled provider gets at most the window, resends and the probe included", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 100);
  await seedBacklog(dir, B, 20);
  fakeTimers();
  const e = events50(dir);
  // seq 5 of each service fails its store the first time
  const g = gateway(e, { failStore: [5] });
  e.setSink(g.sink);
  await vi.waitFor(() => expect(g.queue).toHaveLength(IN_FLIGHT));

  // the provider stalls far longer than many resend waits: one probe, nothing more
  for (let i = 0; i < 200; i++) {
    await io();
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(g.sent).toHaveLength(SERVICE_EVENT_WINDOW);

  // it handles some, then stalls again with the failed store's resend due
  for (let i = 0; i < 12; i++) await g.handleOne();
  for (let i = 0; i < 200; i++) {
    await io();
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(g.queue.length).toBeLessThanOrEqual(SERVICE_EVENT_WINDOW);

  // then everything is delivered
  await run(g, allAcked(dir, A, B));
  expect(seqsOf(g.sent, A).filter((s) => s === 5).length).toBeGreaterThanOrEqual(2);
  // each service's first sends are in seq order
  for (const name of [A, B]) {
    const firsts = [...new Set(seqsOf(g.sent, name))];
    expect(firsts).toEqual([...firsts].sort((a, b) => a - b));
  }
  expect(g.maxFrames()).toBeLessThanOrEqual(FRAME_BOUND);
  expect(FRAME_BOUND).toBeLessThan(GATEWAY_MAX_EVENTS_IN_FLIGHT);
});

it("a failed store of the last event sent is recovered on the live connection", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 1);
  fakeTimers();
  const e = events50(dir);
  const g = gateway(e, { failStore: [1] });
  e.setSink(g.sink);
  await run(g, allAcked(dir, A));
  expect(seqsOf(g.sent, A)).toEqual([1, 1]);
  expect(g.stored).toEqual(new Set([`${A}/1`]));
});

it("a whole window of failed stores is recovered on the live connection", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 40);
  fakeTimers();
  const e = events50(dir);
  // every event in flight fails, so no ack comes until something is resent (a short outage)
  const g = gateway(e, { failStore: range(1, SERVICE_EVENT_WINDOW) });
  e.setSink(g.sink);
  await run(g, allAcked(dir, A));
  expect(g.stored.size).toBe(40);
  expect(g.maxFrames()).toBeLessThanOrEqual(FRAME_BOUND);
});

it("ten failed stores are all stored again within two minutes, at the default waits", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 32);
  fakeTimers();
  const e = events50(dir, 5_000);
  const g = gateway(e, { failStore: range(1, 10) });
  const start = Date.now();
  e.setSink(g.sink);
  await run(g, allAcked(dir, A), 100);
  expect(Date.now() - start).toBeLessThan(120_000);
  expect(g.stored.size).toBe(32);
  expect(g.maxFrames()).toBeLessThanOrEqual(FRAME_BOUND);
});

it("an event whose store always fails does not block the others", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 30);
  await seedBacklog(dir, B, 10);
  fakeTimers();
  const e = events50(dir);
  // A's seq 3 always fails; seqs 4 and 7 of both services fail once
  const g = gateway(e, { alwaysFail: [`${A}/3`], failStore: [4, 7] });
  e.setSink(g.sink);
  await run(g, async () => (await left(dir, A)).length === 1 && (await left(dir, B)).length === 0);
  expect(await left(dir, A)).toEqual([String(3).padStart(16, "0")]);
  expect(g.stored.size).toBe(39);
  expect(seqsOf(g.sent, A).filter((s) => s === 3).length).toBeGreaterThanOrEqual(2);
  expect(g.maxFrames()).toBeLessThanOrEqual(FRAME_BOUND);
});

it("lost acks are recovered on the live connection, the last one by the probe", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 30);
  fakeTimers();
  const e = events50(dir);
  // seq 3 is stored but its ack is lost; so is the ack of seq 30, the last one
  const g = gateway(e, { loseAck: [3, 30] });
  e.setSink(g.sink);
  await run(g, allAcked(dir, A));
  expect(seqsOf(g.sent, A).filter((s) => s === 3)).toHaveLength(2);
  expect(seqsOf(g.sent, A).filter((s) => s === 30)).toHaveLength(2);
  expect(g.maxFrames()).toBeLessThanOrEqual(FRAME_BOUND);
});

type Gateway = ReturnType<typeof gateway>;

/**
 * Connections that the device closes when a probe stays unanswered: each restart drops the old
 * gateway (its queue goes with the connection) and opens a new one after a reconnect backoff.
 */
function connections(e: HostServiceEvents, o: Parameters<typeof gateway>[1] = {}) {
  const all: Gateway[] = [];
  const open = () => {
    const g = gateway(e, o);
    all.push(g);
    e.setSink(g.sink, () => {
      e.clearSink(g.sink);
      setTimeout(open, 1_000);
    });
  };
  open();
  return { current: () => all.at(-1) as Gateway, all };
}

/** Writes live events of `name` to its event socket (outside the events' directory). */
async function liveWriter(e: HostServiceEvents, name: string) {
  const socketPath = join(await root(), "e");
  const server = await e.listen(name, socketPath);
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const conn = createConnection(socketPath);
  cleanups.push(async () => {
    conn.destroy();
  });
  await new Promise<void>((resolve) => conn.once("connect", () => resolve()));
  return (body: string) =>
    conn.write(encodeServiceEventFrame({ seq: 0, body: new TextEncoder().encode(body) }));
}

it("a deployment outage that outlasts the probe is recovered by a reconnect (one event)", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 1);
  fakeTimers();
  const e = events50(dir, SERVICE_EVENT_RESEND_MS);
  const start = Date.now();
  // the store fails for 12 s: the first send and the first probe both fail
  const c = connections(e, { down: () => Date.now() - start < 12_000 });
  await run(c.current, allAcked(dir, A), 100);
  expect(c.all.length).toBe(2);
  expect(Date.now() - start).toBeLessThan(SERVICE_EVENT_RESTART_MS + 20_000);
});

it("a deployment outage of two minutes delivers a whole backlog once it ends", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 40);
  await seedBacklog(dir, B, 10);
  fakeTimers();
  const e = events50(dir, SERVICE_EVENT_RESEND_MS);
  const start = Date.now();
  const c = connections(e, { down: () => Date.now() - start < 120_000 });
  await run(c.current, allAcked(dir, A, B), 100);
  // reconnects after 60 s, then 120 s of quiet: delivered within the kernel's 5 minute gap skip
  expect(c.all.length).toBeGreaterThanOrEqual(2);
  expect(Date.now() - start).toBeLessThan(300_000);
  // no reconnect loop: one minute, then two, between reconnects
  expect(c.all.length).toBeLessThanOrEqual(3);
  for (const name of [A, B]) {
    const stored = c.all.flatMap((g) => [...g.stored].filter((k) => k.startsWith(`${name}/`)));
    expect(new Set(stored).size).toBe(name === A ? 40 : 10);
  }
  for (const g of c.all) expect(g.maxFrames()).toBeLessThanOrEqual(FRAME_BOUND);
});

it("two separate single failed stores on a quiet service are both recovered", async () => {
  const dir = await root();
  fakeTimers();
  const e = events50(dir);
  const write = await liveWriter(e, A);
  const c = connections(e, { failStore: [1, 2] });
  // the first fails, is probed, and the probe's ack is credited to the first copy
  write("one");
  await run(c.current, async () => c.current().sent.length === 1);
  await run(c.current, async () => c.current().stored.has(`${A}/1`));
  await run(c.current, allAcked(dir, A));
  // a second failure later on the same connection is probed too
  write("two");
  await run(c.current, async () => c.current().sent.length === 3);
  await run(c.current, async () => c.current().stored.has(`${A}/2`));
  await run(c.current, allAcked(dir, A));
  expect(c.all).toHaveLength(1);
  expect(seqsOf(c.current().sent, A)).toEqual([1, 1, 2, 2]);
});

it("frames the gateway drops beyond its cap are sent again later", async () => {
  const dir = await root();
  const names = Array.from({ length: 20 }, (_, i) => `agents.s${String(i).padStart(2, "0")}`);
  for (const name of names) await seedBacklog(dir, name, 3);
  fakeTimers();
  const e = events50(dir);
  // the previous connection: its last frame is being handled as the connection drops
  const old = gateway(e);
  e.setSink(old.sink);
  await vi.waitFor(() => expect(old.queue).toHaveLength(IN_FLIGHT));
  const late = old.queue.at(-1) as ServiceEventMessage;
  e.clearSink(old.sink);
  // a cap below what a late ack can let through, so frames are dropped
  const g = gateway(e, { cap: IN_FLIGHT });
  e.setSink(g.sink);
  await vi.waitFor(() => expect(g.queue).toHaveLength(IN_FLIGHT));
  // the old connection's ack lands now and is credited to the new copy (proving too much)
  await e.ack(late.name, late.seq);
  // the provider has not moved: the next pass resends what the ack seemed to prove, and the
  // gateway, already full, drops it
  for (let i = 0; i < 10; i++) {
    await io();
    await vi.advanceTimersByTimeAsync(50);
  }
  await io();
  expect(g.dropped()).toBeGreaterThan(0);
  await run(g, allAcked(dir, ...names));
  for (const name of names) {
    const firsts = [...new Set(seqsOf(g.sent, name))];
    expect(firsts).toEqual([...firsts].sort((a, b) => a - b));
  }
});
