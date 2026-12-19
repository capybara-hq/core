import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionDbConnection } from "../../src/db/extension-db.js";
import {
  type IsolatedPgBorrowDiagnostic,
  type IsolatedPgConnectDiagnostic,
  isolationPgBorrowDiagnostics,
  isolationPgConnectDiagnostics,
} from "../../src/extensions/isolated/diagnostics.js";
import { IsolatedDbCredential } from "../../src/extensions/isolated/pg-credential.js";
import {
  type PgLaneSocket,
  type PgMultiplexer,
  type PgMultiplexerLimits,
  startPgMultiplexer,
} from "../../src/extensions/isolated/pg-multiplexer.js";
import {
  type FakePgUpstream,
  failure,
  frame,
  ok,
  startFakePgUpstream,
} from "../helpers/fake-pg-upstream.js";

// The multiplexer's upstream half against a scripted PostgreSQL (plan task 3.1a): the borrow
// preparation runs before the client's first message, and a backend whose preparation fails is
// destroyed, never returned; the kernel's SCRAM checks and the credential's rotation recovery
// (ported from the per-lane gate); and what a misbehaving child cannot do to the kernel: hold
// unbounded bytes (backpressure, batch caps, the batch timer), get a backend a cancel may still
// hit, or leave an unsynced pipeline on a pooled backend; borrows queue per org in turn.
const LOGIN = "extension_alpha";
const MIB = 1024 * 1024;
const DB = "capybara";
const FIRST = "first-dedicated-password";
const SECOND = "second-dedicated-password";

let root: string;
let fake: FakePgUpstream;
let mux: PgMultiplexer;
let lane: PgLaneSocket;
let childDir: string;
let candidates: ExtensionDbConnection[];
let refusals: string[];
/** The transports of backends destroyed for an unconfirmed cancel (the metric's calls). */
let unconfirmed: string[];
let limits: PgMultiplexerLimits;
const clients: pg.Client[] = [];
const raws: Socket[] = [];
const leases: AbortController[] = [];

const connection = (password: string, revision: number): ExtensionDbConnection => ({
  login: LOGIN,
  url: `postgresql://${LOGIN}:${password}@localhost/${DB}`,
  revision,
});

beforeEach(async () => {
  root = await mkdtemp("/tmp/cap-pg-mux-up-");
  fake = await startFakePgUpstream(join(root, ".s.PGSQL.5432"), LOGIN);
  fake.accepted.add(FIRST);
  candidates = [connection(FIRST, 1)];
  refusals = [];
  unconfirmed = [];
  limits = {
    backendsPerLogin: 2,
    backendIdleMs: 60_000,
    statementTimeoutMs: 60_000,
    idleInTransactionMs: 60_000,
  };
  mux = await startPgMultiplexer({
    directory: root,
    upstream: { kind: "socket", path: join(root, ".s.PGSQL.5432"), port: 5432 },
    login: LOGIN,
    database: DB,
    schema: "plugin_alpha",
    credential: new IsolatedDbCredential(LOGIN, connection(FIRST, 1), {
      candidates: async () => candidates,
    }),
    rls: "enforce",
    limits: () => limits,
    // small lane and multiplexer budgets, so a few connections reach them
    bufferLimits: { lane: 4 * MIB, multiplexer: 6 * MIB },
    onRefusal: (reason) => refusals.push(reason),
    onCancelUnconfirmed: (transport) => unconfirmed.push(transport),
  });
  lane = await mux.openLane(randomUUID());
  childDir = join(root, "child");
  await mkdir(childDir);
  await symlink(lane.socket, join(childDir, ".s.PGSQL.5432"));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const socket of raws.splice(0)) socket.destroy();
  fake?.releaseCancels();
  await Promise.allSettled(clients.splice(0).map((client) => client.end()));
  for (const controller of leases.splice(0)) controller.abort();
  await mux?.close();
  await fake?.close();
  await rm(root, { recursive: true, force: true });
});

function child(orgId = "org-a", principal = "service"): pg.Client {
  const controller = new AbortController();
  leases.push(controller);
  const client = new pg.Client({
    host: childDir,
    port: 5432,
    user: LOGIN,
    database: DB,
    password: async () => lane.lease({ orgId, principal, signal: controller.signal }),
  });
  client.on("error", () => {});
  clients.push(client);
  return client;
}

/** A child speaking the wire protocol itself, authenticated on the lane, after its ReadyForQuery. */
interface RawChild {
  socket: Socket;
  /** Messages from the multiplexer: type and body. */
  received: { type: string; body: Buffer }[];
  closed: Promise<void>;
  send(bytes: Buffer): boolean;
}

async function rawChild(
  orgId = "org-a",
  on: PgLaneSocket = lane,
  principal = "service",
): Promise<RawChild> {
  const controller = new AbortController();
  leases.push(controller);
  const socket = createConnection(on.socket);
  raws.push(socket);
  socket.on("error", () => {});
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const received: { type: string; body: Buffer }[] = [];
  let buffer = Buffer.alloc(0);
  socket.on("data", (bytes: Buffer) => {
    buffer = Buffer.concat([buffer, bytes]);
    while (buffer.length >= 5 && buffer.length >= buffer.readUInt32BE(1) + 1) {
      const end = buffer.readUInt32BE(1) + 1;
      received.push({
        type: String.fromCharCode(buffer[0] as number),
        body: buffer.subarray(5, end),
      });
      buffer = buffer.subarray(end);
    }
  });
  await once(socket, "connect");
  const params = Buffer.from(`user\0${LOGIN}\0database\0${DB}\0\0`);
  const startup = Buffer.alloc(8 + params.length);
  startup.writeUInt32BE(startup.length);
  startup.writeUInt32BE(196608, 4);
  params.copy(startup, 8);
  socket.write(startup);
  await until(() => received.some((m) => m.type === "R"));
  socket.write(frame("p", `${on.lease({ orgId, principal, signal: controller.signal })}\0`));
  await until(() => received.some((m) => m.type === "Z"));
  return { socket, received, closed, send: (bytes) => socket.write(bytes) };
}

