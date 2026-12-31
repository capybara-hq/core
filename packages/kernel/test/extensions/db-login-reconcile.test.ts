import { createHash } from "node:crypto";
import {
  fakeExtensionEntry,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ExtensionEffectRelay } from "../../src/ctx/durable-relay.js";
import type { Keyring } from "../../src/ctx/secrets.js";
import {
  ConfiguredExtensionDbIdentity,
  databaseOf,
  extensionConnectionUrl,
  unsealExtensionDbPasswords,
} from "../../src/db/extension-db.js";
import {
  authenticatesExtensionCredential,
  recoverExtensionCredential,
} from "../../src/db/extension-db-pool.js";
import { extensionLoginName } from "../../src/db/extension-login-name.js";
import {
  EMPTY_EXTENSION_SCHEMA_COMMENT,
  extensionLoginMarker,
  provisionExtensionLogin,
} from "../../src/db/extension-login-provisioner.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { pluginSchemaName } from "../../src/db/plugin-schema-name.js";
import { createDb } from "../../src/db/pool.js";
import {
  EXTENSION_DB_RECONCILE_QUEUE,
  extensionDbReconcileJobId,
} from "../../src/extensions/db-login-jobs.js";
import { ExtensionDbLoginReconciler } from "../../src/extensions/db-login-reconcile.js";
import {
  EXTENSION_DB_LOGIN_SWEEP_JOB,
  ExtensionDbLoginSweep,
} from "../../src/extensions/db-login-reconcile.processor.js";
import { EXTENSION_DATA_PURGE_AUDIT, ExtensionDbLogins } from "../../src/extensions/db-logins.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionLifecycle } from "../../src/extensions/lifecycle.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { handoffTable } from "../../src/infra/database/extension-handoff.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OUTBOX_RELAY_JOB } from "../../src/infra/outbox/outbox.relay.js";
import { LockedIntervalScheduler } from "../../src/infra/schedule/locked-interval.js";
import { KEYRING } from "../../src/infra/tokens.js";
import { accountsFor } from "../helpers/identity.js";
import { drainOutbox } from "../helpers/outbox.js";
import {
  PW,
  prepareRlsTestConfig,
  runConfig,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

/**
 * The extension login reconcile (provisioning spec, "Desired state and reconcile",
 * "Password lifecycle"): desired-state writers owe the reconcile intent first, the reconcile drives
 * the non-superuser provisioner to the row's current desired state, rotation and the `28P01` path
 * recover, the relay claims only from the recorded handoff, purge needs the durable confirmation,
 * and the start gate keeps an extension without a ready login off. The reconcile queue's dispatch
 * is held back so each case drives the reconcile itself (one case lets the worker's job run).
 */

const GATED = "fake-lifecycle";
const RELAY = "extension-handoff-relay";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let logins: ExtensionDbLogins;
let reconciler: ExtensionDbLoginReconciler;
let identity: ConfiguredExtensionDbIdentity;
let database: string;
let dbUrl: string;
let provisionerUrl: string;
let adminId: string;
let holdReconciles = true;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await registerTestExtensionNames([GATED]);
  const config = await prepareRlsTestConfig(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        db: { url: pgc.url, poolMax: 5, rls: "enforce" },
        roles: ["api", "worker"],
        extensions: [fakeExtensionEntry(GATED)],
      },
    ),
  );
  if (!config.db.provisionerUrl) throw new Error("the prepared database has no provisioner");
  provisionerUrl = config.db.provisionerUrl;
  database = databaseOf(config.db.url);
  dbUrl = config.db.url;
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  // the gated extension's login is not ready when the kernel starts
  await db
    .updateTable("extension_db_logins")
    .set({ state: "failed", error_code: "handoff" })
    .where("name", "=", GATED)
    .execute();
  k = await startKernel(config, {
    overrides: [
      {
        provide: OUTBOX_DISPATCH_FAILS,
        useValue: (queue: string) => holdReconciles && queue === EXTENSION_DB_RECONCILE_QUEUE,
      },
    ],
  });
  k.app.get(LockedIntervalScheduler).stop(RELAY);
  k.app.get(LockedIntervalScheduler).stop(OUTBOX_RELAY_JOB);
  // Both overdue cases drive the sweep themselves and assert which rows they claim.
  k.app.get(LockedIntervalScheduler).stop(EXTENSION_DB_LOGIN_SWEEP_JOB);
  logins = k.app.get(ExtensionDbLogins);
  reconciler = k.app.get(ExtensionDbLoginReconciler);
  identity = k.app.get(ConfiguredExtensionDbIdentity);
  adminId = (
    await accountsFor(db).createLocal({
      login: "root",
      displayName: "Root",
      password: PW,
      superAdmin: true,
    })
  ).id;
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const desire = (name: string, desired: "active" | "disabled") =>
  asPlatform("test writer", () =>
    k.app.get(TransactionHost).run(() => logins.desire(name, desired)),
  );

