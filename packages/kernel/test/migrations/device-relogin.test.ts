import { randomUUID } from "node:crypto";
import { prepareRlsTestDb, startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { AccountDeviceCleanup } from "../../src/erasure/device-cleanup.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { handlesFor } from "../helpers/identity.js";
import { migrateThrough } from "./migrate-through.js";

const file = "0287_device_relogin.sql";
const current = { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR };
const hex = (n: number) => n.toString(16).padStart(64, "0");
const check = { code: "23514" };
const unique = { code: "23505" };
const fk = { code: "23503" };
const denied = { code: "42501" };

type Db = ReturnType<typeof createDb>;
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: Db;
let runtime: Db;
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, current);
  db = createDb(pg.url, 3);
  const config = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
  );
  runtime = createDb(config.url, 3);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One'),('two','two','Two')`.execute(
    db,
  );
});
afterAll(async () => {
  await runtime?.destroy();
  await db?.destroy();
  await pg?.stop();
});

/** Everything the catalog and the table shape depend on, in a stable order. */
async function schemaOf(target: Db) {
  const rows = async (query: ReturnType<typeof sql>) => (await query.execute(target)).rows;
  return {
    journal: await rows(sql`SELECT name FROM capybara._migrations ORDER BY name`),
    columns: await rows(sql`SELECT table_name, column_name, data_type, is_nullable, column_default
      FROM information_schema.columns WHERE table_schema = 'capybara'
      ORDER BY table_name, ordinal_position`),
    constraints: await rows(sql`SELECT c.relname, k.conname, pg_get_constraintdef(k.oid) AS def
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
      WHERE c.relnamespace = 'capybara'::regnamespace ORDER BY c.relname, k.conname`),
    indexes: await rows(sql`SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'capybara' ORDER BY tablename, indexname`),
    policies: await rows(sql`SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies
      WHERE schemaname = 'capybara' ORDER BY tablename, policyname`),
    rls: await rows(sql`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relnamespace = 'capybara'::regnamespace AND relkind = 'r' ORDER BY relname`),
  };
}

it("accepts exactly the reviewed combined PG17 catalog", async () => {
  const fresh = await startTestPostgres();
  const upgraded = await startTestPostgres();
  const freshDb = createDb(fresh.url, 1);
  const upgradedDb = createDb(upgraded.url, 1);
  try {
    expect((await migrate(fresh.url, current)).applied).toContain(file);
    await migrateThrough(upgraded.url, "0286");
    // the upgrade applies this migration first, then any later one
    expect((await migrate(upgraded.url, current)).applied[0]).toBe(file);
    expect((await migrate(upgraded.url, current)).applied).toEqual([]);
    expect((await migrate(fresh.url, current)).applied).toEqual([]);
    expect(await schemaOf(upgradedDb)).toEqual(await schemaOf(freshDb));
    expect(await orgCatalogDrift(kernelDb(upgradedDb))).toBeUndefined();
    expect(await orgCatalogDrift(kernelDb(freshDb))).toBeUndefined();
  } finally {
    await upgradedDb.destroy();
    await freshDb.destroy();
    await upgraded.stop();
    await fresh.stop();
  }
});