/**
 * Waits until `check` holds, looking again after every turn of the event loop: a wait on the
 * sockets' and the multiplexer's state with no window of its own (the test's timeout bounds it), so
 * a loaded machine makes it slower, never red.
 */
async function until(check: () => boolean): Promise<void> {
  while (!check()) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * The multiplexer's time limits run on a test clock (its `setTimeout` and `performance.now`):
 * which limit expires first is decided by the clock the test advances, never by how fast a loaded
 * machine runs. Socket I/O and {@link until} stay real.
 */
function clockControlled(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
}

/** The SQLSTATE of each ErrorResponse a raw child got. */
const errorCodes = (raw: RawChild) =>
  raw.received
    .filter((m) => m.type === "E")
    .map((m) => /(?:^|\0)C([0-9A-Z]{5})\0/.exec(m.body.toString("latin1"))?.[1]);

const parse = (sql: string) => frame("P", `\0${sql}\0\0\0`);
const bind = () => frame("B", Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]));
const execute = () => frame("E", Buffer.from([0, 0, 0, 0, 0]));
const begun = () => Buffer.concat([frame("C", "BEGIN\0"), frame("Z", "T")]);

/** Sends a child's cancel request for `client`'s connection on the lane socket. */
async function cancelRequest(client: pg.Client): Promise<void> {
  const { processID, secretKey } = client as unknown as { processID: number; secretKey: number };
  const request = Buffer.alloc(16);
  request.writeUInt32BE(16);
  request.writeUInt32BE(80877102, 4);
  request.writeInt32BE(processID, 8);
  request.writeInt32BE(secretKey, 12);
  const cancel = createConnection(lane.socket);
  cancel.on("error", () => {});
  await once(cancel, "connect");
  cancel.end(request);
}

/** The org of each borrow preparation the upstream ran, in order. */
const preparedOrgs = () =>
  fake.queries.flatMap((sql) => /set_config\('capybara\.org_id', '([^']*)'/.exec(sql)?.[1] ?? []);

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code ?? "no-code";
  }
}

it("prepares each borrow with DISCARD ALL and the org scope before the client's first message", async () => {
  const client = child("org-a");
  await client.connect();
  await client.query("select 1");
  expect(fake.queries).toEqual([
    "DISCARD ALL",
    expect.stringMatching(/^SELECT pg_catalog\.set_config\('capybara\.org_id', 'org-a', false\)/),
    "select 1",
  ]);
  expect(fake.queries[1]).toContain("set_config('capybara.rls', 'enforce', false)");
  expect(fake.queries[1]).toContain(`set_config('search_path', '"plugin_alpha", public', false)`);
});

it("destroys a backend whose DISCARD ALL fails, never forwarding the client's message to it", async () => {
  fake.answer = (sql) => (sql === "DISCARD ALL" ? failure() : ok());
  const client = child();
  await client.connect();
  // both attempts' backends fail their preparation: the statement is refused, not run
  expect(await codeOf(client.query("select 'secret' as payload"))).toBe("53300");
  expect(fake.queries.filter((sql) => sql.includes("payload"))).toEqual([]);
  expect(mux.stats().backends).toBe(0);
  // a working preparation again: a fresh backend serves the client
  fake.answer = () => ok();
  await client.query("select 1");
  expect(mux.stats().backends).toBe(1);
});

it("destroys a backend whose scope setting fails", async () => {
  fake.answer = (sql) => (sql.startsWith("SELECT pg_catalog.set_config") ? failure() : ok());
  const client = child();
  await client.connect();
  expect(await codeOf(client.query("select 'payload'"))).toBe("53300");
  expect(fake.queries.filter((sql) => sql.includes("payload"))).toEqual([]);
  expect(mux.stats().backends).toBe(0);
});

it("refuses an upstream that cannot prove it knows the verifier", async () => {
  fake.mode = "bad-signature";
  const client = child();
  expect(await codeOf(client.connect())).toBe("08006");
  expect(refusals).toContain("server_signature");
  expect(mux.stats().backends).toBe(0);
});

it("refuses an upstream that offers no SCRAM", async () => {
  fake.mode = "md5";
  const client = child();
  expect(await codeOf(client.connect())).toBe("08006");
  expect(refusals).toContain("unsupported_method");
});

it("recovers a rotated password once, then serves with it", async () => {
  fake.accepted = new Set([SECOND]);
  candidates = [connection(SECOND, 2)];
  // the recovery's probe session exits slowly: the pool's new login waits for it, so the pool
  // never has more sessions than the one slot its login holds
  fake.holdTerminated = true;
  const client = child();
  const connected = client.connect();
  await until(() => fake.terminated.length === 1);
  expect(fake.logins.ok).toBe(1);
  fake.releaseTerminated();
  await connected;
  await client.query("select 1");
  expect(fake.peakSessions).toBe(1);
  expect(fake.logins.refused).toBeGreaterThanOrEqual(1);
  expect(fake.logins.ok).toBeGreaterThanOrEqual(1);
});

