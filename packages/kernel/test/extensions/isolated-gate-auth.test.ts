import { randomUUID } from "node:crypto";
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
import { afterAll, beforeAll, expect, it, vi } from "vitest";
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
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { IsolatedDbCredential } from "../../src/extensions/isolated/gate-credential.js";
import { PG_ACQUIRE_METRIC } from "../../src/extensions/isolated/pg-acquire-metrics.js";
import {
  type PostgresGate,
  startPostgresGate,
} from "../../src/extensions/isolated/postgres-gate.js";
import { runConfig } from "../helpers/runs.js";

// The protocol half of "the isolated tier connects with a provisioned login and survives a
// rotation": a real PostgreSQL 17, a login provisioned as a sealed `extension_db_logins` row,
// the gate and the child session in this process. The sandbox around the child needs the Linux
// isolation host (the isolation-load harness).
const NAME = "isolated-gate-auth";
const keyring = createKeyring(Buffer.from(TEST_MASTER_KEY, "base64"), []);
const signal = new AbortController().signal;

let postgres: TestContainer;
let admin: ReturnType<typeof createDb>;
let identity: ExtensionDbIdentity;
let database: string;
let root: string;
let relay: Server;
let gate: PostgresGate;
let credential: IsolatedDbCredential;
let childDir: string;
const relayed = new Set<Socket>();
/** The connection slots the gate's sessions hold (`onSlots`), and who waits for fewer. */
let slots = 0;
const slotWaiters = new Set<{ atMost: number; resolve: () => void }>();

/**
 * Resolves once the gate's sessions hold at most `atMost` slots. The lane admits two connections
 * and a closed session keeps its slot until its backend cancel finished, so a connect made right
 * after another connection ended can find the lane full and be dropped before its startup.
 */
function slotsAtMost(atMost: number): Promise<void> {
  if (slots <= atMost) return Promise.resolve();
  return new Promise((resolve) => slotWaiters.add({ atMost, resolve }));
}

/** Ends `client`, then waits until the gate's sessions hold at most `atMost` slots. */
async function endAndRelease(client: pg.Client, atMost: number): Promise<void> {
  await client.end();
  await slotsAtMost(atMost);
}
const passwords: string[] = [];

/** The upstream socket the deployment mounts: here a Unix socket relayed to the container's port. */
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
  await new Promise((resolve) => server.once("listening", resolve));
  return server;
}

/** A connection as the child opens one: to its gate socket, a fresh lane token as the password. */
function childClient(): pg.Client {
  const client = new pg.Client({
    host: childDir,
    port: 5432,
    user: credential.login,
    database,
    password: async () => gate.issueToken(),
  });
  client.on("error", () => {});
  return client;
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

/** `ALTER ROLE … PASSWORD`, as the reconcile does: open sessions stay, new logins need it. */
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
  expect(db.mode).toBe("split");
  database = databaseOf(db.url);
  admin = createDb(postgres.url, 2);
  identity = extensionDbIdentity(
    { url: db.url, mode: "split" },
    { rows: extensionDbLoginReader(admin), keyring },
  );
  const connection = await identity.resolve(NAME);
  expect(connection.revision).toBe(1);
  passwords.push(decodeURIComponent(new URL(connection.url).password));
  credential = new IsolatedDbCredential(connection.login, connection, {
    candidates: () => identity.candidates(NAME),
  });
  root = await mkdtemp("/tmp/cap-gate-auth-");
  const upstreamSocket = join(root, ".s.PGSQL.5432");
  relay = await startRelay(upstreamSocket, postgres.url);
  gate = await startPostgresGate({
    directory: root,
    upstreamSocket,
    login: connection.login,
    database,
    credential,
    onSlots: (held) => {
      slots = held;
      for (const waiter of [...slotWaiters]) {
        if (held <= waiter.atMost) {
          slotWaiters.delete(waiter);
          waiter.resolve();
        }
      }
    },
  });
  // the sandbox sees the gate socket as `<dir>/.s.PGSQL.5432`
  childDir = join(root, "child");
  await mkdir(childDir);
  await symlink(gate.socket, join(childDir, ".s.PGSQL.5432"));
});