it("enforces decision shape and org isolation", async () => {
  const pending = (n: number | string, org = "one", code: number | string = Number(n) + 1000) =>
    sql`INSERT INTO capybara.device_relogin
      (candidate_hash, code_hash, org_id, device_id, predecessor_id, outcome, account_id,
       session_id, provider, machine, expires_at)
      VALUES (${typeof n === "string" ? n : hex(n)}, ${typeof code === "string" ? code : hex(code)}, ${org}, 'd1', ${randomUUID()}, 'pending', 'a', 's',
        'device-docker', '{"host":"m"}', now() + interval '1 hour')`;
  await pending(1).execute(db);
  await pending(2, "two").execute(db);

  // duplicate hashes
  await expect(pending(1, "one", 5000).execute(db)).rejects.toMatchObject(unique);
  await expect(pending(5001, "one", 1001).execute(db)).rejects.toMatchObject(unique);

  // hash format and the org foreign key
  await expect(pending("ABC", "one", 5002).execute(db)).rejects.toMatchObject(check);
  await expect(pending(5003, "one", "abc").execute(db)).rejects.toMatchObject(check);
  await expect(pending(5004, "missing", 5005).execute(db)).rejects.toMatchObject(fk);

  // partial approvals: all five fields while pending, none afterwards
  for (const column of ["account_id", "session_id", "provider", "machine", "expires_at"]) {
    await expect(
      sql`UPDATE capybara.device_relogin SET ${sql.id(column)} = NULL
        WHERE candidate_hash = ${hex(1)}`.execute(db),
    ).rejects.toMatchObject(check);
  }
  await expect(
    sql`UPDATE capybara.device_relogin SET outcome = 'cancelled' WHERE candidate_hash = ${hex(1)}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  await expect(
    sql`UPDATE capybara.device_relogin SET outcome = 'cancelled', account_id = NULL, session_id = NULL,
      provider = NULL, machine = NULL WHERE candidate_hash = ${hex(1)}`.execute(db),
  ).rejects.toMatchObject(check);

  // successors: exactly when committed, never the predecessor
  await expect(
    sql`UPDATE capybara.device_relogin SET successor_id = ${randomUUID()}
      WHERE candidate_hash = ${hex(1)}`.execute(db),
  ).rejects.toMatchObject(check);
  await expect(
    sql`UPDATE capybara.device_relogin SET outcome = 'cancelled', account_id = NULL, session_id = NULL,
      provider = NULL, machine = NULL, expires_at = NULL, successor_id = predecessor_id
      WHERE candidate_hash = ${hex(1)}`.execute(db),
  ).rejects.toMatchObject(check);
  await expect(
    sql`UPDATE capybara.device_relogin SET outcome = 'committed', account_id = NULL, session_id = NULL,
      provider = NULL, machine = NULL, expires_at = NULL WHERE candidate_hash = ${hex(1)}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  await expect(
    sql`UPDATE capybara.device_relogin SET outcome = 'bogus' WHERE candidate_hash = ${hex(1)}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  // valid transitions are accepted
  await sql`UPDATE capybara.device_relogin SET outcome = 'committed', successor_id = ${randomUUID()},
    account_id = NULL, session_id = NULL, provider = NULL, machine = NULL, expires_at = NULL
    WHERE candidate_hash = ${hex(1)}`.execute(db);

  // flags, policy and indexes
  expect(
    (
      await sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE oid = 'capybara.device_relogin'::regclass`.execute(db)
    ).rows,
  ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  expect(
    (
      await sql`SELECT policyname, cmd, qual, with_check FROM pg_policies
        WHERE schemaname = 'capybara' AND tablename = 'device_relogin'`.execute(db)
    ).rows,
  ).toEqual([
    {
      policyname: "org_scope",
      cmd: "ALL",
      qual: "capybara.rls_admits(org_id)",
      with_check: "capybara.rls_admits(org_id)",
    },
  ]);
  expect(
    (
      await sql<{
        indexname: string;
      }>`SELECT indexname FROM pg_indexes WHERE schemaname = 'capybara' AND tablename = 'device_relogin'
        ORDER BY indexname`.execute(db)
    ).rows.map((r) => r.indexname),
  ).toEqual([
    "device_relogin_account_idx",
    "device_relogin_code_hash_key",
    "device_relogin_device_id_idx",
    "device_relogin_device_idx",
    "device_relogin_pkey",
    "device_relogin_predecessor_idx",
    "device_relogin_session_idx",
    "device_relogin_successor_idx",
  ]);

  // reads and writes under enforcement see only the scoped org
  const scoped = async <T>(scope: string, org: string, body: (tx: Db) => Promise<T>) => {
    let result: T | undefined;
    await runtime.transaction().execute(async (tx) => {
      await sql`SELECT set_config('capybara.rls','enforce',true),
        set_config('capybara.scope',${scope},true), set_config('capybara.org_id',${org},true)`.execute(
        tx,
      );
      result = await body(tx as unknown as Db);
    });
    return result as T;
  };
  const visible = (tx: Db) =>
    sql<{ org_id: string }>`SELECT org_id FROM capybara.device_relogin ORDER BY org_id`
      .execute(tx)
      .then((r) => r.rows.map((x) => x.org_id));
  expect(await scoped("org", "one", visible)).toEqual(["one"]);
  expect(await scoped("org", "two", visible)).toEqual(["two"]);
  expect(await scoped("", "", visible)).toEqual([]);
  expect(await scoped("platform", "", visible)).toEqual(["one", "two"]);
  await expect(scoped("org", "two", (tx) => pending(10, "one").execute(tx))).rejects.toMatchObject(
    denied,
  );
  expect(
    await scoped("org", "two", async (tx) => {
      const updated = await sql`UPDATE capybara.device_relogin SET device_id = 'x'
        WHERE org_id = 'one'`.execute(tx);
      const removed = await sql`DELETE FROM capybara.device_relogin WHERE org_id = 'one'`.execute(
        tx,
      );
      return [updated.numAffectedRows, removed.numAffectedRows];
    }),
  ).toEqual([0n, 0n]);
  await scoped("org", "two", (tx) => pending(11, "two").execute(tx));
  expect(await scoped("platform", "", visible)).toEqual(["one", "two", "two"]);
});

it("blocks parent removal in account device cleanup while a decision names the device", async () => {
  const owner = randomUUID();
  const device = randomUUID();
  await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested)
    VALUES (${owner},'Owner','disabled',true)`.execute(db);
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,deleted_at,files_destroyed_at)
    VALUES (${device},'one','personal',${owner},now(),now())`.execute(db);
  await sql`INSERT INTO capybara.device_relogin(candidate_hash,code_hash,org_id,device_id,predecessor_id,outcome)
    VALUES (${hex(9001)},${hex(9002)},'one',${device},${randomUUID()},'cancelled')`.execute(db);
  const h = handlesFor(db);
  const cleanup = new AccountDeviceCleanup(h.db, h.txHost, {
    retireForErasure: async () => {},
    oweErasureVerification: async () => undefined,
    eraseHistoricalMachine: async () => false,
    revokeOrgMachine: async () => false,
  });
  const batch = () => withOrgScope("one", () => h.txHost.run(() => cleanup.batch("one", owner)));
  expect(await batch()).toMatchObject({ blocked: "device_relogin" });
  expect(
    (await sql`SELECT 1 FROM capybara.devices WHERE id = ${device}`.execute(db)).rows,
  ).toHaveLength(1);
  await sql`DELETE FROM capybara.device_relogin WHERE device_id = ${device}`.execute(db);
  expect(await batch()).not.toMatchObject({ blocked: "device_relogin" });
});