it("pauses a child that writes while it waits for a backend, holding a bounded amount", async () => {
  limits.backendsPerLogin = 1;
  fake.answer = (sql) => (sql === "begin" ? begun() : ok());
  const holder = child("org-a");
  await holder.connect();
  await holder.query("begin");
  const flood = await rawChild("org-b");
  let peak = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      peak = Math.max(peak, mux.stats().bufferedBytes);
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
  const statement = `select '${"x".repeat(32 * 1024)}'`;
  for (let i = 0; i < 128; i++) flood.send(frame("Q", `${statement}\0`));
  // 4 MiB written: the multiplexer stops reading at its budget while the borrow waits
  await until(() => mux.stats().bufferedBytes > 1024 * 1024);
  expect(mux.stats().waiting).toBe(1);
  expect(flood.socket.writableLength).toBeGreaterThan(0);
  // the backend comes back: the child's messages flow again, all of them
  await holder.query("commit");
  await until(() => fake.queries.filter((sql) => sql === statement).length === 128);
  sampling = false;
  await sampler;
  expect(peak).toBeLessThan(1.25 * 1024 * 1024);
  await until(() => mux.stats().bufferedBytes === 0);
});

it("closes a child whose Parse is never followed by Sync, before borrowing", async () => {
  limits.idleInTransactionMs = 200;
  const raw = await rawChild();
  raw.send(parse("select 1"));
  await raw.closed;
  expect(errorCodes(raw)).toEqual(["08P01"]);
  // never borrowed: the only backend is the one the startup logged in, idle
  expect(fake.queries).toEqual([]);
  expect(mux.stats()).toMatchObject({ borrowed: 0, bufferedBytes: 0, clients: 0 });
});

it("closes a child whose batch passes the message cap before its Sync", async () => {
  const raw = await rawChild();
  raw.send(Buffer.concat(Array.from({ length: 1025 }, () => parse("select 1"))));
  await raw.closed;
  expect(errorCodes(raw)).toEqual(["54000"]);
  expect(fake.queries).toEqual([]);
  expect(mux.stats()).toMatchObject({ borrowed: 0, bufferedBytes: 0 });
});

it("closes a child that announces a message over 32 MiB, buffering none of it", async () => {
  const raw = await rawChild();
  const head = Buffer.alloc(5);
  head.write("Q", 0, "latin1");
  head.writeUInt32BE(64 * 1024 * 1024, 1);
  raw.send(Buffer.concat([head, Buffer.alloc(16, 0x78)]));
  await raw.closed;
  expect(errorCodes(raw)).toEqual(["08P01"]);
  expect(mux.stats()).toMatchObject({ bufferedBytes: 0, clients: 0 });
});

it("destroys a backend its child left mid-pipeline (Flush, no Sync), never pooling it", async () => {
  const raw = await rawChild();
  raw.send(Buffer.concat([parse("select 1"), bind(), execute(), frame("H", "")]));
  await until(() => mux.stats().borrowed === 1);
  raw.socket.destroy();
  await until(() => mux.stats().backends === 0);
  // the next borrower gets a fresh session
  const next = child();
  await next.connect();
  await next.query("select 1");
  expect(fake.logins.ok).toBe(2);
});

it("hands a cancelled backend to the next borrower only after PostgreSQL took the cancel", async () => {
  limits.backendsPerLogin = 1;
  fake.answer = (sql) => (sql === "select slow" ? undefined : ok());
  fake.holdCancels = true;
  const a = child("org-a");
  await a.connect();
  const slow = a.query("select slow");
  await until(() => fake.held.length === 1);
  await cancelRequest(a);
  await until(() => fake.cancelled.length === 1);
  const b = child("org-b");
  await b.connect();
  const next = b.query("select 2");
  await until(() => mux.stats().waiting === 1);
  // the statement finishes before the cancel lands: the backend is idle, but not handed over
  fake.held[0]?.reply(ok());
  await slow;
  expect(mux.stats().waiting).toBe(1);
  expect(preparedOrgs()).toEqual(["org-a"]);
  // PostgreSQL took the cancel: now b gets the same backend
  fake.releaseCancels();
  await next;
  expect(preparedOrgs()).toEqual(["org-a", "org-b"]);
  expect(fake.logins.ok).toBe(1);
  expect(unconfirmed).toEqual([]);
});

it("destroys a backend whose cancel PostgreSQL never confirms", async () => {
  limits.backendsPerLogin = 1;
  fake.answer = (sql) => (sql === "select slow" ? undefined : ok());
  fake.holdCancels = true;
  const a = child("org-a");
  await a.connect();
  const slow = a.query("select slow");
  await until(() => fake.held.length === 1);
  await cancelRequest(a);
  await until(() => fake.cancelled.length === 1);
  fake.held[0]?.reply(ok());
  await slow;
  const b = child("org-b");
  await b.connect();
  // served by a new session once the unconfirmed cancel's backend is gone
  await b.query("select 2");
  expect(fake.logins.ok).toBe(2);
  expect(mux.stats().backends).toBe(1);
  // counted once, by transport only
  expect(unconfirmed).toEqual(["socket"]);
});

