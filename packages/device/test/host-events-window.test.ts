import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeServiceEventFrame } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import {
  HostServiceEvents,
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
  for (let seq = 1; seq <= count; seq++)
    await writeFile(join(dir, name, String(seq).padStart(16, "0")), `${name}-${seq}`);
  await writeFile(join(dir, name, ".seq"), `${count}\n`);
}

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
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

it("the window stays below the kernel's cap of 32 events in flight", () => {
  expect(SERVICE_EVENT_WINDOW).toBeLessThan(32);
  expect(SERVICE_EVENT_WINDOW).toBeGreaterThan(0);
});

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
  expect(p.max()).toBeLessThanOrEqual(SERVICE_EVENT_WINDOW);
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
  expect(p.max()).toBeLessThanOrEqual(SERVICE_EVENT_WINDOW);
  // the services take turns: B does not wait for all of A
  expect(p.sent.slice(0, SERVICE_EVENT_WINDOW).some((m) => m.name === B)).toBe(true);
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
  await vi.waitFor(() => expect(p.sent).toHaveLength(SERVICE_EVENT_WINDOW));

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
  expect(p.sent).toHaveLength(SERVICE_EVENT_WINDOW);

  // the provider acknowledges what is in flight, oldest first, until all is delivered
  while (p.sent.length < 43 || p.inFlight.size > 0) {
    const oldest = p.sent.find((m) => p.inFlight.has(`${m.name}/${m.seq}`));
    if (oldest) await p.ack(oldest);
    else await new Promise<void>((resolve) => setImmediate(resolve));
    expect(p.inFlight.size).toBeLessThanOrEqual(SERVICE_EVENT_WINDOW);
  }
  expect(p.sent.map((m) => m.seq)).toEqual(range(1, 43));
  expect(p.sent.slice(40).map((m) => Buffer.from(m.body, "base64").toString())).toEqual([
    "l1",
    "l2",
    "l3",
  ]);
  expect(p.max()).toBe(SERVICE_EVENT_WINDOW);
});

it("a reconnect, and a restart of the program, resume from the unacknowledged events", async () => {
  const dir = await root();
  await seedBacklog(dir, A, 50);
  const e = events(dir);
  const first = provider(e, false);
  e.setSink(first.sink);
  await vi.waitFor(() => expect(first.sent).toHaveLength(SERVICE_EVENT_WINDOW));
  // 10 stored and acknowledged; the window refills behind them; then the connection drops
  for (const m of first.sent.slice(0, 10)) await first.ack(m);
  await vi.waitFor(() => expect(first.sent).toHaveLength(26));
  expect(seqsOf(first.sent, A)).toEqual(range(1, 26));
  e.clearSink(first.sink);

  // the new connection starts again from the oldest unacknowledged event, in order
  const second = provider(e, false);
  e.setSink(second.sink);
  await vi.waitFor(() => expect(second.sent).toHaveLength(SERVICE_EVENT_WINDOW));
  expect(seqsOf(second.sent, A)).toEqual(range(11, 26));
  for (const m of second.sent.slice(0, 5)) await second.ack(m);
  await vi.waitFor(() => expect(second.sent).toHaveLength(SERVICE_EVENT_WINDOW + 5));
  e.setSink(undefined);

  // a restarted program reads what is kept and resumes the same way
  const again = events(dir);
  const third = provider(again, true);
  again.setSink(third.sink);
  await vi.waitFor(async () => expect(await readdir(join(dir, A))).toEqual([".seq"]));
  expect(seqsOf(third.sent, A)).toEqual(range(16, 50));
  expect(third.max()).toBeLessThanOrEqual(SERVICE_EVENT_WINDOW);
});