/** The prepared database's provisioner login (the handoff tables' owner). */
const provisioner = () => decodeURIComponent(new URL(provisionerUrl).username);

const row = (name: string) =>
  db.selectFrom("extension_db_logins").selectAll().where("name", "=", name).executeTakeFirst();

const owed = (name: string) =>
  db
    .selectFrom("outbox")
    .select(["job_id", "data", "run_at"])
    .where("queue", "=", EXTENSION_DB_RECONCILE_QUEUE)
    .where(sql<boolean>`data->>'name' = ${name}`)
    .orderBy("id")
    .execute();

const audits = (name: string, action: string) =>
  db
    .selectFrom("audit_events")
    .select(["detail", "actor_account_id"])
    .where("action", "=", action)
    .where("target", "=", name)
    .orderBy("id")
    .execute();

/** Runs `query` as the extension's own login with its current sealed password. */
async function asLogin<T>(name: string, query: (db: ReturnType<typeof createDb>) => Promise<T>) {
  const connection = await identity.resolve(name);
  const pool = createDb(connection.url, 1);
  try {
    return await query(pool);
  } finally {
    await pool.destroy();
  }
}

const roleExists = async (name: string) =>
  (
    await sql<{ n: number }>`select count(*)::int as n from pg_catalog.pg_roles
      where rolname = ${extensionLoginName(database, name)}`.execute(raw)
  ).rows[0]?.n === 1;

const schemaExists = async (name: string) =>
  (
    await sql<{ n: number }>`select count(*)::int as n from pg_catalog.pg_namespace
      where nspname = ${pluginSchemaName(name)}`.execute(raw)
  ).rows[0]?.n === 1;

async function provisioned(name: string) {
  await desire(name, "active");
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
}

it("keeps an extension without a ready login off, with the cause, until the login is ready", async () => {
  expect(k.app.get(ExtensionRegistry).current(GATED)).toBeUndefined();
  const status = await db
    .selectFrom("extension_replica_status")
    .select(["state", "reason", "detail"])
    .where("plugin", "=", GATED)
    .execute();
  expect(status).toEqual([{ state: "failed", reason: "db_login", detail: "failed: handoff" }]);
  // never through another login: its schema got no migration either
  expect(
    (
      await sql`select 1 from pg_catalog.pg_tables where schemaname = ${pluginSchemaName(GATED)}
      and tablename = 'calls'`.execute(raw)
    ).rows,
  ).toEqual([]);
  await db
    .updateTable("extension_db_logins")
    .set({ state: "ready", error_code: null })
    .where("name", "=", GATED)
    .execute();
  await k.app.get(ExtensionLifecycle).reconcile("test: login ready");
  expect(k.app.get(ExtensionRegistry).current(GATED)).toBeDefined();
});

it("owes no reconcile when the writer's transaction rolls back (intent first)", async () => {
  const rollback = new Error("roll back");
  await expect(
    asPlatform("test writer", () =>
      k.app.get(TransactionHost).run(async () => {
        await logins.desire("dbr-rollback", "active");
        throw rollback;
      }),
    ),
  ).rejects.toBe(rollback);
  expect(await row("dbr-rollback")).toBeUndefined();
  expect(await owed("dbr-rollback")).toEqual([]);
});

/** desireOnGrant in its own transaction, as every grant path runs it after recording a grant. */
const desireOnGrant = (name: string, opts?: { declared?: boolean }) =>
  asPlatform("test grant", () =>
    k.app.get(TransactionHost).run(() => k.app.get(ExtensionDbLogins).desireOnGrant(name, opts)),
  );

/** An install record of `name` in `state` (its package row included). */
async function seedInstall(name: string, state: "enabled" | "disabled") {
  const sha256 = createHash("sha256").update(name).digest("hex");
  await sql`INSERT INTO capybara.extension_packages
      (sha256, name, package_name, version, size, section, blob_store, source, source_ref)
    VALUES (${sha256}, ${name}, ${`@acme/plugin-${name}`}, '1.0.0', 1, '{}', 'pg', 'file', 'upload')
    ON CONFLICT DO NOTHING`.execute(raw);
  await sql`INSERT INTO capybara.extension_installs (name, sha256, version, source, desired_state)
    VALUES (${name}, ${sha256}, '1.0.0', 'file', ${state})`.execute(raw);
}

