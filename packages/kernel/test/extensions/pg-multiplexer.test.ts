import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
import {
  type IsolatedPgBorrowDiagnostic,
  isolationPgBorrowDiagnostics,
} from "../../src/extensions/isolated/diagnostics.js";
import { IsolatedDbCredential } from "../../src/extensions/isolated/pg-credential.js";
import {
  type PgLaneSocket,
  type PgLease,
  PgLeaseLimitError,
  type PgMultiplexer,
  type PgMultiplexerLimits,
  startPgMultiplexer,
} from "../../src/extensions/isolated/pg-multiplexer.js";
import {
  cancelBackend,
  loginUpstream,
  message,
  type UpstreamTarget,
  upstreamStream,
} from "../../src/extensions/isolated/pg-upstream.js";
import { resolveUpstreamTarget } from "../../src/extensions/isolated/pg-upstream-target.js";
import { runConfig } from "../helpers/runs.js";
import { selfSigned } from "../net/self-signed.js";

// The isolated tier's PostgreSQL multiplexer (plan task 3.1a) against a real PostgreSQL 17, with a
// login provisioned as a sealed `extension_db_logins` row and `db.rls: enforce`. The children
// here are plain `pg` clients on a lane socket, as the sandboxed child is; the sandbox itself
// needs the Linux isolation host (isolation-load). Every case runs over both upstreams: a Unix
// socket, and TCP with TLS verified against the server's test CA (plan task 3.1d), resolved from
// the dedicated login's URL with sslmode=verify-full and sslrootcert.
const NAME = "pg-multiplexer";
const keyring = createKeyring(Buffer.from(TEST_MASTER_KEY, "base64"), []);
// the server's certificate, its own CA (self-signed), for the host the test reaches it on
const SERVER_TLS = selfSigned(["localhost"], ["127.0.0.1"]);

let postgres: TestContainer;
let admin: ReturnType<typeof createDb>;
let identity: ExtensionDbIdentity;
let database: string;
let login: string;
let connection: ExtensionDbConnection;
let upstreamSocket: string;
let caFile: string;
let root: string;
let relay: Server;
const relayed = new Set<Socket>();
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

/** Whether a session of the login runs `query` now. */
async function sessionsRunning(query: string): Promise<boolean> {
  const { rows } = await sql<{ n: string }>`select count(*)::text as n from pg_stat_activity
    where usename = ${login} and state = 'active' and query = ${query}`.execute(admin);
  return Number(rows[0]?.n ?? 0) > 0;
}

/** A live lease for `orgId`; ended with its controller. */
function lease(orgId: string): PgLease & { end: () => void } {
  const controller = new AbortController();
  leases.push(controller);
  return { orgId, principal: "service", signal: controller.signal, end: () => controller.abort() };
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
  postgres = await startTestPostgres({ tls: SERVER_TLS });
  await registerTestExtensionNames([NAME]);
  const db = await prepareRlsTestDb({
    ...runConfig({ pg: postgres.url, redis: "redis://127.0.0.1:1" }).db,
    rls: "enforce",
  });
  database = databaseOf(db.url);
  admin = createDb(postgres.url, 2);
  identity = extensionDbIdentity({ url: db.url }, { rows: extensionDbLoginReader(admin), keyring });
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
  caFile = join(root, "server-ca.pem");
  await writeFile(caFile, SERVER_TLS.cert);
});