it("serves waiting orgs in turn and refuses past an org's queue cap with an actionable error", async () => {
  limits.backendsPerLogin = 1;
  fake.answer = (sql) => (sql === "begin" ? begun() : ok());
  const holder = child("org-a");
  await holder.connect();
  await holder.query("begin");
  const waiting: Promise<unknown>[] = [];
  for (const [orgId, principal] of [
    ["org-b", "account:1"],
    ["org-b", "account:1"],
    ["org-b", "account:2"],
    ["org-c", "service"],
  ] as const) {
    const client = child(orgId, principal);
    await client.connect();
    waiting.push(client.query("select 1"));
    await until(() => mux.stats().waiting === waiting.length);
  }
  // fill org-b's queue to its cap, 16 borrows from each of two principals (one principal may
  // hold at most half); the next one is refused, the connection kept
  for (let i = 3; i < 32; i++) {
    const client = child("org-b", i < 17 ? "account:1" : "account:2");
    await client.connect();
    waiting.push(client.query("select 1"));
  }
  await until(() => mux.stats().waiting === 33);
  const refused = child("org-b", "account:3");
  await refused.connect();
  const error = await refused.query("select 1").catch((e: unknown) => e);
  expect(error).toMatchObject({
    code: "53300",
    message: "Too many transactions of this extension wait for a PostgreSQL backend",
  });
  expect((error as { hint?: string }).hint).toContain("backendsPerLogin");
  await holder.query("commit");
  await Promise.all(waiting);
  // org-c is not starved behind org-b's queue: it comes second
  expect(preparedOrgs().slice(0, 4)).toEqual(["org-a", "org-b", "org-c", "org-b"]);
});

it("rotates an org's waiting borrows between its principals, as their leases name them (#1519)", async () => {
  limits.backendsPerLogin = 1;
  fake.answer = (sql) => (sql === "begin" ? begun() : ok());
  const holder = child("org-a", "account:heavy");
  await holder.connect();
  await holder.query("begin");
  const order: string[] = [];
  const waiting: Promise<unknown>[] = [];
  for (const [name, principal] of [
    ["heavy-1", "account:heavy"],
    ["heavy-2", "account:heavy"],
    ["member", "account:member"],
  ] as const) {
    const client = child("org-a", principal);
    await client.connect();
    waiting.push(client.query(`select '${name}'`).then(() => order.push(name)));
    await until(() => mux.stats().waiting === waiting.length);
  }
  await holder.query("commit");
  await Promise.all(waiting);
  // without the lease's principal all three would be one principal, served in arrival order
  expect(order).toEqual(["heavy-1", "member", "heavy-2"]);
});

it("keeps half an org's waiting room from one principal, so a member still queues (#1519)", async () => {
  limits.backendsPerLogin = 1;
  fake.answer = (sql) => (sql === "begin" ? begun() : ok());
  const holder = child("org-a", "account:heavy");
  await holder.connect();
  await holder.query("begin");
  const waiting: Promise<unknown>[] = [];
  for (let i = 0; i < 16; i++) {
    const client = child("org-a", "account:heavy");
    await client.connect();
    waiting.push(client.query("select 1"));
  }
  await until(() => mux.stats().waiting === 16);
  const over = child("org-a", "account:heavy");
  await over.connect();
  expect(await codeOf(over.query("select 1"))).toBe("53300");
  const member = child("org-a", "account:member");
  await member.connect();
  const served = member.query("select 'member'");
  await until(() => mux.stats().waiting === 17);
  await holder.query("commit");
  await Promise.all([...waiting, served]);
  // the member waited one turn, not behind all 16
  expect(
    fake.queries
      .filter((sql) => sql === "select 1" || sql === "select 'member'")
      .indexOf("select 'member'"),
  ).toBe(1);
});

it("keeps the client input of many connections within the lane and multiplexer budgets, starving none", async () => {
  limits.backendsPerLogin = 1;
  const second = await mux.openLane(randomUUID());
  const children = [
    ...(await Promise.all([0, 1, 2].map(() => rawChild("org-a")))),
    ...(await Promise.all([0, 1, 2].map(() => rawChild("org-b", second)))),
  ];
  let peak = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      peak = Math.max(peak, mux.stats().bufferedBytes);
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
  // six 2 MiB statements at once: 12 MiB against a 6 MiB multiplexer budget
  const statements = children.map((_, i) => `select '${String(i).repeat(2 * MIB)}'`);
  for (const [i, raw] of children.entries()) raw.send(frame("Q", `${statements[i]}\0`));
  // every statement reaches the upstream and every child gets its answer
  for (const raw of children) {
    await until(() => raw.received.filter((m) => m.type === "Z").length === 2);
  }
  sampling = false;
  await sampler;
  expect(fake.queries.filter((sql) => statements.includes(sql))).toHaveLength(6);
  // the budget plus the one message still being read past it, and a socket chunk
  expect(peak).toBeLessThanOrEqual(6 * MIB + 2 * MIB + 256 * 1024);
  await until(() => mux.stats().bufferedBytes === 0);
});

it("closes a budget leader that leaves its message unfinished, and the others then complete", async () => {
  limits.idleInTransactionMs = 1_500;
  clockControlled();
  const stalled = await rawChild("org-a");
  const head = Buffer.alloc(5);
  head.write("Q", 0, "latin1");
  head.writeUInt32BE(4 + 6 * MIB, 1);
  // 5 of its 6 MiB, then nothing: over the 4 MiB lane budget, it is the lane's only reader
  stalled.send(Buffer.concat([head, Buffer.alloc(5 * MIB, 0x78)]));
  // all of it in the kernel (none still on the way) before its time limit can pass
  await until(() => stalled.socket.writableLength === 0 && mux.stats().bufferedBytes >= 5 * MIB);
  // the others' messages start later and wait paused: their time limit is frozen meanwhile
  const others = await Promise.all([0, 1].map(() => rawChild("org-a")));
  const statements = others.map((_, i) => `select '${String(i).repeat(2 * MIB)}'`);
  for (const [i, raw] of others.entries()) raw.send(frame("Q", `${statements[i]}\0`));
  // exactly the limit passes: the leader's timer is due; a paused connection's is frozen
  await vi.advanceTimersByTimeAsync(1_500);
  await stalled.closed;
  expect(errorCodes(stalled)).toEqual(["08P01"]);
  for (const raw of others) {
    await until(() => raw.received.filter((m) => m.type === "Z").length === 2);
  }
  expect(fake.queries.filter((sql) => statements.includes(sql))).toHaveLength(2);
});