it("desires the login active with a grant of a config-declared extension, in the grant's transaction", async () => {
  const name = "dbr-approved";
  await desireOnGrant(name, { declared: true });
  expect(await row(name)).toMatchObject({ desired: "active", state: "pending", generation: 1 });
  expect((await owed(name)).map((o) => o.job_id)).toEqual([extensionDbReconcileJobId(name, 1)]);
});

it("desires the login with a grant only for an enabled install, never for a name with no install", async () => {
  await seedInstall("dbr-grant-on", "enabled");
  await seedInstall("dbr-grant-off", "disabled");
  await desireOnGrant("dbr-grant-on");
  await desireOnGrant("dbr-grant-off");
  // a bootstrap pin that is not installed (an optional one), or an uninstalled extension
  await desireOnGrant("dbr-grant-none");
  expect(await row("dbr-grant-on")).toMatchObject({ desired: "active" });
  expect(await row("dbr-grant-off")).toBeUndefined();
  expect(await row("dbr-grant-none")).toBeUndefined();
});

it("a grant racing an uninstall leaves no login: it waits on the install row and sees it gone", async () => {
  const name = "dbr-grant-race";
  await seedInstall(name, "enabled");
  const uninstall = await raw.connection().execute(async (conn) => {
    await sql`BEGIN`.execute(conn);
    // the uninstall holds the install row, as ExtensionAdminOps.uninstall does in its transaction
    await sql`SELECT 1 FROM capybara.extension_installs WHERE name = ${name} FOR UPDATE`.execute(
      conn,
    );
    const granted = desireOnGrant(name);
    await vi.waitFor(async () => {
      const waiting = await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(raw);
      expect(waiting.rows[0]?.n).toBeGreaterThan(0);
    });
    await sql`DELETE FROM capybara.extension_installs WHERE name = ${name}`.execute(conn);
    await sql`COMMIT`.execute(conn);
    return granted;
  });
  await uninstall;
  expect(await row(name)).toBeUndefined();
});

it("provisions a new login through the provisioner, records its handoff and audits no secret", async () => {
  const name = "dbr-alpha";
  await desire(name, "active");
  expect(await owed(name)).toEqual([
    { job_id: extensionDbReconcileJobId(name, 1), data: { name }, run_at: null },
  ]);
  // the same desired state again owes nothing more
  await desire(name, "active");
  expect(await owed(name)).toHaveLength(1);
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
  expect(await row(name)).toMatchObject({
    desired: "active",
    state: "ready",
    error_code: null,
    generation: 1,
    reconciled_generation: 1,
    password_revision: 1,
    pending_revision: null,
  });
  const handoff = await sql<{ oid: string; owner: string }>`
    select c.oid::text as oid, pg_catalog.pg_get_userbyid(c.relowner) as owner
    from pg_catalog.pg_class c where c.oid = pg_catalog.to_regclass(${handoffTable(name)})`.execute(
    raw,
  );
  expect(
    await db
      .selectFrom("extension_handoff_tables")
      .select(["handoff_oid", "handoff_owner"])
      .where("schema_name", "=", pluginSchemaName(name))
      .executeTakeFirst(),
  ).toEqual({ handoff_oid: handoff.rows[0]?.oid, handoff_owner: provisioner() });
  expect(
    await asLogin(name, async (pool) => (await sql`select current_user as u`.execute(pool)).rows),
  ).toEqual([{ u: extensionLoginName(database, name) }]);
  const connection = await identity.resolve(name);
  const events = await audits(name, "extension.db_login.provisioned");
  expect(events.map((e) => e.detail)).toEqual([
    { name, login: extensionLoginName(database, name), revision: 1 },
  ]);
  expect(JSON.stringify(events)).not.toContain(new URL(connection.url).password);
  // the schema it created is marked empty: no retained data until the first migration
  expect(
    (
      await sql<{ comment: string | null }>`select pg_catalog.obj_description(n.oid, 'pg_namespace')
        as comment from pg_catalog.pg_namespace n where n.nspname = ${pluginSchemaName(name)}`.execute(
        raw,
      )
    ).rows,
  ).toEqual([{ comment: EMPTY_EXTENSION_SCHEMA_COMMENT }]);
  // a stale job converges to the same state and changes nothing
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
  expect(await audits(name, "extension.db_login.provisioned")).toHaveLength(1);
});

