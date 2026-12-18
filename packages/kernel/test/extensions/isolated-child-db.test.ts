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
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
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
import { ISOLATED_DB_LEASE } from "../../src/extensions/isolated/child-protocol.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { PG_ACQUIRE_METRIC } from "../../src/extensions/isolated/pg-acquire-metrics.js";
import { IsolatedDbCredential } from "../../src/extensions/isolated/pg-credential.js";
import {
  type PgLaneSocket,
  type PgMultiplexer,
  startPgMultiplexer,
} from "../../src/extensions/isolated/pg-multiplexer.js";
import { runConfig } from "../helpers/runs.js";

// The isolated child's ctx.db through the PostgreSQL multiplexer (plan task 3.1a), against a real
// PostgreSQL 17 with a login provisioned as a sealed `extension_db_logins` row: the child holds no
// password, each connection is leased for one invocation and ends with it, and the revision's
// credential survives a rotation. The sandbox around the child needs the Linux isolation host.
const NAME = "isolated-child-db";
const keyring = createKeyring(Buffer.from(TEST_MASTER_KEY, "base64"), []);
const signal = new AbortController().signal;

let postgres: TestContainer;
let admin: ReturnType<typeof createDb>;
let identity: ExtensionDbIdentity;
let database: string;
let root: string;
let upstreamSocket: string;
let relay: Server;
const relayed = new Set<Socket>();
let credential: IsolatedDbCredential;
const passwords: string[] = [];
const multiplexers: PgMultiplexer[] = [];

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

/** A multiplexer of the revision's credential and a lane socket mounted as the sandbox sees it. */
async function laneOf(): Promise<{ mux: PgMultiplexer; lane: PgLaneSocket; dir: string }> {
  const mux = await startPgMultiplexer({
    directory: root,
    upstream: { kind: "socket", path: upstreamSocket, port: 5432 },
    login: credential.login,
    database,
    schema: pluginSchemaName(NAME),
    credential,
    rls: "enforce",
    limits: () => ({
      backendsPerLogin: 2,
      backendIdleMs: 60_000,
      statementTimeoutMs: 60_000,
      idleInTransactionMs: 60_000,
    }),
  });
  multiplexers.push(mux);
  const lane = await mux.openLane(randomUUID());
  const dir = join(root, `child-${randomUUID()}`);
  await mkdir(dir);
  await symlink(lane.socket, join(dir, ".s.PGSQL.5432"));
  return { mux, lane, dir };
}

/**
 * The broker side of `db.lease`: one lease per invocation, ended with `end(invocation)`;
 * `preissue(invocation)` is the token the kernel sends with its request.
 */
function leaseBroker(lane: PgLaneSocket, orgId: string) {
  const live = new Map<string, AbortController>();
  const sent: { method: string; payload: unknown }[] = [];
  const leaseOf = (invocation: string) => {
    let controller = live.get(invocation);
    if (!controller) {
      controller = new AbortController();
      live.set(invocation, controller);
    }
    return { orgId, principal: "service", signal: controller.signal };
  };
  return {
    sent,
    end: (invocation: string) => live.get(invocation)?.abort(),
    preissue: (invocation: string) => lane.preissue(leaseOf(invocation)),
    broker: async (method: string, payload: unknown) => {
      sent.push({ method, payload });
      if (method === PG_ACQUIRE_METRIC) return null;
      if (method !== ISOLATED_DB_LEASE) throw new Error(`Unexpected broker call ${method}`);
      const { invocation } = payload as { invocation: string };
      return lane.lease(leaseOf(invocation));
    },
  };
}

async function stageRevision(revision: number, password: string, pending = false) {
  passwords.push(password);
  const { sealed, masterKeyId } = sealExtensionDbPassword(
    keyring,
    { database, name: NAME, revision },
    password,
  );
  await (pending
    ? sql`update capybara.extension_db_logins set pending_revision = ${revision},
        pending_master_key_id = ${masterKeyId}, pending_password_sealed = ${sealed}
      where name = ${NAME}`
    : sql`update capybara.extension_db_logins set password_revision = ${revision},
        password_master_key_id = ${masterKeyId}, password_sealed = ${sealed},
        pending_revision = null, pending_master_key_id = null, pending_password_sealed = null
      where name = ${NAME}`
  ).execute(admin);
}