it("over a budget made of batches, lets the connection with the largest batch reach its Sync", async () => {
  const statement = (i: number) => parse(`select '${String(i).repeat(16 * 1024)}'`);
  // the smaller batch's connection comes first (it wins ties), and its messages cross the budget
  const smaller = await rawChild("org-a");
  const larger = await rawChild("org-a");
  // 3 MiB of Parse messages, no Sync: under the 4 MiB lane budget
  larger.send(Buffer.concat(Array.from({ length: 192 }, () => statement(2))));
  await until(() => mux.stats().bufferedBytes >= 3 * MIB);
  // 1.5 MiB more from the other: over the budget, only the larger batch may keep reading
  smaller.send(Buffer.concat(Array.from({ length: 96 }, () => statement(1))));
  await until(() => mux.stats().bufferedBytes > 4 * MIB);
  larger.send(frame("S", ""));
  await until(() => larger.received.filter((m) => m.type === "Z").length === 2);
  // its batch went upstream: the lane is under budget and the other one finishes too
  smaller.send(frame("S", ""));
  await until(() => smaller.received.filter((m) => m.type === "Z").length === 2);
  await until(() => mux.stats().bufferedBytes === 0);
});

/** A Query message's header announcing `bytes` of body, and its first `sent` body bytes. */
function partialQuery(bytes: number, sent: number): Buffer {
  const head = Buffer.alloc(5);
  head.write("Q", 0, "latin1");
  head.writeUInt32BE(4 + bytes, 1);
  return Buffer.concat([head, Buffer.alloc(sent, 0x78)]);
}

it("freezes a paused connection's message time limit: a slow leader that started later goes first", async () => {
  limits.idleInTransactionMs = 1_500;
  clockControlled();
  const steady = await rawChild("org-a");
  const body = `select '${"a".repeat(3 * MIB)}'\0`;
  const message = frame("Q", body);
  // the steady connection's message starts first: 1 MiB of its 3 MiB
  steady.send(message.subarray(0, MIB));
  await until(() => mux.stats().bufferedBytes >= MIB);
  // a slow one starts a larger message later and stalls: over the 4 MiB lane budget, it leads
  const slow = await rawChild("org-a");
  slow.send(partialQuery(6 * MIB, 4 * MIB));
  // all of its 4 MiB in the kernel (none still on the way): over the 4 MiB lane budget
  await until(() => slow.socket.writableLength === 0 && mux.stats().bufferedBytes >= 5 * MIB);
  // the rest of the steady message waits unread while its connection is paused
  steady.send(message.subarray(MIB));
  // exactly the limit passes: the leader's timer is due; a paused connection's is frozen
  await vi.advanceTimersByTimeAsync(1_500);
  await slow.closed;
  expect(errorCodes(slow)).toEqual(["08P01"]);
  await until(() => steady.received.filter((m) => m.type === "Z").length === 2);
  expect(errorCodes(steady)).toEqual([]);
  expect(fake.queries).toContain(body.slice(0, -1));
});

it("freezes a paused connection's batch time limit: a slow leader that started later goes first", async () => {
  limits.idleInTransactionMs = 1_500;
  clockControlled();
  const steady = await rawChild("org-a");
  // the steady connection's batch starts first: 1 MiB of Parse messages, no Sync yet
  steady.send(
    Buffer.concat(Array.from({ length: 64 }, () => parse(`select '${"b".repeat(16 * 1024)}'`))),
  );
  await until(() => mux.stats().bufferedBytes >= MIB);
  const slow = await rawChild("org-a");
  slow.send(partialQuery(6 * MIB, 4 * MIB));
  // all of its 4 MiB in the kernel (none still on the way): over the 4 MiB lane budget
  await until(() => slow.socket.writableLength === 0 && mux.stats().bufferedBytes >= 5 * MIB);
  // its Sync waits unread while the connection is paused
  steady.send(frame("S", ""));
  // exactly the limit passes: the leader's timer is due; a paused connection's is frozen
  await vi.advanceTimersByTimeAsync(1_500);
  await slow.closed;
  expect(errorCodes(slow)).toEqual(["08P01"]);
  await until(() => steady.received.filter((m) => m.type === "Z").length === 2);
  expect(errorCodes(steady)).toEqual([]);
});

it("freezes a paused connection's idle-in-transaction limit: a slow leader that started later goes first", async () => {
  limits.idleInTransactionMs = 1_500;
  clockControlled();
  fake.answer = (sql) => (sql === "begin" ? begun() : ok());
  const steady = await rawChild("org-a");
  // in a transaction: its idle limit runs from the BEGIN's ReadyForQuery
  steady.send(frame("Q", "begin\0"));
  await until(() => steady.received.filter((m) => m.type === "Z").length === 2);
  const body = `select '${"c".repeat(3 * MIB)}'\0`;
  const message = frame("Q", body);
  steady.send(message.subarray(0, MIB));
  await until(() => mux.stats().bufferedBytes >= MIB);
  const slow = await rawChild("org-a");
  slow.send(partialQuery(6 * MIB, 4 * MIB));
  // all of its 4 MiB in the kernel (none still on the way): over the 4 MiB lane budget
  await until(() => slow.socket.writableLength === 0 && mux.stats().bufferedBytes >= 5 * MIB);
  steady.send(message.subarray(MIB));
  // exactly the limit passes: the leader's timer is due; a paused connection's is frozen
  await vi.advanceTimersByTimeAsync(1_500);
  await slow.closed;
  expect(errorCodes(slow)).toEqual(["08P01"]);
  await until(() => steady.received.filter((m) => m.type === "Z").length === 3);
  expect(errorCodes(steady)).toEqual([]);
  expect(fake.queries).toContain(body.slice(0, -1));
});