it("runs the owed reconcile on the worker", async () => {
  const name = "dbr-job";
  await desire(name, "active");
  holdReconciles = false;
  try {
    await db
      .updateTable("outbox")
      .set({ next_attempt_at: sql<Date>`now()` })
      .where("job_id", "=", extensionDbReconcileJobId(name, 1))
      .execute();
    await drainOutbox(k.app, { jobId: extensionDbReconcileJobId(name, 1) });
    await waitFor(async () => (await row(name))?.state === "ready", 30_000, "the job's reconcile");
  } finally {
    holdReconciles = true;
  }
});

it("converges out-of-order revoke and re-approve, and approve then uninstall", async () => {
  const name = "dbr-order";
  await desire(name, "active");
  await desire(name, "disabled");
  await desire(name, "active");
  expect((await owed(name)).map((o) => o.job_id)).toEqual(
    [1, 2, 3].map((g) => extensionDbReconcileJobId(name, g)),
  );
  // the first job, running late, reconciles to the latest desired state
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
  expect(await asLogin(name, async () => true)).toBe(true);
  await desire(name, "disabled");
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "disabled" });
  expect(await row(name)).toMatchObject({ desired: "disabled", state: "disabled" });
  // the sealed password still matches, but the login may not log in
  const sealed = await row(name);
  if (!sealed) throw new Error("missing row");
  const plain = unsealExtensionDbPasswords(k.app.get<Keyring>(KEYRING), database, name, sealed);
  const connectWith = async (password: string) => {
    const client = new pg.Client({
      connectionString: extensionConnectionUrl(dbUrl, extensionLoginName(database, name), password),
    });
    client.on("error", () => {});
    try {
      await client.connect();
    } finally {
      await client.end().catch(() => {});
    }
  };
  await expect(connectWith(plain.current?.password ?? "")).rejects.toMatchObject({
    code: "28000",
  });
  // re-enabling rotates (spec "Rotation"): a new pending revision, sealed with the change; the row
  // reads pending until the reconcile, so the start gate stays shut meanwhile
  await desire(name, "active");
  expect(await row(name)).toMatchObject({
    desired: "active",
    state: "pending",
    password_revision: 1,
    pending_revision: 2,
  });
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
  expect(await row(name)).toMatchObject({ password_revision: 2, pending_revision: null });
  expect(await asLogin(name, async () => true)).toBe(true);
  await expect(connectWith(plain.current?.password ?? "")).rejects.toMatchObject({
    code: "28P01",
  });
});

it("re-asserts the verifier and the role defaults when an extension changes its own (28P01 path)", async () => {
  const name = "dbr-alpha";
  const login = extensionLoginName(database, name);
  const defaults = async () =>
    (
      await sql<{ setting: string }>`select unnest(s.setconfig) as setting
        from pg_catalog.pg_db_role_setting s
        where s.setrole = ${login}::regrole order by 1`.execute(raw)
    ).rows.map((r) => r.setting);
  const asserted = await defaults();
  await asLogin(name, async (pool) => {
    // its own defaults, role-wide and for this database, then its own password
    await sql`alter role current_user set statement_timeout = 0`.execute(pool);
    await sql`alter role current_user set work_mem = '64MB'`.execute(pool);
    await sql`alter role current_user in database ${sql.id(database)} set lock_timeout = 0`.execute(
      pool,
    );
    await sql`alter role current_user password 'changed-by-the-extension'`.execute(pool);
  });
  expect(await defaults()).toEqual(expect.arrayContaining(["work_mem=64MB", "lock_timeout=0"]));
  const before = (await row(name))?.generation ?? 0;
  const recovery = k.app.get(ExtensionHost).credentialRecovery(name);
  let reads = 0;
  const credentials = {
    candidates: () => {
      reads++;
      return identity.candidates(name);
    },
    recovery,
  };
  const check = (connection: Parameters<typeof authenticatesExtensionCredential>[0]) =>
    authenticatesExtensionCredential(connection);
  expect(await recoverExtensionCredential(credentials, check)).toBeUndefined();
  expect(await row(name)).toMatchObject({ generation: before + 1 });
  expect((await owed(name)).map((o) => o.job_id)).toContain(
    extensionDbReconcileJobId(name, before + 1),
  );
  expect(
    (await audits(name, "extension.db_login.verifier_reasserted")).map((e) => e.detail),
  ).toEqual([{ name, login: extensionLoginName(database, name), revision: 1 }]);
  expect(reads).toBe(1);
  // past the per-replica bound: nothing is even read, tried or owed
  expect(await recoverExtensionCredential(credentials, check)).toBeUndefined();
  expect(reads).toBe(1);
  expect(await row(name)).toMatchObject({ generation: before + 1 });
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
  expect(await asLogin(name, async () => true)).toBe(true);
  // the reconcile reopened the generation gate, yet within 30 s this replica still tries nothing:
  // the bound, not the deduplication, holds it back
  expect(await recoverExtensionCredential(credentials, check)).toBeUndefined();
  expect(reads).toBe(1);
  // past the window (30 s plus at most 7.5 s jitter) the next refusal recovers again
  const later = Date.now() + 40_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);
  try {
    expect(await recoverExtensionCredential(credentials, check)).toMatchObject({ revision: 1 });
  } finally {
    clock.mockRestore();
  }
  expect(reads).toBe(2);
  // the owed reconcile reset every default the login set on itself and re-applied the four
  expect(await defaults()).toEqual(asserted);
  expect(asserted).toHaveLength(4);
});

