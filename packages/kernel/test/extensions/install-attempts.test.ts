import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { ExtensionDbIdentity } from "../../src/db/extension-db.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  admittedApprovalCovers,
  confirmInstallPredecessor,
  mayPrewarmInstall,
} from "../../src/extensions/approved-permissions.js";
import { CUTOVER_PROTOCOL, InstallAttempts } from "../../src/extensions/install-attempts.js";
import { ReplicaIsolationStore } from "../../src/extensions/isolated/status.js";
import { PluginInstallLock } from "../../src/extensions/locks.js";
import { ensureMigrated } from "../../src/extensions/migrate-lock.js";
import { buildPermissionSet } from "../../src/extensions/permission-set.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles, NO_OUTBOX } from "../helpers/database.js";
import { prepareHostTestDb, testExtensionIdentity } from "../helpers/extensions.js";
import { reviewedMigrationDir } from "../helpers/reviewed-migrations.js";

let postgres: TestContainer;
let raw: ReturnType<typeof createDb>;
let handles: ReturnType<typeof databaseHandles>;
let store: InstallAttempts;
let identity: ExtensionDbIdentity;
const plugin = "cutover";
const a = "a".repeat(64);
const b = "b".repeat(64);
const permissions = buildPermissionSet({ provides: [], tables: [], config: { deployment: [] } });
const candidate = {
  plugin,
  sha256: b,
  previousSha: a,
  targetGeneration: 1,
  reviewHash: "target",
  configHash: "cfg",
  drainSeconds: 30,
  permissions,
};
const peers = ["first", "second"].map((replicaId) => ({
  replicaId,
  incarnation: randomUUID(),
  targetsHash: "ready",
}));

beforeAll(async () => {
  postgres = await startTestPostgres();
  await prepareHostTestDb(postgres.url, [plugin]);
  raw = createDb(postgres.url, 5);
  identity = testExtensionIdentity(raw, postgres.url);
  handles = databaseHandles(raw, createLogger("error"));
  store = new InstallAttempts(
    handles.db,
    handles.txHost,
    new PluginInstallLock(handles.xactLock, handles.txHost),
    {
      prepareForCutover: async (revision) => {
        const grant = await new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX).live(
          revision,
        );
        if (!grant) throw new Error("Missing own grant");
        return { status: "prepared" as const, continued: false as const, grant };
      },
    },
    new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX),
  );
});
/** The extension's own login, which runs its migrations. */
const migrationLogin = () => identity.resolve(plugin);

afterAll(async () => {
  await raw?.destroy();
  await postgres?.stop();
});