it("traces a borrow's backend wait, prelude and execution for diagnostics (#1519)", async () => {
  const events: IsolatedPgBorrowDiagnostic[] = [];
  const sink = (event: unknown) => events.push(event as IsolatedPgBorrowDiagnostic);
  isolationPgBorrowDiagnostics.subscribe(sink);
  try {
    const controller = new AbortController();
    leases.push(controller);
    const client = new pg.Client({
      host: childDir,
      port: 5432,
      user: LOGIN,
      database: DB,
      password: async () =>
        lane.lease({
          orgId: "org-a",
          principal: "service",
          signal: controller.signal,
          diagnosticCallId: "call-1",
        }),
    });
    client.on("error", () => {});
    clients.push(client);
    await client.connect();
    await client.query("select 1");
    await until(() => events.length === 1);
    const [borrow] = events;
    expect(borrow).toMatchObject({
      lane: expect.any(String),
      callId: "call-1",
      outcome: "released",
    });
    const { queuedAt, assignedAt, preparedAt, endedAt } = borrow as IsolatedPgBorrowDiagnostic;
    expect(assignedAt).not.toBeNull();
    expect(preparedAt).not.toBeNull();
    expect(queuedAt).toBeLessThanOrEqual(assignedAt as number);
    expect(assignedAt).toBeLessThanOrEqual(preparedAt as number);
    expect(preparedAt).toBeLessThanOrEqual(endedAt);
    // the prelude's pipelined pair answers in 1 round trip, the borrower's query in 1
    expect((borrow as IsolatedPgBorrowDiagnostic).roundTrips).toBe(2);
  } finally {
    isolationPgBorrowDiagnostics.unsubscribe(sink);
  }
});

/** A child whose lease the test ends itself. */
function leasedChild(orgId = "org-a", principal = "service") {
  const controller = new AbortController();
  leases.push(controller);
  const client = new pg.Client({
    host: childDir,
    port: 5432,
    user: LOGIN,
    database: DB,
    password: async () =>
      lane.lease({ orgId, principal, signal: controller.signal, diagnosticCallId: randomUUID() }),
  });
  client.on("error", () => {});
  clients.push(client);
  return { client, lease: controller };
}

/** The borrow traces published while `run` runs, in order. */
async function borrowTraces(run: () => Promise<void>): Promise<IsolatedPgBorrowDiagnostic[]> {
  const events: IsolatedPgBorrowDiagnostic[] = [];
  const sink = (event: unknown) => events.push(event as IsolatedPgBorrowDiagnostic);
  isolationPgBorrowDiagnostics.subscribe(sink);
  try {
    await run();
    return events;
  } finally {
    isolationPgBorrowDiagnostics.unsubscribe(sink);
  }
}

const discards = () => fake.queries.filter((sql) => sql === "DISCARD ALL").length;
/** No prepare-ahead prelude in flight (it counts as borrowed). */
const settled = () => until(() => mux.stats().borrowed === 0);

it("prepares the backend ahead for the connection's next transaction: no prelude round trip on its path (#1519)", async () => {
  const traces = await borrowTraces(async () => {
    const client = child("org-a");
    await client.connect();
    await client.query("select 1");
    await settled();
    await client.query("select 2");
  });
  // the full prelude still runs before the second transaction, just before it was asked for
  expect(fake.queries).toEqual([
    "DISCARD ALL",
    expect.stringMatching(/set_config\('capybara\.org_id', 'org-a', false\)/),
    "select 1",
    "DISCARD ALL",
    expect.stringMatching(/set_config\('capybara\.org_id', 'org-a', false\)/),
    "select 2",
  ]);
  const [first, second] = traces;
  expect(first).toMatchObject({ prepared: false, preparedAhead: true, roundTrips: 2 });
  // only its own statement's round trip
  expect(second).toMatchObject({ prepared: true, roundTrips: 1 });
});

it("a borrow that arrives while its prepare-ahead runs waits for that prelude, running no second one (#1519)", async () => {
  let seen = 0;
  fake.answer = (sql) => (sql === "DISCARD ALL" && ++seen === 2 ? undefined : ok());
  const traces = await borrowTraces(async () => {
    const client = child("org-a");
    await client.connect();
    await client.query("select 1");
    await until(() => fake.held.length === 1);
    const next = client.query("select 2");
    // its borrow claimed the backend whose prelude is still in flight
    await until(() => mux.stats().claims === 1);
    expect(mux.stats()).toMatchObject({ preparing: 1, prepared: 0, waiting: 0 });
    expect(fake.queries).not.toContain("select 2");
    fake.held[0]?.reply(ok());
    await next;
  });
  expect(discards()).toBe(2);
  expect(fake.queries.at(-1)).toBe("select 2");
  expect(traces[1]).toMatchObject({ prepared: true, roundTrips: 1 });
});

it.each([
  ["another invocation of the same principal", "service"],
  ["another principal of the org", "account:2"],
])(
  "never hands a backend prepared for one connection's lease to %s: it runs its own prelude (#1519)",
  async (_, principal) => {
    limits.backendsPerLogin = 1;
    const traces = await borrowTraces(async () => {
      const first = leasedChild("org-a", "service");
      await first.client.connect();
      await first.client.query("select 1");
      await settled();
      const other = leasedChild("org-a", principal);
      await other.client.connect();
      await other.client.query("select 2");
    });
    // one backend: prepared ahead for the first connection, then prepared again for the other
    expect(fake.logins.ok).toBe(1);
    expect(discards()).toBe(3);
    expect(fake.queries.slice(-3)).toEqual([
      "DISCARD ALL",
      expect.stringMatching(/set_config\('capybara\.org_id', 'org-a', false\)/),
      "select 2",
    ]);
    expect(traces[1]).toMatchObject({ prepared: false, roundTrips: 2 });
  },
);