it("restores a handoff table the extension replaced and grants it revoked", async () => {
  const name = "dbr-alpha";
  const schema = pluginSchemaName(name);
  const recorded = await db
    .selectFrom("extension_handoff_tables")
    .select("handoff_oid")
    .where("schema_name", "=", schema)
    .executeTakeFirstOrThrow();
  const forged = "00000000-0000-4000-8000-000000000001";
  await asLogin(name, async (pool) => {
    await sql`drop table ${sql.table(handoffTable(name))}`.execute(pool);
    await sql`create table ${sql.table(handoffTable(name))} (id uuid primary key, envelope jsonb,
      attempts int not null default 0, last_error text, created_at timestamptz not null default now(),
      next_attempt_at timestamptz not null default now(), parked_at timestamptz)`.execute(pool);
    await sql`grant select, update, delete on ${sql.table(handoffTable(name))} to capybara_runtime`.execute(
      pool,
    );
    await sql`insert into ${sql.table(handoffTable(name))} (id, envelope) values (${forged}, '{}')`.execute(
      pool,
    );
  });
  const generation = (await row(name))?.generation ?? 0;
  await k.app.get(ExtensionEffectRelay).relayOnce();
  // the relay claimed nothing from the foreign table, raised the alert and owed one repair
  expect(
    (await sql`select id, attempts from ${sql.table(handoffTable(name))}`.execute(raw)).rows,
  ).toEqual([{ id: forged, attempts: 0 }]);
  expect(
    await db
      .selectFrom("extension_handoff_tables")
      .select("missing")
      .where("schema_name", "=", schema)
      .executeTakeFirst(),
  ).toEqual({ missing: true });
  expect(await row(name)).toMatchObject({ generation: generation + 1 });
  await k.app.get(ExtensionEffectRelay).relayOnce();
  expect(await row(name)).toMatchObject({ generation: generation + 1 });
  // a foreign table in the way: the reconcile refuses it
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "failed", code: "handoff" });
  expect(await row(name)).toMatchObject({ state: "failed", error_code: "handoff" });
  // the foreign table goes (the failed login is not resolvable: as the superuser)
  await sql`drop table ${sql.table(handoffTable(name))}`.execute(raw);
  await logins.retry(name, adminId);
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
  const restored = await db
    .selectFrom("extension_handoff_tables")
    .select(["handoff_oid", "handoff_owner"])
    .where("schema_name", "=", schema)
    .executeTakeFirstOrThrow();
  expect(restored.handoff_owner).toBe(provisioner());
  expect(restored.handoff_oid).not.toBe(recorded.handoff_oid);
  await k.app.get(ExtensionEffectRelay).relayOnce();
  expect(
    await db
      .selectFrom("extension_handoff_tables")
      .select("missing")
      .where("schema_name", "=", schema)
      .executeTakeFirst(),
  ).toEqual({ missing: false });
  // revoked schema grants come back with the next reconcile
  await asLogin(name, (pool) =>
    sql`revoke usage on schema ${sql.id(schema)} from capybara_runtime, ${sql.id(provisioner())}`.execute(
      pool,
    ),
  );
  await logins.retry(name, null);
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
  expect(
    (
      await sql<{
        ok: boolean;
      }>`select pg_catalog.has_schema_privilege('capybara_runtime', ${schema}, 'USAGE') as ok`.execute(
        raw,
      )
    ).rows,
  ).toEqual([{ ok: true }]);
});

