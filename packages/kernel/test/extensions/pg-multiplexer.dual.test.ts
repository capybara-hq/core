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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pluginSchemaName } from "../../src/ctx/create-ctx.js";
import {
  createKeyring,
  generateExtensionDbPassword,
  sealExtensionDbPassword,
} from "../../src/ctx/secrets.js";
import {
  databaseOf,
  type ExtensionDbIdentity,
  extensionDbIdentity,
  extensionDbLoginReader,
} from "../../src/db/extension-db.js";
import { createDb } from "../../src/db/pool.js";
import { IsolatedDbCredential } from "../../src/extensions/isolated/pg-credential.js";
import {
  type PgLaneSocket,
  PgLoginBudgets,
  type PgMultiplexer,
  startPgMultiplexer,
} from "../../src/extensions/isolated/pg-multiplexer.js";
import type { UpstreamTarget } from "../../src/extensions/isolated/pg-upstream.js";
import { resolveUpstreamTarget } from "../../src/extensions/isolated/pg-upstream-target.js";
import { runConfig } from "../helpers/runs.js";
import { selfSigned } from "../net/self-signed.js";

// Two replicas' PostgreSQL multiplexers for one isolated extension login (plan task 3.1a), on one
// real PostgreSQL 17 under rls enforce: each replica keeps its own pool, so the login's sessions
// stay within replicas × backendsPerLogin however many lanes and invocations run; every
// concurrent transaction sees only its own org's rows; one replica's credential rotation and its
// shutdown leave the other replica serving. Both over a Unix socket and over TCP with TLS verified
// against the server's test CA (plan task 3.1d), each with its own extension login.
const NAMES = { socket: "pg-multiplexer-dual", "tcp+tls": "pg-multiplexer-dual-tls" } as const;
const SERVER_TLS = selfSigned(["localhost"], ["127.0.0.1"]);
const keyring = createKeyring(Buffer.from(TEST_MASTER_KEY, "base64"), []);
const BACKENDS = 2;
const REPLICAS = 2;
const LANES = 3;
const ORGS = Array.from({ length: 6 }, () => randomUUID());

let postgres: TestContainer;
let admin: ReturnType<typeof createDb>;
let identity: ExtensionDbIdentity;
let database: string;
let root: string;
let upstreamSocket: string;
let caFile: string;
let relay: Server;
const relayed = new Set<Socket>();
const lanesOf = new Map<string, { lane: PgLaneSocket; port: number; login: string }>();

async function startRelay(socketPath: string, url: string): Promise<Server> {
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
  server.listen(socketPath);
  await once(server, "listening");
  return server;
}

/** The login's live sessions on the server (the multiplexers' backends). */
async function sessionsOf(login: string): Promise<number> {
  const { rows } = await sql<{ n: string }>`select count(*)::text as n from pg_stat_activity
    where usename = ${login} and backend_type = 'client backend'`.execute(admin);
  return Number(rows[0]?.n ?? 0);
}

/** A child connection on a lane directory, leased for one invocation of `orgId`. */
async function child(dir: string, orgId: string): Promise<{ client: pg.Client; end: () => void }> {
  const controller = new AbortController();
  const known = lanesOf.get(dir);
  if (!known) throw new Error("unknown lane");
  const { lane, port, login } = known;
  const client = new pg.Client({
    host: dir,
    port,
    user: login,
    database,
    password: async () => lane.lease({ orgId, principal: "service", signal: controller.signal }),
  });
  client.on("error", () => {});
  await client.connect();
  return {
    client,
    end: () => {
      void client.end().catch(() => {});
      controller.abort();
    },
  };
}