it("a lease that ends while its prepare-ahead prelude runs never gets the backend handed out as prepared (#1519)", async () => {
  let seen = 0;
  fake.answer = (sql) => (sql === "DISCARD ALL" && ++seen === 2 ? undefined : ok());
  limits.backendsPerLogin = 1;
  const traces = await borrowTraces(async () => {
    const first = leasedChild("org-a");
    await first.client.connect();
    await first.client.query("select 1");
    await until(() => fake.held.length === 1);
    // its next borrow waits for the prelude in flight; then the invocation ends
    const refused = first.client.query("select 'after the lease'").catch((e: unknown) => e);
    await until(() => mux.stats().claims === 1);
    first.lease.abort();
    await refused;
    fake.held[0]?.reply(ok());
    await settled();
    const next = leasedChild("org-a");
    await next.client.connect();
    await next.client.query("select 2");
  });
  expect(fake.queries).not.toContain("select 'after the lease'");
  // the backend prepared for the ended lease is prepared again for the next connection
  expect(fake.logins.ok).toBe(1);
  expect(discards()).toBe(3);
  expect(fake.queries.at(-1)).toBe("select 2");
  expect(traces.filter((t) => t.prepared)).toEqual([]);
});

it("a borrow waiting for a prepare-ahead whose backend dies logs in a fresh one and runs its own prelude (#1519)", async () => {
  let seen = 0;
  fake.answer = (sql) => (sql === "DISCARD ALL" && ++seen === 2 ? undefined : ok());
  const traces = await borrowTraces(async () => {
    const client = child("org-a");
    await client.connect();
    await client.query("select 1");
    await until(() => fake.held.length === 1);
    const next = client.query("select 2");
    await until(() => mux.stats().claims === 1);
    for (const socket of fake.sockets) socket.destroy();
    await next;
  });
  expect(fake.logins.ok).toBe(2);
  expect(fake.queries.slice(-3)).toEqual([
    "DISCARD ALL",
    expect.stringMatching(/set_config\('capybara\.org_id', 'org-a', false\)/),
    "select 2",
  ]);
  expect(traces[1]).toMatchObject({ prepared: false, logins: 1, roundTrips: 2 });
});

it("a borrow waiting for a prepare-ahead when the pool closes is refused, its statement never sent (#1519)", async () => {
  let seen = 0;
  fake.answer = (sql) => (sql === "DISCARD ALL" && ++seen === 2 ? undefined : ok());
  const client = child("org-a");
  await client.connect();
  await client.query("select 1");
  await until(() => fake.held.length === 1);
  const next = client.query("select 2").catch((e: unknown) => e);
  await until(() => mux.stats().claims === 1);
  await mux.close();
  expect(await next).toBeInstanceOf(Error);
  expect(fake.queries).not.toContain("select 2");
});

it("the connection's claim beats an earlier waiter when its prepare-ahead answers; the waiter is next (#1519)", async () => {
  limits.backendsPerLogin = 1;
  let seen = 0;
  fake.answer = (sql) => (sql === "DISCARD ALL" && ++seen === 2 ? undefined : ok());
  const traces = await borrowTraces(async () => {
    const owner = child("org-a");
    await owner.connect();
    await owner.query("select 1");
    await until(() => fake.held.length === 1);
    const other = child("org-b");
    await other.connect();
    const waiting = other.query("select b");
    await until(() => mux.stats().waiting === 1);
    const next = owner.query("select a2");
    await until(() => mux.stats().claims === 1);
    fake.held[0]?.reply(ok());
    await Promise.all([next, waiting]);
  });
  // the owner's statement ran on the backend prepared for it, then the waiter got its own prelude
  expect(fake.queries.indexOf("select a2")).toBeLessThan(fake.queries.indexOf("select b"));
  expect(preparedOrgs()).toEqual(["org-a", "org-a", "org-b"]);
  expect(traces.find((t) => t.prepared)).toMatchObject({ roundTrips: 1 });
});

it("a connection that closes while its lease lives leaves no mark: the next borrower runs its prelude (#1519)", async () => {
  limits.backendsPerLogin = 1;
  const first = leasedChild("org-a");
  await first.client.connect();
  await first.client.query("select 1");
  await settled();
  expect(mux.stats().prepared).toBe(1);
  await first.client.end();
  await until(() => mux.stats().clients === 0);
  expect(first.lease.signal.aborted).toBe(false);
  expect(mux.stats()).toMatchObject({ prepared: 0, idle: 1 });
  const next = leasedChild("org-a");
  await next.client.connect();
  await next.client.query("select 2");
  expect(fake.logins.ok).toBe(1);
  expect(discards()).toBe(3);
  expect(fake.queries.at(-1)).toBe("select 2");
});