it("rotates intent first and recovers from a crash between ALTER ROLE and the promotion", async () => {
  const name = "dbr-rotate";
  await provisioned(name);
  expect(await logins.rotate(name)).toMatchObject({ revision: 2 });
  await expect(logins.rotate(name)).rejects.toThrow(/pending password/);
  const pending = await row(name);
  if (!pending) throw new Error("missing row");
  const passwords = unsealExtensionDbPasswords(
    k.app.get<Keyring>(KEYRING),
    database,
    name,
    pending,
  );
  // the crash: the provisioner applied the pending verifier, the promotion never committed
  const client = new pg.Client({ connectionString: provisionerUrl });
  await client.connect();
  try {
    await provisionExtensionLogin(client, {
      name,
      password: passwords.pending?.password ?? "",
      limits: {
        extensionConnectionLimit: 32,
        extensionStatementTimeoutMs: 60_000,
        extensionIdleTransactionTimeoutMs: 30_000,
        extensionTempFileLimitKb: 65_536,
      },
      relayLogin: "capybara_runtime",
    });
  } finally {
    await client.end();
  }
  expect(await row(name)).toMatchObject({ password_revision: 1, pending_revision: 2 });
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
  expect(await row(name)).toMatchObject({
    password_revision: 2,
    pending_revision: null,
    state: "ready",
  });
  expect((await identity.resolve(name)).revision).toBe(2);
  expect(await asLogin(name, async () => true)).toBe(true);
  // a crash before ALTER ROLE: the reconcile applies the pending password, then promotes it
  await logins.rotate(name);
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
  expect(await row(name)).toMatchObject({ password_revision: 3, pending_revision: null });
  expect(await asLogin(name, async () => true)).toBe(true);
  expect((await audits(name, "extension.db_login.rotated")).map((e) => e.detail)).toEqual([
    { name, login: extensionLoginName(database, name), revision: 2 },
    { name, login: extensionLoginName(database, name), revision: 3 },
  ]);
});

it("refuses a forged row: no redirected login, no purge without the confirmation", async () => {
  // another extension's marker on the derived role: never adopted, never changed
  const name = "dbr-forged";
  const login = extensionLoginName(database, name);
  await sql`create role ${sql.id(login)} nologin`.execute(raw);
  await sql`comment on role ${sql.id(login)} is ${sql.lit(extensionLoginMarker("elsewhere", name))}`.execute(
    raw,
  );
  await db.insertInto("extension_db_logins").values({ name, desired: "active" }).execute();
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "failed", code: "role_marker" });
  expect(
    (await sql`select rolcanlogin from pg_catalog.pg_roles where rolname = ${login}`.execute(raw))
      .rows,
  ).toEqual([{ rolcanlogin: false }]);
  // desired = purged written directly: no confirmation, nothing dropped
  const target = "dbr-forge-purge";
  await provisioned(target);
  await db
    .updateTable("extension_db_logins")
    .set({ desired: "purged" })
    .where("name", "=", target)
    .execute();
  expect(await reconciler.reconcile(target)).toEqual({
    outcome: "failed",
    code: "purge_unconfirmed",
  });
  // a confirmation row naming an event that is not a super admin's confirmation
  const member = await accountsFor(db).createLocal({
    login: "member",
    displayName: "Member",
    password: PW,
  });
  const event = await asPlatform("forge an audit event", () =>
    db
      .insertInto("audit_events")
      .values({
        actor_account_id: member.id,
        action: EXTENSION_DATA_PURGE_AUDIT,
        target,
        detail: JSON.stringify({ name: target }),
      })
      .returning("id")
      .executeTakeFirstOrThrow(),
  );
  const generation = (await row(target))?.generation ?? 0;
  await db
    .insertInto("extension_data_purges")
    .values({ name: target, generation, requested_by: member.id, audit_id: event.id })
    .execute();
  expect(await reconciler.reconcile(target)).toEqual({
    outcome: "failed",
    code: "purge_unconfirmed",
  });
  expect(await roleExists(target)).toBe(true);
  expect(await schemaExists(target)).toBe(true);
});

