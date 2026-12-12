import { randomUUID } from "node:crypto";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { readPoolAuthority } from "../../src/extensions/isolated/pool-authority.js";
import { buildPermissionSet } from "../../src/extensions/permission-set.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

const orgId = randomUUID();
let pg: TestContainer;
let db: KernelSchemaDb;

// Keep synthetic installs out of a running reconciler and its epoch writes.
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  db = kernelDb(createDb(pg.url, 3));
  await db
    .insertInto("orgs")
    .values({ id: orgId, slug: "pool", name: "Pool", created_by: null })
    .execute();
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

const epoch = async () =>
  BigInt(
    (
      await db
        .selectFrom("extension_grant_epoch")
        .select("epoch")
        .where("id", "=", 1)
        .executeTakeFirstOrThrow()
    ).epoch,
  );

/** Runs `write` and returns how far the epoch moved. */
const moved = async (write: () => Promise<unknown>) => {
  const before = await epoch();
  await write();
  return (await epoch()) - before;
};

const catalogItem = async (name: string) => {
  const id = randomUUID();
  await db
    .insertInto("catalog_items")
    .values({
      id,
      name,
      package_name: `@acme/plugin-${name}`,
      publisher: "Acme",
      description: "Grant epoch fixture",
      latest_version: "1.0.0",
      policy: "allow",
      scope: "all",
      scope_version: 1,
    })
    .execute();
  return id;
};

it("versions config and placement writes in the same transaction as the epoch", async () => {
  const plugin = "epoch-pool";
  const change = async () =>
    withOrgScope(orgId, () =>
      db
        .insertInto("extension_org_overrides")
        .values({ plugin, org_id: orgId })
        .onConflict((oc) => oc.columns(["plugin", "org_id"]).doUpdateSet({ config: "{}" }))
        .returning("placement_generation")
        .executeTakeFirstOrThrow(),
    );
  const first = await change();
  // The plain JSON can stay identical when only a secret changes.
  const old = await epoch();
  const second = await change();
  expect(second).not.toEqual(first);
  expect(await epoch()).toBe(old + 1n);
  await withOrgScope(orgId, () =>
    db
      .deleteFrom("extension_org_overrides")
      .where("plugin", "=", plugin)
      .where("org_id", "=", orgId)
      .execute(),
  );
  expect(await change()).not.toEqual(second);
  const rollback = new Error("rollback");
  expect(
    await moved(async () => {
      await expect(
        asPlatform("test placement rollback", () =>
          db.transaction().execute(async (tx) => {
            await tx
              .insertInto("extension_capacity_overrides")
              .values({ plugin, org_id: null, overrides: "{}" })
              .execute();
            throw rollback;
          }),
        ),
      ).rejects.toBe(rollback);
    }),
  ).toBe(0n);
  expect(
    await moved(() =>
      asPlatform("test placement commit", () =>
        db.transaction().execute(async (tx) => {
          await tx
            .insertInto("extension_capacity_overrides")
            .values({ plugin, org_id: null, overrides: "{}" })
            .execute();
          await tx
            .insertInto("extension_deployment_configs")
            .values({ plugin, config: "{}" })
            .execute();
        }),
      ),
    ),
  ).toBe(1n);
});

