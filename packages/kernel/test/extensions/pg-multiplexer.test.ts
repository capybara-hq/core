import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  TEST_MASTER_KEY,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { pluginSchemaName } from "../../src/ctx/create-ctx.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import {
  databaseOf,
  type ExtensionDbConnection,
  type ExtensionDbIdentity,
  extensionDbIdentity,
  extensionDbLoginReader,
} from "../../src/db/extension-db.js";
import { createDb } from "../../src/db/pool.js";
import { IsolatedDbCredential } from "../../src/extensions/isolated/pg-credential.js";
import {
  type PgLaneSocket,
  type PgLease,
  type PgMultiplexer,
  type PgMultiplexerLimits,
  startPgMultiplexer,
} from "../../src/extensions/isolated/pg-multiplexer.js";
import { runConfig } from "../helpers/runs.js";

// The isolated tier's PostgreSQL multiplexer (plan task 3.1a) against a real PostgreSQL 17, with a
// login provisioned as a sealed `extension_db_logins` row and `db.rls: enforce`. The children
// here are plain `pg` clients on a lane socket, as the sandboxed child is; the sandbox itself
// needs the Linux isolation host (isolation-load).
const NAME = "pg-multiplexer";
const keyring = createKeyring(Buffer.from(TEST_MASTER_KEY, "base64"), []);
const ORG_A = randomUUID();
const ORG_B = randomUUID();

let postgres: TestContainer;
let admin: ReturnType<typeof createDb>;
let identity: ExtensionDbIdentity;
let database: string;
let login: string;
let connection: ExtensionDbConnection;
let upstreamSocket: string;
let root: string;
let relay: Server;
const relayed = new Set<Socket>();
let mux: PgMultiplexer;
let lane: PgLaneSocket;
let otherLane: PgLaneSocket;
let childDir: string;
const limits: PgMultiplexerLimits = {
  backendsPerLogin: 1,
  backendIdleMs: 60_000,
  statementTimeoutMs: 60_000,
  idleInTransactionMs: 60_000,
};
const leases: AbortController[] = [];
const clients: pg.Client[] = [];

async function startRelay(upstreamSocket: string, url: string): Promise<Server> {
  const { hostname, port } = new URL(url);
  const server = createServer((socket) => {
    const tcp = createConnection({ host: hostname, port: Number(port) });
    for (const end of [socket, tcp]) {
      relayed.add(end);
      end.once("close", () => relayed.delete(end));
      end.on("error", () => {
        socket.destroy();
        tcp.destroy();
      });
    }
    socket.pipe(tcp).pipe(socket);
  });
  server.listen(upstreamSocket);
  await once(server, "listening");
  return server;
}

/** The login's live sessions on the server (the multiplexers' backends). */
async function sessions(): Promise<number> {
  const { rows } = await sql<{ n: string }>`select count(*)::text as n from pg_stat_activity
    where usename = ${login} and backend_type = 'client backend'`.execute(admin);
  return Number(rows[0]?.n ?? 0);
}

/** A live lease for `orgId`; ended with its controller. */
function lease(orgId: string): PgLease & { end: () => void } {
  const controller = new AbortController();
  leases.push(controller);
  return { orgId, signal: controller.signal, end: () => controller.abort() };
}

/** A child connection on `dir` (a lane's socket as the sandbox sees it), its password a lease token. */
async function child(
  forLease: PgLease,
  on: PgLaneSocket = lane,
  dir = childDir,
  token?: string,
): Promise<pg.Client> {
  const client = new pg.Client({
    host: dir,
    port: 5432,
    user: login,
    database,
    password: async () => token ?? on.lease(forLease),
  });
  client.on("error", () => {});
  clients.push(client);
  await client.connect();
  return client;
}

/** Resolves when the client's connection ended (its error events are expected and ignored). */
function ends(client: pg.Client): Promise<void> {
  return new Promise((resolve) => client.once("end", () => resolve()));
}

/** The SQLSTATE and message a query is refused with. */
async function refusal(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    return { ...(code !== undefined && { code }), message };
  }
  throw new Error("expected a refusal");
}