it("binds migration, warm-only authority and the freeze to one reviewed attempt and both incarnations", async () => {
  const baseline = await sql<{
    value: string;
  }>`select current_setting('transaction_timeout') as value`.execute(handles.db.db);
  expect(baseline.rows[0]?.value).toBe("0");
  const db = kernelDb(raw);
  const grants = new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX);
  const target = { plugin, version: "2", sha512: b + b };
  const old = { plugin, version: "1", sha512: a + a };
  const approve = (revision: typeof old, reviewHash: string) =>
    grants.record({
      revision,
      reviewHash,
      source: "operator_cli",
      publisher: { evidence: "none" },
      approvedBy: null,
      purposes: [],
      approvalScope: revision === target ? { mode: "named", orgs: ["allowed"] } : { mode: "all" },
    });
  const current = () =>
    db
      .selectFrom("extension_installs")
      .selectAll()
      .where("name", "=", plugin)
      .executeTakeFirstOrThrow();
  const prepare = async () => {
    const row = await current();
    return handles.txHost.run(() =>
      store.prepare({ ...candidate, installGeneration: row.install_generation }),
    );
  };
  await db
    .insertInto("orgs")
    .values(["allowed", "excluded"].map((id) => ({ id, name: id, slug: id })))
    .execute();
  await asPlatform("fixture enables both orgs", async () => {
    for (const org of ["allowed", "excluded"])
      await db
        .insertInto("component_org_switches")
        .values({ org_id: org, kind: "extension", component_id: plugin, enabled: true })
        .execute();
  });
  for (const revision of [old, target])
    await db
      .insertInto("extension_packages")
      .values({
        name: plugin,
        package_name: "@acme/cutover",
        sha256: revision.sha512.slice(0, 64),
        sha512: revision.sha512,
        version: revision.version,
        size: 1,
        section: "{}",
        blob_store: "pg",
        source: "file",
        source_ref: "fixture",
      })
      .execute();
  await db
    .insertInto("extension_installs")
    .values({
      name: plugin,
      sha256: a,
      version: "1",
      source: "file",
      desired_state: "enabled",
      migrated_sha: a,
    })
    .execute();
  await approve(old, "previous");
  await grants.promote(old);
  await grants.setCandidate(plugin, target);
  await expect(prepare()).rejects.toThrow(/Review the exact target/);
  await approve(target, "target");
  const [first, second] = peers;
  if (!first || !second) throw new Error("Two participants required");
  for (const peer of peers)
    await db
      .insertInto("extension_replica_isolation")
      .values({
        replica_id: peer.replicaId,
        state: "available",
        cutover_incarnation: peer.incarnation,
        cutover_protocol: CUTOVER_PROTOCOL,
        cutover_reported_at: sql<Date>`now()`,
      })
      .execute();
  const permit = await prepare();
  await expect
    .soft(
      db
        .updateTable("extension_install_attempts")
        .set({ drain_seconds: 601 })
        .where("id", "=", permit.attemptId)
        .execute(),
    )
    .rejects.toThrow(/check constraint/);
  const dir = await mkdtemp(join(tmpdir(), "overlap-"));
  try {
    for (const statement of [
      "CREATE INDEX IF NOT EXISTS ix ON t USING gin (value)",
      "CREATE INDEX IF NOT EXISTS ix ON t (lower(value))",
      "ALTER TABLE t ADD COLUMN x text DEFAULT $$hidden$$",
      "ALTER TABLE t ADD COLUMN x text DEFAULT E'\\n'",
      "ALTER TABLE t ADD COLUMN x int /* comment */ , /* nested /* x */ */ DROP COLUMN y",
      "CREATE TABLE IF NOT EXISTS safe (id int); /* harmless */ UPDATE t SET value=1",
      "DROP INDEX IF EXISTS ix",
      "DROP VIEW IF EXISTS v",
      "DROP FUNCTION IF EXISTS f()",
      "ALTER TABLE t ALTER COLUMN value SET NOT NULL",
      "ALTER TABLE t ADD CONSTRAINT positive CHECK (value>0)",
      "CREATE OR REPLACE VIEW v AS SELECT 1",
      "UPDATE t SET value=0",
      "ALTER TABLE t ADD COLUMN x text NOT NULL",
      "ALTER TABLE t ADD COLUMN x text, DROP COLUMN y",
      "CREATE UNIQUE INDEX IF NOT EXISTS ix ON t (value)",
      "CREATE TABLE IF NOT EXISTS t AS SELECT 1",
      "ALTER TABLE t ADD COLUMN IF NOT EXISTS x text DEFAULT dangerous()",
      "DO $$ BEGIN NULL; END $$",
      "DROP TABLE IF EXISTS obsolete",
    ]) {
      await writeFile(
        join(dir, "0001_contract.sql"),
        "-- capybara:allow-destructive fixture\n" + statement + ";",
      );
      await expect
        .soft(
          ensureMigrated(
            {
              db,
              dbUrl: postgres.url,
              extensionDb: migrationLogin,
              bus: { publish: async () => {} },
            },
            plugin,
            b,
            await reviewedMigrationDir(dir),
            permit,
          ),
          statement,
        )
        .rejects.toThrow(/expand-only/);
    }
    await writeFile(
      join(dir, "0001_contract.sql"),
      `
      CREATE TABLE IF NOT EXISTS example (id bigint PRIMARY KEY, val text);
      CREATE INDEX IF NOT EXISTS ix ON example (val);
      ALTER TABLE example ADD COLUMN IF NOT EXISTS note text;
      ALTER TABLE example ADD COLUMN active boolean NOT NULL DEFAULT true;
    `,
    );
    await migrate(postgres.url, { schema: "plugin_cutover_expand", dir }, { expandOnly: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const migrateTarget = () =>
    ensureMigrated(
      {
        db,
        dbUrl: postgres.url,
        extensionDb: migrationLogin,
        bus: {
          publish: async () => {
            throw new Error("No live migration hint");
          },
        },
      },
      plugin,
      b,
      undefined,
      permit,
    );
  expect(await mayPrewarmInstall(db, permit)).toBe(false);
  expect(await migrateTarget()).toBe("migrated");
  expect(await current()).toMatchObject({
    sha256: a,
    migrated_sha: a,
    approved_sha512: old.sha512,
  });
  expect(await mayPrewarmInstall(db, permit)).toBe(true);
  expect(await mayPrewarmInstall(db, { ...permit, configHash: "stale" })).toBe(false);
  await expect
    .soft(withOrgScope("excluded", () => mayPrewarmInstall(db, permit, "allowed")))
    .rejects.toThrow(/org scope/);
  expect(await withOrgScope("allowed", () => mayPrewarmInstall(db, permit, "allowed"))).toBe(true);
  expect(await withOrgScope("excluded", () => mayPrewarmInstall(db, permit, "excluded"))).toBe(
    false,
  );
  expect(
    await admittedApprovalCovers(db, { plugin, installedSha: b, orgId: undefined }, permissions),
  ).toBe(false);
  expect(await store.acknowledge(permit, first, "warming")).toBe(true);
  expect(await store.freeze(permit)).toBe(false);
  expect(await store.acknowledge(permit, { ...second, incarnation: randomUUID() }, "warming")).toBe(
    false,
  );
  expect(await store.acknowledge(permit, second, "warming")).toBe(true);
  expect(await store.freeze(permit)).toBe(true);
  const publishable = () => handles.txHost.run(() => store.barrier(permit, "freezing"));
  expect(await publishable()).toBe(false);
  expect(await store.acknowledge(permit, { ...second, targetsHash: "changed" }, "freezing")).toBe(
    false,
  );
  for (const peer of peers) expect(await store.acknowledge(permit, peer, "freezing")).toBe(true);
  expect(await publishable()).toBe(true);
  await db
    .insertInto("extension_replica_status")
    .values({
      replica_id: "legacy",
      plugin,
      version: "1",
      sha256: a,
      source: "install",
      state: "loaded",
      reason: null,
      detail: null,
      serving_sha256: a,
      serving_sha512: old.sha512,
      http_replica_id: null,
      heartbeat_at: sql<Date>`now()`,
    })
    .execute();
  expect.soft(await publishable(), "serving without isolation heartbeat").toBe(false);
  await db.deleteFrom("extension_replica_status").where("replica_id", "=", "legacy").execute();
  await db
    .insertInto("extension_replica_isolation")
    .values({
      replica_id: "joining",
      state: "available",
      cutover_incarnation: randomUUID(),
      cutover_protocol: CUTOVER_PROTOCOL,
      cutover_reported_at: sql<Date>`now()`,
    })
    .execute();
  expect.soft(await publishable(), "joining replica").toBe(false);
  const heartbeat = (time: ReturnType<typeof sql<Date>>) =>
    db
      .updateTable("extension_replica_isolation")
      .set({ heartbeat_at: time, cutover_reported_at: time })
      .where("replica_id", "=", second.replicaId)
      .execute();
  await heartbeat(sql<Date>`now()-interval '1 day'`);
  expect.soft(await publishable(), "replacement with same member count").toBe(false);
  await db.deleteFrom("extension_replica_isolation").where("replica_id", "=", "joining").execute();
  expect.soft(await publishable(), "departed replica").toBe(false);
  await heartbeat(sql<Date>`now()`);
  await db
    .updateTable("extension_install_participants")
    .set({ frozen_at: sql<Date>`clock_timestamp()-interval '6 seconds'` })
    .where("attempt_id", "=", permit.attemptId)
    .where("replica_id", "=", first.replicaId)
    .execute();
  expect.soft(await publishable(), "stale freeze receipt").toBe(false);
  expect(await store.acknowledge(permit, first, "freezing")).toBe(true);
  expect(await publishable()).toBe(true);

  // Expire the attempt between the initial check and the receipt read in this transaction.
  const membership = store as unknown as {
    live(plugin: string): Promise<{ id: string; incarnation: string | null }[]>;
  };
  const live = membership.live.bind(store);
  const spy = vi.spyOn(membership, "live").mockImplementationOnce(async (name) => {
    const members = await live(name);
    await handles.db.db
      .updateTable("extension_install_attempts")
      .set({ expires_at: sql<Date>`clock_timestamp()` })
      .where("id", "=", permit.attemptId)
      .execute();
    return members;
  });
  expect.soft(await publishable(), "expired while checking receipts").toBe(false);
  spy.mockRestore();
  // The catalog transaction rolled back. No successful warm or freeze ever publishes B.
  await store.abort(plugin, permit.attemptId, {
    reason: "epoch_changed",
    step: "stage",
    replicaId: "masked",
  });
  expect(await store.phase(permit.attemptId)).toBe("aborted");
  await store.abort(plugin, permit.attemptId);
  expect(await store.abortError(permit)).toMatchObject({ details: [{ reason: "freeze_budget" }] });
  const late = await db
    .selectFrom("audit_events")
    .select("detail")
    .where("action", "=", "extension.cutover_blocked")
    .where("target", "=", permit.attemptId)
    .execute();
  expect(late).toEqual([
    {
      detail: expect.objectContaining({
        reason: "freeze_budget",
        cause: "epoch_changed",
        step: "stage",
        replicaId: "masked",
      }),
    },
  ]);
  expect(await publishable()).toBe(false);
  expect(await migrateTarget()).toBe("busy");
  expect(await current()).toMatchObject({ sha256: a, migrated_sha: a });
  const passive = await prepare();
  await db
    .updateTable("extension_install_attempts")
    .where("id", "=", passive.attemptId)
    .set({ expires_at: sql<Date>`clock_timestamp()` })
    .execute();
  expect(await store.phase(passive.attemptId)).toBe("aborted");
  expect(await store.abortError(passive)).toMatchObject({ details: [{ reason: "timeout" }] });
  const retry = await prepare();
  await db
    .updateTable("extension_installs")
    .set({ sha256: b })
    .where("name", "=", plugin)
    .execute();
  await db
    .updateTable("extension_installs")
    .set({ sha256: a })
    .where("name", "=", plugin)
    .execute();
  expect(
    await ensureMigrated(
      { db, dbUrl: postgres.url, extensionDb: migrationLogin, bus: { publish: async () => {} } },
      plugin,
      b,
      undefined,
      retry,
    ),
  ).toBe("busy");
  await store.abort(plugin, retry.attemptId);
  expect(await store.abortError(retry)).toMatchObject({ details: [{ reason: "cancelled" }] });
  const unrecorded = { ...retry, attemptId: randomUUID() };
  const unknown = await prepare();
  for (const state of ["failing", "not_configured"] as const) {
    await db
      .updateTable("extension_replica_isolation")
      .set({ state, failed_check: state === "failing" ? "image" : null })
      .where("replica_id", "=", second.replicaId)
      .execute();
    expect(await store.blockers(plugin)).toContainEqual({
      replicaId: second.replicaId,
      reason: state,
    });
    // A later replica failure cannot explain an unrelated, already aborted attempt.
    expect(await store.abortError(unrecorded)).toMatchObject({
      status: 409,
      code: "extension.cutover_blocked",
      details: [{ reason: "unknown" }],
    });
  }
  await db
    .updateTable("extension_replica_isolation")
    .set({ state: "available" })
    .where("replica_id", "=", second.replicaId)
    .execute();
  await db
    .updateTable("extension_replica_isolation")
    .set({ heartbeat_at: sql<Date>`clock_timestamp()` })
    .where("replica_id", "=", second.replicaId)
    .execute();
  expect(
    await ensureMigrated(
      { db, dbUrl: postgres.url, extensionDb: migrationLogin, bus: { publish: async () => {} } },
      plugin,
      b,
      undefined,
      unknown,
    ),
  ).toBe("migrated");
  expect(await store.blockers(plugin)).toContainEqual({
    replicaId: second.replicaId,
    reason: "unknown_protocol",
  });
  expect(await store.acknowledge(unknown, first, "warming")).toBe(true);
  expect(await store.acknowledge(unknown, second, "warming")).toBe(false);
  expect(await store.freeze(unknown)).toBe(false);
  await db
    .updateTable("extension_install_attempts")
    .set({ expires_at: sql<Date>`now()` })
    .where("id", "=", unknown.attemptId)
    .execute();
  expect(await mayPrewarmInstall(db, unknown)).toBe(false);
  expect(await current()).toMatchObject({ sha256: a });
  const predecessor = {
    plugin,
    attemptId: unknown.attemptId,
    sha256: a,
    generation: 1,
    permissions,
  };
  expect(await confirmInstallPredecessor(db, predecessor)).toBe(false);

  // Fixture only. Model the committed snapshot an already dispatched A call may confirm.
  await db
    .updateTable("extension_replica_isolation")
    .set({ heartbeat_at: sql<Date>`now()`, cutover_reported_at: sql<Date>`now()` })
    .execute();
  const leaving = new ReplicaIsolationStore(handles.db, {
    get: () => ({ extensionHost: { isolation: {} }, http: {} }),
  } as never);
  await leaving.write("leaving", {
    probe: { at: new Date(), result: { ok: true } },
    placement: [],
  });
  const next = await prepare();
  // A later preparation may be the first observer of an abandoned, expired attempt.
  expect(await store.abortError(unknown)).toMatchObject({ details: [{ reason: "timeout" }] });
  const expiry = await db
    .selectFrom("audit_events")
    .select("detail")
    .where("target", "=", unknown.attemptId)
    .where("action", "=", "extension.cutover_blocked")
    .execute();
  expect(expiry).toEqual([
    {
      detail: expect.objectContaining({
        phase: "warming",
        reason: "timeout",
        participants: 2,
        pendingReceipts: 1,
      }),
    },
  ]);
  const participant = () =>
    db
      .selectFrom("extension_install_participants")
      .select("incarnation")
      .where("attempt_id", "=", next.attemptId)
      .where("replica_id", "=", "leaving")
      .executeTakeFirst();
  expect(await participant()).toMatchObject({ incarnation: leaving.incarnation });
  const replacement = new ReplicaIsolationStore(handles.db, {
    get: () => ({ extensionHost: { isolation: {} }, http: {} }),
  } as never);
  await replacement.write("leaving", {
    probe: { at: new Date(), result: { ok: true } },
    placement: [],
  });
  await replacement.remove("leaving");
  // A replacement exiting must not delete a receipt for the previous incarnation.
  expect(await participant()).toMatchObject({ incarnation: leaving.incarnation });
  await replacement.write("leaving", {
    probe: { at: new Date(), result: { ok: true } },
    placement: [],
  });
  await db
    .updateTable("extension_install_participants")
    .set({ incarnation: replacement.incarnation })
    .where("attempt_id", "=", next.attemptId)
    .where("replica_id", "=", "leaving")
    .execute();
  await leaving.remove("leaving");
  expect(await participant()).toMatchObject({ incarnation: replacement.incarnation });
  await replacement.remove("leaving");
  expect(await participant()).toBeUndefined();
  expect(
    await ensureMigrated(
      { db, dbUrl: postgres.url, extensionDb: migrationLogin, bus: { publish: async () => {} } },
      plugin,
      b,
      undefined,
      next,
    ),
  ).toBe("migrated");
  for (const peer of peers) expect(await store.acknowledge(next, peer, "warming")).toBe(true);
  expect(await store.freeze(next)).toBe(true);
  for (const peer of peers) expect(await store.acknowledge(next, peer, "freezing")).toBe(true);
  const publish = (finish: () => Promise<void>) =>
    handles.txHost.run(() => store.publish(next, { publisher: { evidence: "none" } }, finish));
  for (const change of [
    { expires_at: sql<Date>`clock_timestamp()` },
    { phase: "aborted" as const },
  ]) {
    await expect(
      publish(async () => {
        await handles.db.db
          .updateTable("extension_install_attempts")
          .set(change)
          .where("id", "=", next.attemptId)
          .execute();
      }),
    ).rejects.toThrow(/lost its freeze/);
    expect(await current()).toMatchObject({ sha256: a, migrated_sha: a, approved_version: "1" });
  }
  await publish(async () => {
    for (const table of ["extension_replica_isolation", "extension_replica_status"]) {
      await expect(
        raw.transaction().execute(async (trx) => {
          await sql`lock table capybara.${sql.id(table)} in row exclusive mode nowait`.execute(trx);
        }),
      ).rejects.toMatchObject({ code: "55P03" });
    }
    const { rows } = await sql<{
      name: string;
      setting: string;
    }>`select name,setting from pg_settings
      where name in ('lock_timeout','statement_timeout','transaction_timeout')`.execute(
      handles.db.db,
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(Number(row.setting), row.name).toBeGreaterThan(0);
      expect(Number(row.setting), row.name).toBeLessThanOrEqual(5000);
    }
  });
  expect(await current()).toMatchObject({ sha256: b, migrated_sha: b, approved_version: "2" });
  await expect(publish(async () => {})).rejects.toThrow(/barrier/);
  await store.abort(plugin, next.attemptId);
  const original = { ...predecessor, attemptId: next.attemptId };
  const confirm = (orgId: string) =>
    withOrgScope(orgId, () => confirmInstallPredecessor(db, { ...original, orgId }));
  expect(await confirm("allowed")).toBe(true);
  await expect
    .soft(
      withOrgScope("excluded", () =>
        confirmInstallPredecessor(db, { ...original, orgId: "allowed" }),
      ),
    )
    .rejects.toThrow(/org scope/);
  expect
    .soft(await confirmInstallPredecessor(db, { ...original, sha256: b }), "wrong predecessor sha")
    .toBe(false);
  for (const revision of [old, target]) {
    const change = (state: "revoked" | "approved") =>
      db
        .updateTable("extension_revision_grants")
        .set({ state })
        .where("plugin", "=", plugin)
        .where("version", "=", revision.version)
        .execute();
    await change("revoked");
    expect
      .soft(await confirmInstallPredecessor(db, original), `revoked version ${revision.version}`)
      .toBe(false);
    await change("approved");
  }
  // Isolate the enabled predicate from the independently enforced generation fence.
  for (const desired_state of ["disabled", "enabled"] as const) {
    const updated = await db
      .updateTable("extension_installs")
      .set({ desired_state })
      .where("name", "=", plugin)
      .returning("install_generation")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("extension_install_attempts")
      .set({ published_generation: updated.install_generation })
      .where("id", "=", next.attemptId)
      .execute();
    expect
      .soft(await confirmInstallPredecessor(db, original), desired_state)
      .toBe(desired_state === "enabled");
  }
  await expect
    .soft(
      db
        .updateTable("extension_install_attempts")
        .set({ drain_until: sql<Date>`now()+interval '1 day'` })
        .where("id", "=", next.attemptId)
        .execute(),
    )
    .rejects.toThrow(/check constraint/);
  expect(await confirm("excluded")).toBe(false);
  expect(await confirmInstallPredecessor(db, { ...original, generation: 2 })).toBe(false);
  expect(
    await admittedApprovalCovers(db, { plugin, installedSha: a, orgId: undefined }, permissions),
  ).toBe(false);
  expect(await mayPrewarmInstall(db, next)).toBe(false);
  await db
    .updateTable("extension_install_attempts")
    .set({ drain_until: sql<Date>`now()` })
    .where("id", "=", next.attemptId)
    .execute();
  expect(await confirm("allowed")).toBe(false);
});

it("allows staged indexes only on tables created earlier in the pending batch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "staged-index-"));
  const owner = { schema: "plugin_batch", dir };
  const expand = () => migrate(postgres.url, owner, { expandOnly: true });
  const file = (n: number, body: string) => writeFile(join(dir, "000" + n + "_expand.sql"), body);
  try {
    await file(1, "CREATE TABLE IF NOT EXISTS old_table (id int)");
    await expand();
    await file(2, "CREATE INDEX IF NOT EXISTS bad ON old_table (id)");
    await expect.soft(expand()).rejects.toThrow(/expand-only/);
    await file(
      2,
      "CREATE TABLE IF NOT EXISTS old_table (id int); CREATE INDEX IF NOT EXISTS bad ON old_table (id)",
    );
    await expect.soft(expand()).rejects.toThrow(/expand-only/);
    await file(2, 'CREATE TABLE IF NOT EXISTS "NewTable" (id int)');
    await file(3, 'CREATE INDEX IF NOT EXISTS good ON "NewTable" (id)');
    expect((await expand()).applied).toHaveLength(2);
    const result = await sql<{
      name: string;
    }>`select to_regclass('plugin_batch.good')::text as name`.execute(raw);
    expect(result.rows[0]?.name).toBeTruthy();
    // A qualified create makes the name appear after preflight and before the
    // unqualified IF NOT EXISTS. It cannot qualify that relation for indexing.
    await file(4, "CREATE TABLE IF NOT EXISTS plugin_batch.raced (id int)");
    await file(
      5,
      "CREATE TABLE IF NOT EXISTS raced (id int); CREATE INDEX IF NOT EXISTS raced_ix ON raced (id)",
    );
    await expect(expand()).rejects.toThrow(/Staged index target/);
    const raced = await sql<{
      name: string | null;
    }>`select to_regclass('plugin_batch.raced_ix')::text as name`.execute(raw);
    expect(raced.rows[0]?.name).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
