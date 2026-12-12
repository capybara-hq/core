import { randomUUID } from "node:crypto";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  admittedApprovalCovers,
  confirmInstallPredecessor,
  mayPrewarmInstall,
} from "../../src/extensions/approved-permissions.js";
import { CUTOVER_PROTOCOL, InstallAttempts } from "../../src/extensions/install-attempts.js";
import { PluginInstallLock } from "../../src/extensions/locks.js";
import { ensureMigrated } from "../../src/extensions/migrate-lock.js";
import { buildPermissionSet } from "../../src/extensions/permission-set.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles, NO_OUTBOX } from "../helpers/database.js";

let postgres: TestContainer;
let raw: ReturnType<typeof createDb>;
let handles: ReturnType<typeof databaseHandles>;
let store: InstallAttempts;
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
  permissions,
};
const peers = ["first", "second"].map((replicaId) => ({
  replicaId,
  incarnation: randomUUID(),
  targetsHash: "ready",
}));

beforeAll(async () => {
  postgres = await startTestPostgres();
  await migrate(postgres.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(postgres.url, 5);
  handles = databaseHandles(raw, createLogger("error"));
  store = new InstallAttempts(
    handles.db,
    handles.txHost,
    new PluginInstallLock(handles.xactLock, handles.txHost),
  );
});
afterAll(async () => {
  await raw?.destroy();
  await postgres?.stop();
});

it("binds migration, warm-only authority and the freeze to one reviewed attempt and both incarnations", async () => {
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
  const migrateTarget = () =>
    ensureMigrated(
      {
        db,
        dbUrl: postgres.url,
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
  // The catalog transaction rolled back. No successful warm or freeze ever publishes B.
  await store.abort(plugin, permit.attemptId);
  expect(await publishable()).toBe(false);
  expect(await migrateTarget()).toBe("busy");
  expect(await current()).toMatchObject({ sha256: a, migrated_sha: a });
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
      { db, dbUrl: postgres.url, bus: { publish: async () => {} } },
      plugin,
      b,
      undefined,
      retry,
    ),
  ).toBe("busy");
  await store.abort(plugin, retry.attemptId);
  const unknown = await prepare();
  await db
    .updateTable("extension_replica_isolation")
    .set({ heartbeat_at: sql<Date>`clock_timestamp()` })
    .where("replica_id", "=", second.replicaId)
    .execute();
  expect(
    await ensureMigrated(
      { db, dbUrl: postgres.url, bus: { publish: async () => {} } },
      plugin,
      b,
      undefined,
      unknown,
    ),
  ).toBe("migrated");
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
  const next = await prepare();
  expect(
    await ensureMigrated(
      { db, dbUrl: postgres.url, bus: { publish: async () => {} } },
      plugin,
      b,
      undefined,
      next,
    ),
  ).toBe("migrated");
  for (const peer of peers) expect(await store.acknowledge(next, peer, "warming")).toBe(true);
  expect(await store.freeze(next)).toBe(true);
  for (const peer of peers) expect(await store.acknowledge(next, peer, "freezing")).toBe(true);
  await handles.txHost.run(async () => {
    expect(await store.barrier(next, "freezing")).toBe(true);
    const snapshot = handles.db.db;
    const row = await snapshot
      .updateTable("extension_installs")
      .set({
        sha256: b,
        version: "2",
        migrated_sha: b,
        approved_version: "2",
        approved_sha512: target.sha512,
        approved_generation: 1,
      })
      .where("name", "=", plugin)
      .returning("install_generation")
      .executeTakeFirstOrThrow();
    await snapshot
      .updateTable("extension_install_attempts")
      .set({
        phase: "published",
        published_generation: row.install_generation,
        drain_until: sql<Date>`clock_timestamp()+interval '30 seconds'`,
      })
      .where("id", "=", next.attemptId)
      .execute();
  });
  await store.abort(plugin, next.attemptId);
  const original = { ...predecessor, attemptId: next.attemptId };
  const confirm = (orgId: string) =>
    withOrgScope(orgId, () => confirmInstallPredecessor(db, { ...original, orgId }));
  expect(await confirm("allowed")).toBe(true);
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