it("checks the exact approved install, all sources, scope and fresh placement together", async () => {
  const plugin = "pool-fixture";
  const sha256 = "3".repeat(64);
  const sha512 = "4".repeat(128);
  const version = "1.0.0";
  await db
    .insertInto("extension_packages")
    .values({
      name: plugin,
      sha256,
      sha512,
      version,
      package_name: "@acme/plugin-pool-fixture",
      size: 1,
      section: "{}",
      blob_store: "pg",
      source: "catalog",
      source_ref: "test",
      uploaded_by: null,
    })
    .execute();
  const id = await catalogItem(plugin);
  await db
    .insertInto("extension_revision_grants")
    .values({
      plugin,
      version,
      sha512,
      generation: 1,
      keys: "[]",
      purposes: "[]",
      purposes_digest: "0".repeat(64),
      review_hash: "test",
      approval_scope: "all",
      source: "review",
      authority: "super_admin",
      publisher_evidence: "none",
      approved_by: null,
    })
    .execute();
  await db
    .insertInto("extension_installs")
    .values({
      name: plugin,
      sha256,
      version,
      source: "catalog",
      catalog_item_id: id,
      required: true,
      approved_generation: 1,
      approved_version: version,
      approved_sha512: sha512,
      migrated_sha: null,
      installed_by: null,
      updated_by: null,
    })
    .execute();
  const request = {
    plugin,
    installedSha: sha256,
    orgId,
    permissions: buildPermissionSet({ provides: [], config: { deployment: [] }, tables: [] }),
    workerSafe: true,
  };
  const read = async (input = request, at?: bigint) => {
    const token = String(at ?? (await epoch()));
    return withOrgScope(orgId, () => readPoolAuthority(db, input, () => token));
  };
  expect(await read()).toBeUndefined();
  await db
    .updateTable("extension_installs")
    .set({ desired_state: "enabled" })
    .where("name", "=", plugin)
    .execute();
  expect(await read()).toMatchObject({ eligible: true, generation: 1, copyGeneration: null });
  expect(await read({ ...request, installedSha: "other" })).toBeUndefined();
  expect(await read({ ...request, workerSafe: false })).toMatchObject({ eligible: false });
  await expect(read({ ...request, orgId: randomUUID() })).rejects.toThrow("independent org scope");
  const stale = await epoch();
  let checks = 0;
  await expect(
    withOrgScope(orgId, () =>
      readPoolAuthority(db, request, () => (++checks === 1 ? String(stale) : undefined)),
    ),
  ).rejects.toThrow("epoch changed");
  await asPlatform("change test placement", () =>
    db
      .insertInto("extension_capacity_overrides")
      .values([
        { plugin, org_id: null, overrides: '{"mode":"pooled"}' },
        { plugin, org_id: orgId, overrides: '{"mode":"dedicated"}' },
      ])
      .execute(),
  );
  await expect(read(request, stale)).rejects.toThrow("epoch changed");
  expect(await read()).toMatchObject({
    extension: "pooled",
    org: "dedicated",
    orgGeneration: expect.any(String),
  });
  await withOrgScope(orgId, () =>
    db
      .updateTable("extension_capacity_overrides")
      .set({ overrides: '{"mode":"pooled"}' })
      .where("org_id", "=", orgId)
      .where("plugin", "=", plugin)
      .execute(),
  );
  expect(await read(), "invalid org override").toMatchObject({ eligible: false });
  await withOrgScope(orgId, () =>
    db
      .deleteFrom("extension_capacity_overrides")
      .where("org_id", "=", orgId)
      .where("plugin", "=", plugin)
      .execute(),
  );
  expect(await read()).toMatchObject({ eligible: true });
  await db
    .updateTable("catalog_items")
    .set({ owner_org_id: orgId, shareable: true })
    .where("id", "=", id)
    .execute();
  expect(await read()).toMatchObject({ eligible: false });
  await db.updateTable("catalog_items").set({ owner_org_id: null }).where("id", "=", id).execute();
  const editGrant = () => db.updateTable("extension_revision_grants").where("plugin", "=", plugin);
  await editGrant()
    .set({ keys: JSON.stringify(["permissions.secrets.rawread:token"]) })
    .execute();
  expect(await read()).toMatchObject({ eligible: false });
  await editGrant().set({ keys: "[]", source: "auto", authority: "auto" }).execute();
  expect((await read())?.eligible).not.toBe(true);
  await editGrant().set({ source: "review", authority: "super_admin" }).execute();
  const editItem = () => db.updateTable("catalog_items").where("id", "=", id);
  await editItem().set({ deleted_at: new Date() }).execute();
  expect(await read(), "deleted source").toMatchObject({ eligible: false });
  await editItem().set({ deleted_at: null, disabled: true }).execute();
  expect(await read(), "disabled source").toMatchObject({ eligible: false });
  await editItem().set({ disabled: false }).execute();
  await editGrant()
    .set({
      keys: '["permissions.kv"]',
      disabled_keys: '["permissions.kv"]',
      state: "partially_revoked",
    })
    .execute();
  expect(await read(), "partial revoke").toMatchObject({ eligible: false });
  await editGrant().set({ keys: "[]", disabled_keys: "[]", state: "approved" }).execute();
  const publisher = JSON.stringify({
    issuer: "test",
    identity: "fixture",
    repository: "org/plugin",
    workflow: "publish",
  });
  const predecessor = { plugin, version: "0.9.0", sha512: "e".repeat(128), generation: 1 };
  await db
    .insertInto("extension_revision_grants")
    .values({
      ...predecessor,
      keys: "[]",
      purposes: "[]",
      purposes_digest: "0".repeat(64),
      review_hash: "prior",
      approval_scope: "all",
      source: "review",
      authority: "super_admin",
      publisher_evidence: "verified",
      publisher,
      approved_by: null,
    })
    .execute();
  const current = () => editGrant().where("version", "=", version);
  await current()
    .set({
      source: "continuity",
      publisher_evidence: "verified",
      publisher,
      continued_version: predecessor.version,
      continued_sha512: predecessor.sha512,
      continued_generation: 1,
    })
    .execute();
  expect(await read(), "verified continuity").toMatchObject({ eligible: true });
  await current().set({ publisher: null, publisher_evidence: "none" }).execute();
  expect(await read(), "unverified continuity").toMatchObject({ eligible: false });
  await editGrant()
    .where("version", "=", predecessor.version)
    .set({ source: "auto", authority: "auto" })
    .execute();
  await current().set({ publisher, publisher_evidence: "verified", authority: "auto" }).execute();
  expect((await read())?.eligible, "inherited auto").not.toBe(true);
  await current()
    .set({
      source: "review",
      authority: "super_admin",
      continued_version: null,
      continued_sha512: null,
      continued_generation: null,
    })
    .execute();
  const defaults = () =>
    db
      .updateTable("extension_capacity_overrides")
      .where("plugin", "=", plugin)
      .where("org_id", "is", null);
  await asPlatform("malformed platform placement", () =>
    defaults().set({ overrides: '{"mode":42}' }).execute(),
  );
  expect(await read(), "invalid platform override").toMatchObject({ eligible: false });
  await asPlatform("restore platform placement", () =>
    defaults().set({ overrides: '{"mode":"pooled"}' }).execute(),
  );
  const other = await catalogItem("pool-other");
  await db.insertInto("extension_catalog_sources").values({ plugin, item_id: other }).execute();
  expect(await read()).toMatchObject({ eligible: false });
  const foreign = randomUUID();
  await db
    .insertInto("orgs")
    .values({ id: foreign, name: "Foreign", slug: "foreign", created_by: null })
    .execute();
  await db
    .updateTable("catalog_items")
    .set({ owner_org_id: foreign, shareable: true })
    .where("id", "=", other)
    .execute();
  expect(await read(), "other org source").toMatchObject({ eligible: false });
  await db.deleteFrom("extension_catalog_sources").where("plugin", "=", plugin).execute();
  const install = () => db.updateTable("extension_installs").where("name", "=", plugin);
  await install().set({ catalog_item_id: null }).execute();
  await db.insertInto("extension_catalog_sources").values({ plugin, item_id: id }).execute();
  expect(await read(), "unbound source").toMatchObject({ eligible: false });
  await install().set({ catalog_item_id: id }).execute();
  expect(await read()).toMatchObject({ eligible: true });
  await db
    .updateTable("extension_revision_grants")
    .set({ approval_scope: "named" })
    .where("plugin", "=", plugin)
    .execute();
  expect(await read()).toBeUndefined();
  await withOrgScope(orgId, () =>
    db
      .insertInto("extension_revision_grant_orgs")
      .values({ plugin, version, sha512, generation: 1, org_id: orgId })
      .execute(),
  );
  expect(await read()).toMatchObject({ eligible: false });
  await db
    .updateTable("extension_revision_grants")
    .set({ state: "revoked" })
    .where("plugin", "=", plugin)
    .execute();
  expect(await read()).toBeUndefined();
});