async function setRolePassword(password: string) {
  await sql`alter role ${sql.id(credential.login)} password ${sql.lit(password)}`.execute(admin);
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
  identity = extensionDbIdentity({ url: db.url }, { rows: extensionDbLoginReader(admin), keyring });
  const connection = await identity.resolve(NAME);
  passwords.push(decodeURIComponent(new URL(connection.url).password));
  credential = new IsolatedDbCredential(connection.login, connection, {
    candidates: () => identity.candidates(NAME),
  });
  root = await mkdtemp("/tmp/cap-child-db-");
  upstreamSocket = join(root, ".s.PGSQL.5432");
  relay = await startRelay(upstreamSocket, postgres.url);
});

afterEach(async () => {
  await Promise.all(multiplexers.splice(0).map((mux) => mux.close()));
});

afterAll(async () => {
  for (const socket of relayed) socket.destroy();
  await new Promise<void>((resolve) => (relay ? relay.close(() => resolve()) : resolve()));
  await admin?.destroy();
  await postgres?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

/** A child session of `code` on a fresh lane, initialized as an org lane. */
async function session(code: string) {
  const { mux, lane, dir } = await laneOf();
  const pkg = join(root, `package-${randomUUID()}`);
  await mkdir(pkg);
  await writeFile(join(pkg, "index.mjs"), code);
  const orgId = randomUUID();
  const leases = leaseBroker(lane, orgId);
  const child = createChildSession(pkg, leases.broker, { postgresDir: dir });
  const init = {
    entry: "index.mjs",
    nonce: "lane-nonce",
    mode: "org",
    orgId,
    db: {
      login: credential.login,
      url: `postgresql://${credential.login}@localhost:5432/${database}?host=${encodeURIComponent(dir)}`,
    },
    rls: "enforce",
  };
  await child.handle("initialize", init, signal);
  const configVersion = "fixture-config";
  await child.handle(
    "config.prepare",
    { orgId, version: configVersion, config: {}, retire: [] },
    signal,
  );
  const invoke = (callback: string, invocation: string, dbLease?: string) =>
    child.handle(
      "invoke",
      {
        callback,
        invocation,
        args: [{}, {}],
        configVersion,
        ...(dbLease !== undefined && { dbLease }),
      },
      signal,
    );
  return { mux, child, init, orgId, invoke, ...leases };
}

it("connects with a lease per invocation, as the provisioned login, holding no password", async () => {
  const s = await session(`export default {
    name: ${JSON.stringify(NAME)}, version: "1.0.0", sdk: "*", provides: [],
    permissions: { tools: ["whoami"] },
    setup(ctx) {
      ctx.tools.register({ name: "whoami", description: "Who am I", inputSchema: {} }, async () => {
        const row = await ctx.db
          .selectNoFrom((eb) => [
            eb.fn("current_setting", [eb.val("session_authorization")]).as("login"),
            eb.fn("current_setting", [eb.val("capybara.org_id")]).as("org"),
          ])
          .executeTakeFirstOrThrow();
        return row;
      });
    },
  };`);
  try {
    expect(await s.invoke("tool:whoami", "call-1")).toEqual({
      login: credential.login,
      org: s.orgId,
    });
    expect(s.sent[0]).toEqual({
      method: ISOLATED_DB_LEASE,
      payload: { invocation: "call-1", args: [] },
    });
    // the invocation ends: its connection closes
    s.end("call-1");
    await expect.poll(() => s.mux.stats().clients).toBe(0);
    // a second invocation leases its own connection
    expect(await s.invoke("tool:whoami", "call-2")).toMatchObject({ org: s.orgId });
    expect(
      s.sent.filter((call) => call.method === ISOLATED_DB_LEASE).map((call) => call.payload),
    ).toEqual([
      { invocation: "call-1", args: [] },
      { invocation: "call-2", args: [] },
    ]);
    const seen = JSON.stringify({ init: s.init, sent: s.sent });
    for (const password of passwords) expect(seen).not.toContain(password);
  } finally {
    await s.child.close();
  }
});

/** The db.lease callbacks the child made, by invocation. */
function asked(sent: { method: string; payload: unknown }[]): unknown[] {
  return sent
    .filter((call) => call.method === ISOLATED_DB_LEASE)
    .map((call) => (call.payload as { invocation: string }).invocation);
}

it("connects with the token sent with the request and asks only for a second connection (#1519)", async () => {
  const s = await session(`export default {
    name: ${JSON.stringify(NAME)}, version: "1.0.0", sdk: "*", provides: [],
    permissions: { tools: ["one", "two"] },
    setup(ctx) {
      const org = (db) => db
        .selectNoFrom((eb) => [eb.fn("current_setting", [eb.val("capybara.org_id")]).as("org")])
        .executeTakeFirstOrThrow();
      ctx.tools.register({ name: "one", description: "One", inputSchema: {} }, async () =>
        org(ctx.db));
      // the transaction holds one connection while the second query needs another
      ctx.tools.register({ name: "two", description: "Two", inputSchema: {} }, async () =>
        ctx.db.transaction().execute(async (trx) => [await org(trx), await org(ctx.db)]));
    },
  };`);
  try {
    // the fast path: one connection, no db.lease callback
    expect(await s.invoke("tool:one", "fast", s.preissue("fast"))).toEqual({ org: s.orgId });
    expect(asked(s.sent)).toEqual([]);
    // a second connection in the same invocation still asks
    expect(await s.invoke("tool:two", "pair", s.preissue("pair"))).toEqual([
      { org: s.orgId },
      { org: s.orgId },
    ]);
    expect(asked(s.sent)).toEqual(["pair"]);
    // a token the lane refuses (spent, ended, another lane's): the child asks instead
    const ended = s.preissue("stale");
    s.end("stale");
    expect(await s.invoke("tool:one", "late", ended)).toEqual({ org: s.orgId });
    expect(asked(s.sent)).toEqual(["pair", "late"]);
  } finally {
    await s.child.close();
  }
});

it("runs a transaction through the ctx.db handle that setup kept", async () => {
  const s = await session(`export default {
    name: ${JSON.stringify(NAME)}, version: "1.0.0", sdk: "*", provides: [],
    permissions: { tools: ["transact"] },
    setup(ctx) {
      const db = ctx.db;
      ctx.tools.register({ name: "transact", description: "Transact", inputSchema: {} }, async () =>
        db.transaction().execute(async (trx) => {
          // now() is fixed for a transaction: equal values on one backend prove one transaction
          const probe = () => trx
            .selectNoFrom((eb) => [eb.fn("pg_backend_pid").as("pid"), eb.fn("now").as("at")])
            .executeTakeFirstOrThrow();
          const first = await probe();
          await new Promise((resolve) => setImmediate(resolve));
          const second = await probe();
          return first.pid === second.pid && String(first.at) === String(second.at);
        }));
    },
  };`);
  try {
    expect(await s.invoke("tool:transact", "kept-call")).toBe(true);
  } finally {
    await s.child.close();
  }
});

it("keeps logging in across a rotation: a pushed revision, a missed one, a replaced verifier", async () => {
  const connect = async () => {
    const { lane, dir } = await laneOf();
    const controller = new AbortController();
    const client = new pg.Client({
      host: dir,
      port: 5432,
      user: credential.login,
      database,
      password: async () =>
        lane.lease({ orgId: randomUUID(), principal: "service", signal: controller.signal }),
    });
    client.on("error", () => {});
    try {
      await client.connect();
      return (await client.query("select current_user as login")).rows[0];
    } finally {
      await client.end().catch(() => {});
      controller.abort();
    }
  };
  // the hint path: the promoted revision reaches the credential
  const second = generateExtensionDbPassword();
  await setRolePassword(second);
  await stageRevision(2, second);
  await credential.refresh(2);
  expect(credential.revision).toBe(2);
  expect(await connect()).toEqual({ login: credential.login });
  // the 28P01 path: a rotation in progress that this replica missed (current 2, pending 3)
  const third = generateExtensionDbPassword();
  await setRolePassword(third);
  await stageRevision(3, third, true);
  expect(await connect()).toEqual({ login: credential.login });
  expect(credential.revision).toBe(3);
  // replaced outside a rotation inside the recovery window: refused without reading the row
  await setRolePassword(generateExtensionDbPassword());
  const error = await connect().then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toMatchObject({ code: "08006" });
  for (const password of passwords)
    expect(String((error as Error).message)).not.toContain(password);
});