it("purges only with the super admin's confirmation, after the owed handoff rows settle", async () => {
  await expect(logins.requestPurge(GATED, adminId)).rejects.toMatchObject({
    code: "extension.purge_blocked",
    details: [{ reason: "declared" }],
  });
  const name = "dbr-purge";
  await provisioned(name);
  await asLogin(name, (pool) =>
    sql`insert into ${sql.table(handoffTable(name))} (id, envelope)
      values (pg_catalog.gen_random_uuid(), '{}')`.execute(pool),
  );
  const { generation } = await logins.requestPurge(name, adminId);
  expect(await row(name)).toMatchObject({ desired: "purged", generation });
  expect(
    await db
      .selectFrom("extension_data_purges")
      .select(["generation", "requested_by"])
      .where("name", "=", name)
      .executeTakeFirst(),
  ).toEqual({ generation, requested_by: adminId });
  expect(await audits(name, EXTENSION_DATA_PURGE_AUDIT)).toEqual([
    {
      actor_account_id: adminId,
      detail: { name, login: extensionLoginName(database, name), generation },
    },
  ]);
  // owed rows remain: settle first, a new generation later, the confirmation follows it
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "settling" });
  expect(await row(name)).toMatchObject({
    generation: generation + 1,
    error_code: "purge_settling",
  });
  expect(
    await db
      .selectFrom("extension_data_purges")
      .select("generation")
      .where("name", "=", name)
      .executeTakeFirst(),
  ).toEqual({ generation: generation + 1 });
  const delayed = (await owed(name)).find(
    (o) => o.job_id === extensionDbReconcileJobId(name, generation + 1),
  );
  expect(delayed?.run_at?.getTime()).toBeGreaterThan(Date.now());
  expect(await schemaExists(name)).toBe(true);
  await sql`delete from ${sql.table(handoffTable(name))}`.execute(raw);
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "purged" });
  expect(await row(name)).toBeUndefined();
  expect(
    await db.selectFrom("extension_data_purges").select("name").where("name", "=", name).execute(),
  ).toEqual([]);
  expect(await roleExists(name)).toBe(false);
  expect(await schemaExists(name)).toBe(false);
  expect(
    await db
      .selectFrom("extension_handoff_tables")
      .select("schema_name")
      .where("schema_name", "=", pluginSchemaName(name))
      .execute(),
  ).toEqual([]);
  expect((await audits(name, "extension.db_login.purged")).map((e) => e.detail)).toEqual([
    { name, login: extensionLoginName(database, name) },
  ]);
});

it("drops the purge confirmation when the desired state leaves purged", async () => {
  const name = "dbr-leave";
  await logins.requestPurge(name, adminId);
  expect(
    await db.selectFrom("extension_data_purges").select("name").where("name", "=", name).execute(),
  ).toEqual([{ name }]);
  const [event] = await db
    .selectFrom("audit_events")
    .select("id")
    .where("action", "=", EXTENSION_DATA_PURGE_AUDIT)
    .where("target", "=", name)
    .execute();
  const confirmed = (await row(name))?.generation ?? 0;
  await desire(name, "active");
  expect(await row(name)).toMatchObject({ desired: "active", state: "pending" });
  expect(
    await db.selectFrom("extension_data_purges").select("name").where("name", "=", name).execute(),
  ).toEqual([]);
  // the old genuine confirmation reused by a forged row and desired = purged written directly:
  // it confirmed an earlier generation than the one that set purged now, so nothing is purged
  await db
    .updateTable("extension_db_logins")
    .set({ desired: "purged" })
    .where("name", "=", name)
    .execute();
  await db
    .insertInto("extension_data_purges")
    .values({
      name,
      generation: (await row(name))?.generation ?? 0,
      confirmed_generation: confirmed,
      requested_by: adminId,
      audit_id: event?.id ?? "0",
    })
    .execute();
  expect(await reconciler.reconcile(name)).toEqual({
    outcome: "failed",
    code: "purge_unconfirmed",
  });
});

it("rotates the login when a purge is cancelled", async () => {
  const name = "dbr-cancel";
  await provisioned(name);
  await logins.requestPurge(name, adminId);
  await desire(name, "active");
  expect(await row(name)).toMatchObject({
    desired: "active",
    state: "pending",
    password_revision: 1,
    pending_revision: 2,
  });
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
  expect(await row(name)).toMatchObject({ password_revision: 2, pending_revision: null });
  expect(await asLogin(name, async () => true)).toBe(true);
});