beforeAll(async () => {
  postgres = await startTestPostgres({ tls: SERVER_TLS });
  await registerTestExtensionNames(Object.values(NAMES));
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
  root = await mkdtemp("/tmp/cap-pg-mux-dual-");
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

describe.each(["socket", "tcp+tls"] as const)("over a %s upstream", (transport) => {
  const NAME = NAMES[transport];
  let login: string;
  const replicas: { mux: PgMultiplexer; credential: IsolatedDbCredential; lanes: string[] }[] = [];
  const sessions = () => sessionsOf(login);

  beforeAll(async () => {
    const connection = await identity.resolve(NAME);
    login = connection.login;
    const { hostname, port } = new URL(postgres.url);
    const owner = new pg.Client({
      host: hostname,
      port: Number(port),
      user: login,
      password: decodeURIComponent(new URL(connection.url).password),
      database,
    });
    await owner.connect();
    await owner.query(`set search_path = "${pluginSchemaName(NAME)}"`);
    await owner.query(`create table notes (
        org_id text not null default pg_catalog.current_setting('capybara.org_id', true),
        body text not null)`);
    await owner.query("alter table notes enable row level security");
    await owner.query("alter table notes force row level security");
    await owner.query(`create policy org on notes
        using (org_id = pg_catalog.current_setting('capybara.org_id', true))
        with check (org_id = pg_catalog.current_setting('capybara.org_id', true))`);
    await owner.end();
    let upstream: UpstreamTarget;
    if (transport === "socket") {
      upstream = { kind: "socket", path: upstreamSocket, port: 5432 };
    } else {
      // the dedicated login's URL with full TLS verification, as db.url would carry it
      const url = new URL(connection.url);
      url.searchParams.set("sslmode", "verify-full");
      url.searchParams.set("sslrootcert", caFile);
      upstream = await resolveUpstreamTarget({ url: url.href, allowInsecureLoopback: false });
      expect(upstream).toMatchObject({ kind: "tcp", tls: { ca: SERVER_TLS.cert } });
    }
    for (let r = 0; r < REPLICAS; r++) {
      // each replica holds its own credential of the revision, as each host does
      const credential = new IsolatedDbCredential(login, connection, {
        candidates: () => identity.candidates(NAME),
      });
      const mux = await startPgMultiplexer({
        directory: root,
        upstream,
        login,
        database,
        schema: pluginSchemaName(NAME),
        credential,
        rls: "enforce",
        // each replica's process has its own login budgets
        budgets: new PgLoginBudgets(),
        limits: () => ({
          backendsPerLogin: BACKENDS,
          backendIdleMs: 60_000,
          statementTimeoutMs: 60_000,
          idleInTransactionMs: 60_000,
        }),
      });
      const lanes: string[] = [];
      for (let l = 0; l < LANES; l++) {
        const lane = await mux.openLane(randomUUID());
        const dir = join(root, `${transport === "socket" ? "s" : "t"}-replica-${r}-lane-${l}`);
        await mkdir(dir);
        await symlink(lane.socket, join(dir, `.s.PGSQL.${upstream.port}`));
        lanesOf.set(dir, { lane, port: upstream.port, login });
        lanes.push(dir);
      }
      replicas.push({ mux, credential, lanes });
    }
  });

  afterAll(async () => {
    await Promise.all(replicas.map(({ mux }) => mux.close()));
  });

  it("keeps concurrent transactions in their orgs within replicas × backendsPerLogin sessions", async () => {
    let peak = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        peak = Math.max(peak, await sessions());
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const work = replicas.flatMap(({ lanes }, r) =>
      lanes.flatMap((dir, l) =>
        ORGS.slice(0, 2).map(async (_, k) => {
          const orgId = ORGS[(r * LANES + l + k) % ORGS.length] as string;
          const { client, end } = await child(dir, orgId);
          try {
            await client.query("begin");
            await client.query("insert into notes (body) values ($1)", [orgId]);
            await client.query("select pg_sleep(0.02)");
            const { rows } = await client.query<{ body: string }>(
              "select distinct body from notes",
            );
            await client.query("commit");
            return rows.every((row) => row.body === orgId);
          } finally {
            end();
          }
        }),
      ),
    );
    const results = await Promise.all(work);
    sampling = false;
    await sampler;
    expect(results).toHaveLength(REPLICAS * LANES * 2);
    expect(results.every(Boolean)).toBe(true);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(REPLICAS * BACKENDS);
    for (const { mux } of replicas) expect(mux.stats().backends).toBeLessThanOrEqual(BACKENDS);
  });

  it("keeps the other replica serving through one replica's rotation and shutdown", async () => {
    const [first, second] = replicas;
    if (!first || !second) throw new Error("two replicas expected");
    // the other replica holds an open backend through the rotation
    const open = await child(second.lanes[0] as string, ORGS[0] as string);
    await open.client.query("begin");
    // rotate: the role's password and the promoted revision; only the first replica is told
    const password = generateExtensionDbPassword();
    await sql`alter role ${sql.id(login)} password ${sql.lit(password)}`.execute(admin);
    const { sealed, masterKeyId } = sealExtensionDbPassword(
      keyring,
      { database, name: NAME, revision: 2 },
      password,
    );
    await sql`update capybara.extension_db_logins set password_revision = 2,
        password_master_key_id = ${masterKeyId}, password_sealed = ${sealed},
        pending_revision = null, pending_master_key_id = null, pending_password_sealed = null
      where name = ${NAME}`.execute(admin);
    await first.credential.refresh(2);
    // the first replica's new backends use it; its old ones were idle and keep serving too
    const viaFirst = await child(first.lanes[1] as string, ORGS[1] as string);
    expect((await viaFirst.client.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
    viaFirst.end();
    // the second replica's open transaction is untouched
    expect((await open.client.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
    await open.client.query("commit");
    open.end();
    // the first replica stops: its lanes and backends go, the second keeps serving
    await first.mux.close();
    await expect.poll(() => first.mux.stats().backends).toBe(0);
    const after = await child(second.lanes[2] as string, ORGS[2] as string);
    expect(
      (await after.client.query("select pg_catalog.current_setting('capybara.org_id') as org"))
        .rows,
    ).toEqual([{ org: ORGS[2] }]);
    after.end();
  });
});