beforeAll(async () => {
  postgres = await startTestPostgres();
  await registerTestExtensionNames([NAME]);
  const db = await prepareRlsTestDb({
    ...runConfig({ pg: postgres.url, redis: "redis://127.0.0.1:1" }).db,
    rls: "enforce",
  });
  database = databaseOf(db.url);
  admin = createDb(postgres.url, 2);
  identity = extensionDbIdentity(
    { url: db.url, mode: "split" },
    { rows: extensionDbLoginReader(admin), keyring },
  );
  connection = await identity.resolve(NAME);
  login = connection.login;
  // the plugin's own table, with an org policy its owner is subject to
  const { hostname, port } = new URL(postgres.url);
  const owner = new pg.Client({
    host: hostname,
    port: Number(port),
    user: login,
    password: decodeURIComponent(new URL(connection.url).password),
    database,
  });
  await owner.connect();
  const schema = pluginSchemaName(NAME);
  await owner.query(`set search_path = "${schema}"`);
  await owner.query(`create table notes (
      org_id text not null default pg_catalog.current_setting('capybara.org_id', true),
      body text not null)`);
  await owner.query("alter table notes enable row level security");
  await owner.query("alter table notes force row level security");
  await owner.query(`create policy org on notes
      using (org_id = pg_catalog.current_setting('capybara.org_id', true))
      with check (org_id = pg_catalog.current_setting('capybara.org_id', true))`);
  await owner.end();

  root = await mkdtemp("/tmp/cap-pg-mux-");
  upstreamSocket = join(root, ".s.PGSQL.5432");
  relay = await startRelay(upstreamSocket, postgres.url);
  mux = await startPgMultiplexer({
    directory: root,
    upstreamSocket,
    login,
    database,
    schema,
    credential: new IsolatedDbCredential(login, connection, {
      candidates: () => identity.candidates(NAME),
    }),
    rls: "enforce",
    limits: () => limits,
  });
  lane = await mux.openLane(randomUUID());
  otherLane = await mux.openLane(randomUUID());
  childDir = join(root, "child");
  await mkdir(childDir);
  await symlink(lane.socket, join(childDir, ".s.PGSQL.5432"));
});

afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.end()));
  for (const controller of leases.splice(0)) controller.abort();
  limits.backendsPerLogin = 1;
  limits.statementTimeoutMs = 60_000;
  limits.idleInTransactionMs = 60_000;
  await expect.poll(() => mux.stats().clients).toBe(0);
});