afterAll(async () => {
  for (const socket of relayed) socket.destroy();
  await new Promise<void>((resolve) => (relay ? relay.close(() => resolve()) : resolve()));
  await admin?.destroy();
  await postgres?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

/** The dedicated login's URL with full TLS verification against the test server's CA. */
function verifyFullUrl(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set("sslmode", "verify-full");
  parsed.searchParams.set("sslrootcert", caFile);
  return parsed.href;
}

describe.each(["socket", "tcp+tls"] as const)("over a %s upstream", (transport) => {
  const ORG_A = randomUUID();
  const ORG_B = randomUUID();
  let upstream: UpstreamTarget;
  let mux: PgMultiplexer;
  let lane: PgLaneSocket;
  let otherLane: PgLaneSocket;
  let childDir: string;

  /** A child connection on `dir` (a lane's socket as the sandbox sees it), its password a lease token. */
  async function child(
    forLease: PgLease,
    on: PgLaneSocket = lane,
    dir = childDir,
    token?: string,
  ): Promise<pg.Client> {
    const client = new pg.Client({
      host: dir,
      port: upstream.port,
      user: login,
      database,
      password: async () => token ?? on.lease(forLease),
    });
    client.on("error", () => {});
    clients.push(client);
    await client.connect();
    return client;
  }

  /** A multiplexer of the login on this upstream. */
  function multiplexer(): Promise<PgMultiplexer> {
    return startPgMultiplexer({
      directory: root,
      upstream,
      login,
      database,
      schema: pluginSchemaName(NAME),
      credential: new IsolatedDbCredential(login, connection, {
        candidates: () => identity.candidates(NAME),
      }),
      rls: "enforce",
      limits: () => limits,
    });
  }

  /** A lane's socket in a directory of its own, named as the child sees it. */
  async function laneDir(on: PgLaneSocket, name: string): Promise<string> {
    const dir = join(root, `${transport === "socket" ? "s" : "t"}-${name}`);
    await mkdir(dir);
    await symlink(on.socket, join(dir, `.s.PGSQL.${upstream.port}`));
    return dir;
  }

  beforeAll(async () => {
    upstream =
      transport === "socket"
        ? { kind: "socket", path: upstreamSocket, port: 5432 }
        : await resolveUpstreamTarget({
            url: verifyFullUrl(connection.url),
            allowInsecureLoopback: false,
          });
    if (transport !== "socket")
      expect(upstream).toMatchObject({ kind: "tcp", tls: { ca: SERVER_TLS.cert } });
    mux = await multiplexer();
    lane = await mux.openLane(randomUUID());
    otherLane = await mux.openLane(randomUUID());
    childDir = await laneDir(lane, "child");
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
    // the next transport starts with no session of the login left on the server
    while ((await sessions()) > 0) await new Promise((resolve) => setImmediate(resolve));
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

  it("runs DISCARD ALL before a connection's next transaction too, on a backend prepared ahead (#1519)", async () => {
    const a = await child(lease(ORG_A));
    await a.query(
      `do $$ begin perform pg_catalog.set_config('app.marker', 'left behind', false);
        perform pg_catalog.set_config('capybara.org_id', '${ORG_B}', false); end $$`,
    );
    // the same connection's next transaction, on the backend prepared ahead for it
    await expect.poll(() => mux.stats().prepared).toBe(1);
    const traces: IsolatedPgBorrowDiagnostic[] = [];
    const sink = (event: unknown) => traces.push(event as IsolatedPgBorrowDiagnostic);
    isolationPgBorrowDiagnostics.subscribe(sink);
    let rows: { marker?: string; org?: string }[];
    try {
      ({ rows } = await a.query(
        "select pg_catalog.current_setting('app.marker', true) as marker, pg_catalog.current_setting('capybara.org_id') as org",
      ));
      await expect.poll(() => traces.length).toBe(1);
    } finally {
      isolationPgBorrowDiagnostics.unsubscribe(sink);
    }
    expect(traces[0]).toMatchObject({ prepared: true, roundTrips: 1 });
    expect(rows[0]?.marker ?? "").toBe("");
    expect(rows[0]?.org).toBe(ORG_A);
    expect(mux.stats().backends).toBe(1);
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
    expect(
      (await again.query("select body from notes where body = 'never committed'")).rows,
    ).toEqual([]);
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
    await laneDir(otherLane, `other-${randomUUID()}`);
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

  it("holds a token pre-issued with a request to the same rules as one asked for (#1519)", async () => {
    const live = lease(ORG_A);
    const token = lane.preissue(live);
    if (token === undefined) throw new Error("Expected a pre-issued token");
    const connected = await child(live, lane, childDir, token);
    expect(
      (await connected.query("select pg_catalog.current_setting('capybara.org_id') as org")).rows,
    ).toEqual([{ org: ORG_A }]);
    // spent: single use
    expect(await refusal(child(live, lane, childDir, token))).toMatchObject({ code: "28000" });
    // another lane's pre-issued token
    expect(await refusal(child(live, lane, childDir, otherLane.preissue(live)))).toMatchObject({
      code: "28000",
    });
    // its invocation ended (or was aborted, or its grant revoked) before the child used it
    const ended = lease(ORG_A);
    const unused = lane.preissue(ended);
    ended.end();
    expect(await refusal(child(ended, lane, childDir, unused))).toMatchObject({ code: "28000" });
    // none for an invocation that already ended
    expect(lane.preissue(ended)).toBeUndefined();
    // a connection made with it is bound to its invocation: closed when it ends
    const held = lease(ORG_A);
    const bound = await child(held, lane, childDir, lane.preissue(held));
    const closed = ends(bound);
    held.end();
    await closed;
  });

  it("caps pre-issued tokens apart: asked tokens keep all 32 slots beside 16 pre-issued", async () => {
    const busy = await mux.openLane(randomUUID());
    try {
      const calls = Array.from({ length: 16 }, () => lease(ORG_A));
      expect(calls.map((call) => busy.preissue(call)).every((token) => token !== undefined)).toBe(
        true,
      );
      // past the pre-issue cap: none pre-issued
      expect(busy.preissue(lease(ORG_A))).toBeUndefined();
      // the children's requests still get all 32 of theirs, then are refused at their own cap
      const asking = lease(ORG_A);
      for (let i = 0; i < 32; i++) expect(busy.lease(asking)).toEqual(expect.any(String));
      expect(() => busy.lease(asking)).toThrow(PgLeaseLimitError);
      // which does not take from the pre-issue cap either: unused tokens die with their calls
      for (const call of calls) call.end();
      expect(busy.preissue(lease(ORG_A))).toEqual(expect.any(String));
    } finally {
      await busy.close();
    }
  });

  it("expires unused tokens after 10 s, freeing a long call's pre-issued headroom (#1519)", async () => {
    // The TTL is the only release for tokens pre-issued to calls that stay live: skew the clock.
    const realNow = performance.now.bind(performance);
    let skew = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + skew);
    const busy = await mux.openLane(randomUUID());
    try {
      const busyDir = await laneDir(busy, `ttl-${randomUUID()}`);
      const calls = Array.from({ length: 16 }, () => lease(ORG_A));
      const tokens = calls.map((call) => busy.preissue(call));
      expect(tokens.every((token) => token !== undefined)).toBe(true);
      const next = lease(ORG_A);
      expect(busy.preissue(next)).toBeUndefined();
      // just inside the TTL: still held
      skew = 9_900;
      expect(busy.preissue(next)).toBeUndefined();
      // past it: every unused token is gone, though its call still lives
      skew = 10_100;
      expect(calls.every((call) => !call.signal.aborted)).toBe(true);
      expect(busy.preissue(next)).toEqual(expect.any(String));
      const [first] = calls;
      if (!first) throw new Error("Expected a call");
      expect(await refusal(child(first, busy, busyDir, tokens[0]))).toMatchObject({
        code: "28000",
      });
    } finally {
      clock.mockRestore();
      await busy.close();
    }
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
    const cancel = createConnection(join(childDir, `.s.PGSQL.${upstream.port}`));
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
    // their prepare-ahead preludes done: both backends idle
    await expect.poll(() => mux.stats().borrowed).toBe(0);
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
    const successor = await multiplexer();
    try {
      const newLane = await successor.openLane(randomUUID());
      const newDir = await laneDir(newLane, `successor-${randomUUID()}`);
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

  it.runIf(transport === "tcp+tls")(
    "holds every backend, cancel and the start's verification over verified TLS",
    async () => {
      const a = await child(lease(ORG_A));
      await a.query("select 1");
      // the multiplexer's backends are TLS sessions on the server
      const { rows } = await sql<{ ssl: boolean }>`select s.ssl from pg_stat_ssl s
        join pg_stat_activity a using (pid)
        where a.usename = ${login} and a.backend_type = 'client backend'`.execute(admin);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.ssl)).toBe(true);
      // the revision start's database check connects through the same transport
      const url = new URL(connection.url);
      const verify = new pg.Client({
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database,
        stream: () => upstreamStream(upstream),
        ssl: false,
        connectionTimeoutMillis: 5_000,
      });
      await verify.connect();
      try {
        const own = await verify.query<{ ssl: boolean }>(
          "select ssl from pg_catalog.pg_stat_ssl where pid = pg_catalog.pg_backend_pid()",
        );
        expect(own.rows).toEqual([{ ssl: true }]);
      } finally {
        await verify.end();
      }
      // a cancel over TLS reaches the backend and PostgreSQL confirms it by closing the connection
      const session = await loginUpstream(
        upstream,
        login,
        database,
        { revision: connection.revision, password: decodeURIComponent(url.password) },
        new AbortController().signal,
      );
      if (session.kind !== "ready" || !session.backendKey) throw new Error("login expected");
      const received: Buffer[] = [];
      session.socket.on("data", (bytes: Buffer) => received.push(bytes));
      session.socket.resume();
      session.socket.write(message("Q", Buffer.from("select pg_sleep(30)\0")));
      while (!(await sessionsRunning("select pg_sleep(30)"))) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(await cancelBackend(upstream, session.backendKey)).toBe(true);
      while (!Buffer.concat(received).includes("57014")) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      session.socket.destroy();
    },
  );
});