it("still purges after the sweep moved a pending purge to a new generation", async () => {
  const name = "dbr-swept-purge";
  await provisioned(name);
  const { generation } = await logins.requestPurge(name, adminId);
  // its job was lost: overdue, so the sweep gives it a new generation and id
  await db
    .updateTable("extension_db_logins")
    .set({ updated_at: sql<Date>`now() - interval '2 hours'` })
    .where("name", "=", name)
    .execute();
  expect(k.app.get(LockedIntervalScheduler).names()).not.toContain(EXTENSION_DB_LOGIN_SWEEP_JOB);
  expect(await k.app.get(ExtensionDbLoginSweep).oweOverdue()).toContain(name);
  expect(await row(name)).toMatchObject({ generation: generation + 1 });
  expect(
    await db
      .selectFrom("extension_data_purges")
      .select(["generation", "confirmed_generation"])
      .where("name", "=", name)
      .executeTakeFirst(),
  ).toEqual({ generation: generation + 1, confirmed_generation: generation });
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "purged" });
  expect(await row(name)).toBeUndefined();
  expect(await roleExists(name)).toBe(false);
});

it("records a retryable outcome as failed on the job's last attempt, and only then", async () => {
  const name = "dbr-exhaust";
  await desire(name, "active");
  const generation = (await row(name))?.generation ?? 0;
  // the provisioner cannot log in: a plain (retryable) error
  await sql`alter role ${sql.id(provisioner())} nologin`.execute(raw);
  try {
    await expect(reconciler.reconcile(name)).rejects.toThrow();
    expect(await row(name)).toMatchObject({ state: "pending", reconciled_generation: 0 });
    expect(await reconciler.reconcile(name, { lastAttempt: true })).toEqual({
      outcome: "failed",
      code: "reconcile_exhausted",
    });
    expect(await row(name)).toMatchObject({
      state: "failed",
      error_code: "reconcile_exhausted",
      reconciled_generation: generation,
    });
  } finally {
    await sql`alter role ${sql.id(provisioner())} login`.execute(raw);
  }
  await logins.retry(name, adminId);
  expect(await reconciler.reconcile(name)).toEqual({ outcome: "ready" });
});

it("records nothing once the reconcile's lock was lost", async () => {
  const name = "dbr-lost";
  await desire(name, "active");
  const locks = reconciler.lockService;
  const run = vi
    .spyOn(locks, "run")
    .mockImplementationOnce(async (_key, _opts, fn) =>
      fn({ lost: AbortSignal.abort() } as Parameters<typeof fn>[0]),
    );
  try {
    await expect(reconciler.reconcile(name)).rejects.toThrow(/lock was lost/);
  } finally {
    run.mockRestore();
  }
  expect(await row(name)).toMatchObject({
    state: "pending",
    reconciled_generation: 0,
    pending_revision: null,
  });
});

it("owes an overdue reconcile again (the sweep)", async () => {
  const name = "dbr-overdue";
  await desire(name, "active");
  await db.deleteFrom("outbox").where(sql<boolean>`data->>'name' = ${name}`).execute();
  const sweep = k.app.get(ExtensionDbLoginSweep);
  expect(await sweep.oweOverdue()).not.toContain(name);
  await db
    .updateTable("extension_db_logins")
    .set({ updated_at: sql<Date>`now() - interval '1 hour'` })
    .where("name", "=", name)
    .execute();
  expect(await sweep.oweOverdue()).toContain(name);
  // a new generation like a retry: the id is never reused
  expect(await row(name)).toMatchObject({ generation: 2, desired_generation: 1 });
  expect((await owed(name)).map((o) => o.job_id)).toEqual([extensionDbReconcileJobId(name, 2)]);
  // once owed again it waits another bound
  expect(await sweep.oweOverdue()).not.toContain(name);
});

it("raises no handoff fault for a login that is not ready, and clears a stale one", async () => {
  const name = "dbr-unready";
  await desire(name, "active");
  // a fault left from when it was ready
  await db
    .insertInto("extension_handoff_tables")
    .values({ schema_name: pluginSchemaName(name), missing: true })
    .execute();
  const generation = (await row(name))?.generation;
  await k.app.get(ExtensionEffectRelay).relayOnce();
  expect(
    await db
      .selectFrom("extension_handoff_tables")
      .select("missing")
      .where("schema_name", "=", pluginSchemaName(name))
      .executeTakeFirst(),
  ).toEqual({ missing: false });
  expect((await row(name))?.generation).toBe(generation);
});