afterAll(async () => {
  await mux?.close();
  for (const socket of relayed) socket.destroy();
  await new Promise<void>((resolve) => (relay ? relay.close(() => resolve()) : resolve()));
  await admin?.destroy();
  await postgres?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

it("scopes every transaction to its lease's org, on one shared backend", async () => {
  const a = await child(lease(ORG_A));
  await a.query("insert into notes (body) values ('from a')");
  expect(
    (await a.query("select pg_catalog.current_setting('capybara.org_id') as org")).rows,
  ).toEqual([{ org: ORG_A }]);
  const b = await child(lease(ORG_B));
  expect((await b.query("select body from notes")).rows).toEqual([]);
  await b.query("insert into notes (body) values ('from b')");
  expect(
    (await b.query("select pg_catalog.current_setting('capybara.org_id') as org")).rows,
  ).toEqual([{ org: ORG_B }]);
  // back to a on the same backend: its scope again, never b's
  expect((await a.query("select body from notes")).rows).toEqual([{ body: "from a" }]);
  expect(mux.stats().backends).toBe(1);
  // the kernel's settings and the plugin's search path come with every borrow
  const settings = await b.query(
    "select pg_catalog.current_setting('capybara.rls') as rls, pg_catalog.current_setting('search_path') as path",
  );
  expect(settings.rows[0]).toMatchObject({ rls: "enforce" });
  expect(settings.rows[0]?.path).toContain(pluginSchemaName(NAME));
});

it("runs DISCARD ALL before each borrow: nothing a previous borrower left survives", async () => {
  const a = await child(lease(ORG_A));
  // dynamic SQL the lexical guard cannot see: session state, and even the kernel's own setting
  await a.query(
    `do $$ begin perform pg_catalog.set_config('app.marker', 'left behind', false);
      perform pg_catalog.set_config('capybara.org_id', '${ORG_B}', false); end $$`,
  );
  const b = await child(lease(ORG_A));
  const { rows } = await b.query(
    "select pg_catalog.current_setting('app.marker', true) as marker, pg_catalog.current_setting('capybara.org_id') as org",
  );
  expect(rows[0]?.marker ?? "").toBe("");
  expect(rows[0]?.org).toBe(ORG_A);
});

it("refuses session state with an SQLSTATE and an actionable message, the connection kept", async () => {
  const a = await child(lease(ORG_A));
  expect(await refusal(a.query("listen events"))).toEqual({
    code: "0A000",
    message: "LISTEN and UNLISTEN are not supported on the isolated tier",
  });
  expect(await refusal(a.query({ name: "named", text: "select 1" }))).toEqual({
    code: "0A000",
    message: "Named prepared statements are not supported on the isolated tier",
  });
  expect(await refusal(a.query("select pg_advisory_lock(1)"))).toMatchObject({ code: "0A000" });
  expect(await refusal(a.query("set search_path = public"))).toMatchObject({ code: "0A000" });
  expect(
    await refusal(a.query("select pg_catalog.set_config('capybara.org_id', $1, true)", [ORG_B])),
  ).toMatchObject({ code: "42501" });
  // still usable, still a's scope
  expect((await a.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
  expect(
    (await a.query("select pg_catalog.current_setting('capybara.org_id') as org")).rows,
  ).toEqual([{ org: ORG_A }]);
});

it("closes a connection refused inside a transaction and returns its backend rolled back", async () => {
  const a = await child(lease(ORG_A));
  await a.query("begin");
  await a.query("insert into notes (body) values ('never committed')");
  const ended = ends(a);
  expect(await refusal(a.query("listen events"))).toMatchObject({ code: "0A000" });
  await ended;
  const again = await child(lease(ORG_A));
  expect((await again.query("select body from notes where body = 'never committed'")).rows).toEqual(
    [],
  );
  expect(mux.stats().backends).toBe(1);
});

it("ends a lease's connections when its invocation ends, rolling back a held transaction", async () => {
  const held = lease(ORG_A);
  const a = await child(held);
  await a.query("begin");
  await a.query("insert into notes (body) values ('abandoned')");
  const ended = ends(a);
  held.end();
  await ended;
  await expect.poll(() => mux.stats().borrowed).toBe(0);
  const again = await child(lease(ORG_A));
  expect((await again.query("select body from notes where body = 'abandoned'")).rows).toEqual([]);
  // the backend came back clean, not destroyed
  expect(mux.stats().backends).toBe(1);
});

it("accepts a lease token once, on its own lane, while its invocation lives", async () => {
  const live = lease(ORG_A);
  const token = lane.lease(live);
  await child(live, lane, childDir, token);
  // spent
  expect(await refusal(child(live, lane, childDir, token))).toMatchObject({ code: "28000" });
  // another lane's token
  const otherDir = join(root, `other-${randomUUID()}`);
  await mkdir(otherDir);
  await symlink(otherLane.socket, join(otherDir, ".s.PGSQL.5432"));
  expect(await refusal(child(live, lane, childDir, otherLane.lease(live)))).toMatchObject({
    code: "28000",
  });
  // its invocation ended before the token was used
  const ended = lease(ORG_A);
  const unused = lane.lease(ended);
  ended.end();
  expect(await refusal(child(ended, lane, childDir, unused))).toMatchObject({ code: "28000" });
  // no token for an invocation that already ended
  expect(() => lane.lease(ended)).toThrow();
});

it("cancels a transaction held past the statement timeout, from the kernel", async () => {
  limits.statementTimeoutMs = 300;
  const a = await child(lease(ORG_A));
  const ended = ends(a);
  expect(await refusal(a.query("select pg_sleep(30)"))).toMatchObject({ code: "57014" });
  await ended;
  await expect.poll(() => mux.stats().borrowed).toBe(0);
  const again = await child(lease(ORG_A));
  expect((await again.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
});

it("cancels a transaction left idle past the idle-in-transaction timeout", async () => {
  limits.idleInTransactionMs = 300;
  const a = await child(lease(ORG_A));
  const ended = ends(a);
  await a.query("begin");
  await a.query("select 1");
  await ended;
  await expect.poll(() => mux.stats().borrowed).toBe(0);
});

it("routes a child's cancel request to the backend its connection holds, and nothing else", async () => {
  const a = await child(lease(ORG_A));
  const { processID, secretKey } = a as unknown as { processID: number; secretKey: number };
  const sleeping = refusal(a.query("select pg_sleep(30)"));
  await expect.poll(() => mux.stats().borrowed).toBe(1);
  const request = Buffer.alloc(16);
  request.writeUInt32BE(16);
  request.writeUInt32BE(80877102, 4);
  request.writeInt32BE(processID, 8);
  request.writeInt32BE(secretKey, 12);
  const cancel = createConnection(join(childDir, ".s.PGSQL.5432"));
  cancel.on("error", () => {});
  await once(cancel, "connect");
  cancel.end(request);
  expect(await sleeping).toMatchObject({ code: "57014" });
  // the connection stays usable
  expect((await a.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
});

it("queues a borrower at the pool's cap until a backend comes back", async () => {
  const a = await child(lease(ORG_A));
  await a.query("begin");
  const b = await child(lease(ORG_B));
  const waiting = b.query("select pg_catalog.current_setting('capybara.org_id') as org");
  await expect.poll(() => mux.stats().waiting).toBe(1);
  await a.query("commit");
  expect((await waiting).rows).toEqual([{ org: ORG_B }]);
  expect(mux.stats().backends).toBe(1);
});

it("keeps a draining revision and its successor within one backendsPerLogin, the successor first", async () => {
  limits.backendsPerLogin = 2;
  // the old revision holds both slots: one transaction still running, one backend idle
  const warm = [await child(lease(ORG_A)), await child(lease(ORG_B))];
  await Promise.all(warm.map((client) => client.query("begin")));
  await Promise.all(warm.map((client) => client.query("commit")));
  const draining = await child(lease(ORG_A));
  await draining.query("begin");
  expect(mux.stats()).toMatchObject({ backends: 2, borrowed: 1 });
  let peak = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      peak = Math.max(peak, await sessions());
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
  // the new revision's multiplexer of the same login starts while the old one drains
  const successor = await startPgMultiplexer({
    directory: root,
    upstreamSocket,
    login,
    database,
    schema: pluginSchemaName(NAME),
    credential: new IsolatedDbCredential(login, connection, {
      candidates: () => identity.candidates(NAME),
    }),
    rls: "enforce",
    limits: () => limits,
  });
  try {
    const newLane = await successor.openLane(randomUUID());
    const newDir = join(root, `successor-${randomUUID()}`);
    await mkdir(newDir);
    await symlink(newLane.socket, join(newDir, ".s.PGSQL.5432"));
    // served while the old transaction is still open: the old idle backend made room
    const first = await child(lease(ORG_B), newLane, newDir);
    expect(
      (await first.query("select pg_catalog.current_setting('capybara.org_id') as org")).rows,
    ).toEqual([{ org: ORG_B }]);
    expect(mux.stats().backends).toBe(1);
    const work = [ORG_A, ORG_B, ORG_A, ORG_B].map(async (orgId) => {
      const client = await child(lease(orgId), newLane, newDir);
      await client.query("begin");
      await client.query("select pg_sleep(0.02)");
      await client.query("commit");
    });
    // the old transaction ends: its backend goes to the waiting successor, not back to idle
    await draining.query("commit");
    await Promise.all(work);
    await expect.poll(() => mux.stats().backends).toBe(0);
    expect(successor.stats().backends).toBe(2);
  } finally {
    sampling = false;
    await sampler;
    await successor.close();
  }
  expect(peak).toBeGreaterThan(0);
  expect(peak).toBeLessThanOrEqual(2);
});