afterAll(async () => {
  await gate?.close();
  for (const socket of relayed) socket.destroy();
  await new Promise<void>((resolve) => (relay ? relay.close(() => resolve()) : resolve()));
  await admin?.destroy();
  await postgres?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

it("logs in upstream as the provisioned login for a child session that holds no password", async () => {
  const pkg = join(root, "package");
  await mkdir(pkg);
  await writeFile(
    join(pkg, "index.mjs"),
    `export default {
      name: ${JSON.stringify(NAME)}, version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["backend"] },
      setup(ctx) {
        ctx.tools.register({ name: "backend", description: "Backend", inputSchema: {} }, async () => {
          const row = await ctx.db
            .selectNoFrom((eb) => [eb.fn("pg_backend_pid").as("pid")])
            .executeTakeFirstOrThrow();
          return row.pid;
        });
      },
    };`,
  );
  const sent: { method: string; payload: unknown }[] = [];
  const session = createChildSession(
    pkg,
    async (method, payload) => {
      sent.push({ method, payload });
      if (method === "gate.token") return gate.issueToken();
      if (method === PG_ACQUIRE_METRIC) return null;
      throw new Error(`Unexpected broker call ${method}`);
    },
    { postgresDir: childDir },
  );
  const init = {
    entry: "index.mjs",
    nonce: "lane-nonce",
    mode: "org",
    orgId: randomUUID(),
    db: {
      login: credential.login,
      url: `postgresql://${credential.login}@localhost:5432/${database}?host=${encodeURIComponent(childDir)}`,
    },
    rls: "enforce",
  };
  try {
    await session.handle("initialize", init, signal);
    const configVersion = "fixture-config";
    await session.handle(
      "config.prepare",
      { orgId: init.orgId, version: configVersion, config: {}, retire: [] },
      signal,
    );
    const invoke = (invocation: string) =>
      session.handle(
        "invoke",
        { callback: "tool:backend", invocation, args: [{}, {}], configVersion },
        signal,
      );
    expect(await invoke("call-1")).toEqual(expect.any(Number));
    expect(sent).toEqual([
      { method: "gate.token", payload: { invocation: "call-1", args: [] } },
      {
        method: PG_ACQUIRE_METRIC,
        payload: { invocation: "call-1", args: [expect.any(Number)] },
      },
    ]);
    // nothing the child received or sent names a database password
    const seen = JSON.stringify({ init, sent });
    for (const password of passwords) expect(seen).not.toContain(password);
  } finally {
    await session.close();
  }
  const client = childClient();
  try {
    await client.connect();
    const { rows } = await client.query("select current_user as login");
    expect(rows).toEqual([{ login: credential.login }]);
  } finally {
    await endAndRelease(client, 0);
  }
});

it("runs a transaction through the ctx.db handle that setup kept", async () => {
  const pkg = join(root, "package-kept");
  await mkdir(pkg);
  await writeFile(
    join(pkg, "index.mjs"),
    `export default {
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
    };`,
  );
  const session = createChildSession(
    pkg,
    async (method) => {
      if (method === "gate.token") return gate.issueToken();
      if (method === PG_ACQUIRE_METRIC) return null;
      throw new Error(`Unexpected broker call ${method}`);
    },
    { postgresDir: childDir },
  );
  try {
    const orgId = randomUUID();
    const configVersion = "fixture-config";
    await session.handle(
      "initialize",
      {
        entry: "index.mjs",
        nonce: "kept-nonce",
        mode: "org",
        orgId,
        db: {
          login: credential.login,
          url: `postgresql://${credential.login}@localhost:5432/${database}?host=${encodeURIComponent(childDir)}`,
        },
        rls: "enforce",
      },
      signal,
    );
    await session.handle(
      "config.prepare",
      { orgId, version: configVersion, config: {}, retire: [] },
      signal,
    );
    expect(
      await session.handle(
        "invoke",
        { callback: "tool:transact", invocation: "kept-call", args: [{}, {}], configVersion },
        signal,
      ),
    ).toBe(true);
  } finally {
    await session.close();
  }
  await slotsAtMost(0);
});

it("drains aged pool clients after their transactions and opens a fresh client for a waiting invocation", async () => {
  const pkg = join(root, "package-drain");
  await mkdir(pkg);
  await writeFile(
    join(pkg, "index.mjs"),
    `export default {
      name: ${JSON.stringify(NAME)}, version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["hold"] },
      setup(ctx) {
        ctx.tools.register({ name: "hold", description: "Hold a database connection", inputSchema: {} }, async (input) => {
          return ctx.db.transaction().execute(async (tx) => {
            const backend = await tx
              .selectNoFrom((eb) => [eb.fn("pg_backend_pid").as("pid")])
              .executeTakeFirstOrThrow();
            if (input.lock !== undefined) {
              await tx.selectNoFrom((eb) => [eb.fn("pg_advisory_xact_lock", [eb.val(input.lock)]).as("lock")])
                .executeTakeFirstOrThrow();
            }
            return backend.pid;
          });
        });
      },
    };`,
  );
  const tokenInvocations: string[] = [];
  const session = createChildSession(
    pkg,
    async (method, payload) => {
      if (method !== "gate.token") throw new Error(`Unexpected broker call ${method}`);
      if (!("invocation" in payload)) throw new Error("Expected a scoped gate token");
      tokenInvocations.push(payload.invocation);
      return gate.issueToken();
    },
    { postgresDir: childDir },
  );
  const orgId = randomUUID();
  const configVersion = "fixture-config";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    await session.handle(
      "initialize",
      {
        entry: "index.mjs",
        nonce: "lane-drain",
        mode: "org",
        orgId,
        db: {
          login: credential.login,
          url: `postgresql://${credential.login}@localhost:5432/${database}?host=${encodeURIComponent(childDir)}`,
        },
        rls: "enforce",
      },
      signal,
    );
    await session.handle(
      "config.prepare",
      { orgId, version: configVersion, config: {}, retire: [] },
      signal,
    );
    const invoke = (invocation: string, lock?: number) =>
      session
        .handle(
          "invoke",
          { callback: "tool:hold", invocation, args: [{ lock }, {}], configVersion },
          signal,
        )
        .then(
          (value) => value,
          (error: unknown) => error,
        );
    let first: Promise<unknown> | undefined;
    let second: Promise<unknown> | undefined;
    let waiting: Promise<unknown> | undefined;
    await admin.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(1924), pg_advisory_xact_lock(1925)`.execute(tx);
      first = invoke("first", 1924);
      second = invoke("second", 1925);
      let lockedBackends = 0;
      for (let attempt = 0; attempt < 200 && lockedBackends !== 2; attempt++) {
        const activity = await sql`
          select pid from pg_stat_activity
          where usename = ${credential.login} and wait_event_type = 'Lock'
        `.execute(admin);
        lockedBackends = activity.rows.length;
      }
      expect(lockedBackends).toBe(2);

      // The gate used to close live queries at this point.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(slots).toBe(2);
      waiting = invoke("waiting");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(tokenInvocations).toHaveLength(2);
    });
    const [firstPid, secondPid, waitingPid] = await Promise.all([first, second, waiting]);
    expect(firstPid).toEqual(expect.any(Number));
    expect(secondPid).toEqual(expect.any(Number));
    expect(waitingPid).toEqual(expect.any(Number));
    expect(waitingPid).not.toBe(firstPid);
    expect(waitingPid).not.toBe(secondPid);
    expect(tokenInvocations).toEqual([
      expect.stringMatching(/first|second/),
      expect.stringMatching(/first|second/),
      "waiting",
    ]);
  } finally {
    vi.useRealTimers();
    await session.close();
    await slotsAtMost(0);
  }
});

it("closes waiting connections when the lane is revoked without admitting them upstream", async () => {
  const lifetime = new AbortController();
  const occupied: number[] = [];
  const localGate = await startPostgresGate({
    directory: root,
    upstreamSocket: join(root, ".s.PGSQL.5432"),
    login: credential.login,
    database,
    credential,
    signal: lifetime.signal,
    onSlots: (held) => occupied.push(held),
  });
  const sockets: Socket[] = [];
  try {
    for (let index = 0; index < 3; index++) {
      const socket = createConnection(localGate.socket);
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
    }
    expect(occupied).toEqual([1, 2]);
    const closed = sockets.map(
      (socket) => new Promise<void>((resolve) => socket.once("close", () => resolve())),
    );
    lifetime.abort();
    await Promise.all(closed);
    await localGate.close();
    expect(occupied).toEqual([1, 2, 1, 0]);
    expect(() => localGate.issueToken()).toThrow("closed");
  } finally {
    for (const socket of sockets) socket.destroy();
    await localGate.close();
  }
});

it("enforces a hard session age even when a client does not drain", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const client = childClient();
  try {
    await client.connect();
    const ended = new Promise<void>((resolve) => client.once("end", resolve));
    await vi.advanceTimersByTimeAsync(119_999);
    expect((await client.query("select 1 as alive")).rows).toEqual([{ alive: 1 }]);

    await vi.advanceTimersByTimeAsync(1);
    await ended;
    await slotsAtMost(0);
  } finally {
    vi.useRealTimers();
    await endAndRelease(client, 0);
  }
});

it("keeps the lane working across a rotation: new logins use it, an open one finishes", async () => {
  const open = childClient();
  await open.connect();
  const before = (await open.query("select pg_backend_pid() as pid")).rows[0]?.pid;
  try {
    // the hint path: the promoted revision reaches the gate's credential
    const second = generateExtensionDbPassword();
    await setRolePassword(second);
    await stageRevision(2, second);
    await credential.refresh(2);
    expect(credential.revision).toBe(2);
    const rotated = childClient();
    try {
      await rotated.connect();
      expect((await rotated.query("select current_user as login")).rows).toEqual([
        { login: credential.login },
      ]);
    } finally {
      await endAndRelease(rotated, 1);
    }

    // the 28P01 path: a rotation in progress that this replica missed (current 2, pending 3)
    const third = generateExtensionDbPassword();
    await setRolePassword(third);
    await stageRevision(3, third, true);
    const recovered = childClient();
    try {
      await recovered.connect();
      expect(credential.revision).toBe(3);
    } finally {
      await endAndRelease(recovered, 1);
    }

    // the password replaced outside a rotation (as the extension itself can) inside the recovery
    // window: the gate sees a changed verifier and refuses without deriving or reading the row
    await setRolePassword(generateExtensionDbPassword());
    const refused = childClient();
    const error = await refused.connect().then(
      () => undefined,
      (failure: unknown) => failure,
    );
    await refused.end().catch(() => {});
    expect(error).toMatchObject({
      code: "28000",
      message: "The isolated PostgreSQL gate refused the upstream login",
    });
    for (const password of passwords)
      expect(String((error as Error).message)).not.toContain(password);

    // the session opened before the rotations is still the same backend and still works
    expect((await open.query("select pg_backend_pid() as pid")).rows[0]?.pid).toBe(before);
  } finally {
    await open.end();
  }
});