it("counts a borrow refused for a full queue as busy in its trace (#1519)", async () => {
  limits.backendsPerLogin = 1;
  fake.answer = (sql) => (sql === "begin" ? begun() : ok());
  const holder = child("org-a");
  await holder.connect();
  await holder.query("begin");
  const waiting: Promise<unknown>[] = [];
  for (let i = 0; i < 16; i++) {
    const client = child("org-b", "account:1");
    await client.connect();
    waiting.push(client.query("select 1"));
  }
  await until(() => mux.stats().waiting === 16);
  const traces = await borrowTraces(async () => {
    const refused = child("org-b", "account:1");
    await refused.connect();
    await refused.query("select 1").catch(() => undefined);
  });
  expect(traces).toEqual([expect.objectContaining({ outcome: "refused", busy: true, logins: 0 })]);
  await holder.query("commit");
  await Promise.all(waiting);
});

it("hands a released backend to a waiting borrow instead of preparing it ahead (#1519)", async () => {
  limits.backendsPerLogin = 1;
  fake.answer = (sql) => (sql === "begin" ? begun() : ok());
  const traces = await borrowTraces(async () => {
    const holder = child("org-a");
    await holder.connect();
    await holder.query("begin");
    const waiter = child("org-b");
    await waiter.connect();
    const waiting = waiter.query("select 1");
    await until(() => mux.stats().waiting === 1);
    await holder.query("commit");
    await waiting;
    await settled();
  });
  // the waiter's own prelude follows the holder's: none ran ahead for the holder
  expect(preparedOrgs()).toEqual(["org-a", "org-b", "org-b"]);
  const holderTrace = traces.find((t) => t.roundTrips === 3);
  expect(holderTrace).toMatchObject({ preparedAhead: false });
});

it("prepares nothing ahead on a backend released with its cancel in flight (#1519)", async () => {
  fake.answer = (sql) => (sql === "select slow" ? undefined : ok());
  fake.holdCancels = true;
  const traces = await borrowTraces(async () => {
    const a = child("org-a");
    await a.connect();
    const slow = a.query("select slow");
    await until(() => fake.held.length === 1);
    await cancelRequest(a);
    await until(() => fake.cancelled.length === 1);
    fake.held[0]?.reply(ok());
    await slow;
    fake.releaseCancels();
    await settled();
    await a.query("select 2");
  });
  expect(discards()).toBe(2);
  expect(traces[0]).toMatchObject({ preparedAhead: false });
  expect(traces[1]).toMatchObject({ prepared: false, roundTrips: 2 });
});

it("destroys a backend whose prepare-ahead prelude fails; the next borrow gets a fresh one (#1519)", async () => {
  let seen = 0;
  fake.answer = (sql) => (sql === "DISCARD ALL" && ++seen === 2 ? failure() : ok());
  const traces = await borrowTraces(async () => {
    const client = child("org-a");
    await client.connect();
    await client.query("select 1");
    await until(() => mux.stats().backends === 0);
    await client.query("select 2");
  });
  expect(fake.logins.ok).toBe(2);
  expect(discards()).toBe(3);
  expect(fake.queries.at(-1)).toBe("select 2");
  expect(traces[1]).toMatchObject({ prepared: false, roundTrips: 2 });
});

it("traces a connection's handshake from its lease to ReadyForQuery (#1519)", async () => {
  const events: IsolatedPgConnectDiagnostic[] = [];
  const sink = (event: unknown) => events.push(event as IsolatedPgConnectDiagnostic);
  isolationPgConnectDiagnostics.subscribe(sink);
  try {
    const controller = new AbortController();
    leases.push(controller);
    const client = new pg.Client({
      host: childDir,
      port: 5432,
      user: LOGIN,
      database: DB,
      password: async () =>
        lane.lease({
          orgId: "org-a",
          principal: "service",
          signal: controller.signal,
          diagnosticCallId: "call-1",
        }),
    });
    client.on("error", () => {});
    clients.push(client);
    await client.connect();
    await until(() => events.length === 1);
    const [ready] = events as [IsolatedPgConnectDiagnostic];
    expect(ready).toMatchObject({ lane: expect.any(String), callId: "call-1", outcome: "ready" });
    // The driver asks for its password (the lease) only once the multiplexer asks for it.
    const stages = [ready.acceptedAt, ready.startupAt, ready.issuedAt, ready.authAt, ready.readyAt];
    expect(stages.every((at) => typeof at === "number")).toBe(true);
    expect(stages).toEqual([...(stages as number[])].sort((a, b) => a - b));
    // A refused token is traced as refused, with no call and no stage past its startup.
    const refused = new pg.Client({
      host: childDir,
      port: 5432,
      user: LOGIN,
      database: DB,
      password: "not-a-lease-token",
    });
    refused.on("error", () => {});
    clients.push(refused);
    await refused.connect().catch(() => {});
    await until(() => events.length === 2);
    expect(events[1]).toMatchObject({
      callId: null,
      authAt: null,
      readyAt: null,
      outcome: "refused",
    });
  } finally {
    isolationPgConnectDiagnostics.unsubscribe(sink);
  }
});

it("traces nothing for a connection made without a subscriber, nor for a cancel request (#2197 review)", async () => {
  const events: IsolatedPgConnectDiagnostic[] = [];
  const sink = (event: unknown) => events.push(event as IsolatedPgConnectDiagnostic);
  // Made with no subscriber: no trace is created at its accept, so nothing is published later.
  const untraced = child("org-a");
  await untraced.connect();
  isolationPgConnectDiagnostics.subscribe(sink);
  try {
    await untraced.end();
    // A cancel request on the lane socket is not a connection.
    const traced = child("org-a");
    await traced.connect();
    await cancelRequest(traced);
    await traced.end();
    await until(() => events.length >= 1);
    // Only the traced connection's own handshake, ready; neither the untraced one's close nor
    // the cancel request's.
    expect(events.map((event) => event.outcome)).toEqual(["ready"]);
  } finally {
    isolationPgConnectDiagnostics.unsubscribe(sink);
  }
});
