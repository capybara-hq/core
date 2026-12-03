import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  initializeCatalogDependencyEdges,
  refreshCatalogDependencyEdges,
  retireCatalogDependencyEdges,
} from "../../src/catalog/dependency-edges.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

const cutover = "0228_extension_org_switches.sql";
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let dir: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  dir = mkdtempSync(join(tmpdir(), "cap-extension-switch-"));
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < cutover) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(dir, name));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir });
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it("converts explicit stops and authorized standalone or shared opt-ins, retaining timestamps", async () => {
  await sql`
    INSERT INTO capybara.accounts (id, display_name) VALUES ('owner', 'Owner');
    INSERT INTO capybara.orgs (id, slug, name, deleted_at) VALUES
      ('one', 'one', 'One', NULL), ('two', 'two', 'Two', NULL),
      ('deleted', 'deleted', 'Deleted', now());

    INSERT INTO capybara.catalog_items
      (id, name, publisher, description, latest_version, scope, builtin, owner_org_id, deleted_at)
    SELECT gen_random_uuid(), name, 'Fixture', '', '1.0.0', scope, builtin, owner_org_id, deleted_at
    FROM (VALUES
      ('single', 'all', false, NULL, NULL::timestamptz),
      ('builtin', 'all', true, NULL, NULL),
      ('retired', 'all', false, NULL, now()),
      ('first', 'all', false, NULL, NULL),
      ('second', 'named', false, NULL, NULL),
      ('foreign', 'named', false, 'two', NULL)
    ) AS item(name, scope, builtin, owner_org_id, deleted_at);
    INSERT INTO capybara.catalog_item_scope_orgs (item_id, org_id)
      SELECT id, 'one' FROM capybara.catalog_items WHERE name IN ('second', 'foreign');
    INSERT INTO capybara.extension_catalog_sources (plugin, item_id)
      SELECT source.plugin, item.id
      FROM (VALUES
        ('single', 'single'), ('builtin', 'builtin'), ('retired', 'retired'),
        ('shared', 'first'), ('shared', 'second'), ('foreign-source', 'first'),
        ('foreign-source', 'foreign')
      ) AS source(plugin, item_name)
      JOIN capybara.catalog_items AS item ON item.name = source.item_name;
    INSERT INTO capybara.plugin_installs (id, org_id, item_id, version, status)
      SELECT gen_random_uuid(), org.id, item.id, '1.0.0', 'installed'
      FROM capybara.catalog_items AS item
      CROSS JOIN (VALUES ('one'), ('two')) AS org(id)
      WHERE item.name IN ('single', 'builtin');

    INSERT INTO capybara.extension_packages
      (sha256, name, package_name, version, size, section, blob_store, source, source_ref)
    VALUES (repeat('a', 64), 'required', '@fixture/required', '1.0.0', 1, '{}', 'pg', 'bootstrap', 'fixture');
    INSERT INTO capybara.extension_installs (name, sha256, version, source, required)
    VALUES ('required', repeat('a', 64), '1.0.0', 'bootstrap', true);

    INSERT INTO capybara.extension_org_configs (plugin, org_id, enabled, updated_by, updated_at)
    SELECT plugin, org_id, enabled, 'owner', TIMESTAMPTZ '2026-12-01 12:34:56Z'
    FROM (VALUES
      ('single', 'one', false), ('single', 'two', true),
      ('single', 'deleted', false), ('builtin', 'one', false), ('retired', 'one', true),
      ('shared', 'one', true), ('shared', 'two', true), ('foreign-source', 'one', true),
      ('standalone', 'one', true), ('standalone', 'two', false),
      ('not-installed', 'one', false), ('required', 'one', true)
    ) AS legacy(plugin, org_id, enabled);
    INSERT INTO capybara.extension_catalog_sources (plugin, item_id)
      SELECT 'not-installed', id FROM capybara.catalog_items WHERE name = 'first';
    INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
      VALUES ('theme', 'theme-id', 'one', false);
    INSERT INTO capybara.extension_org_overrides (plugin, org_id, config)
      VALUES ('single', 'one', '{"setting":"unchanged"}');
  `.execute(db);

  copyFileSync(join(KERNEL_MIGRATIONS_DIR, cutover), join(dir, cutover));
  await migrate(pg.url, { schema: "capybara", dir });

  const { rows } = await sql`
    SELECT kind, component_id, org_id, enabled, updated_by, updated_at
    FROM capybara.component_org_switches ORDER BY kind, component_id, org_id
  `.execute(db);
  const copied = {
    kind: "extension",
    org_id: "one",
    updated_by: "owner",
    updated_at: new Date("2026-12-01T12:34:56Z"),
  };
  expect(rows).toMatchObject([
    { ...copied, component_id: "shared", enabled: true },
    { ...copied, component_id: "single", enabled: false },
    { ...copied, component_id: "standalone", enabled: true },
    { kind: "theme", component_id: "theme-id", enabled: false },
  ]);
  expect(rows).toHaveLength(4);
  expect(
    (
      await sql<{ enabled: boolean }>`
    SELECT enabled FROM capybara.extension_org_configs WHERE plugin = 'single' AND org_id = 'two'
  `.execute(db)
    ).rows,
  ).toEqual([{ enabled: true }]);
  const override = await sql<{ config: unknown }>`
    SELECT config FROM capybara.extension_org_overrides WHERE plugin = 'single' AND org_id = 'one'
  `.execute(db);
  expect(override.rows).toEqual([{ config: { setting: "unchanged" } }]);
});

it("backfills the selected dependency versions and refreshes the projection atomically", async () => {
  await sql`
    INSERT INTO capybara.catalog_items
      (id, name, publisher, description, latest_version, platform_synced_version)
    VALUES ('00000000-0000-4000-8000-000000000001', 'dep-root', 'Fixture', '', '1.0.0', '1.0.0'),
           ('00000000-0000-4000-8000-000000000002', 'dep-target', 'Fixture', '', '2.0.0', '1.0.0');
    INSERT INTO capybara.catalog_item_versions
      (item_id, version, manifest, source, source_ref, files, size)
    VALUES
      ('00000000-0000-4000-8000-000000000001', '1.0.0',
       '{"dependencies":[{"name":"dep-target","version":"^1.0.0"},{"name":"dep-missing","version":"^2.0.0"}]}',
       'file', 'fixture', '[]', 1),
      ('00000000-0000-4000-8000-000000000002', '1.0.0', '{}', 'file', 'fixture', '[]', 1),
      ('00000000-0000-4000-8000-000000000002', '2.0.0', '{}', 'file', 'fixture', '[]', 1);
  `.execute(db);

  for (const name of [cutover, "0229_catalog_dependency_edges.sql"]) {
    copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(dir, name));
  }
  await migrate(pg.url, { schema: "capybara", dir });
  const initialize = () =>
    db.transaction().execute((trx) => initializeCatalogDependencyEdges(kernelDb(trx)));
  await Promise.all([initialize(), initialize()]);
  const inventory = await sql`
    SELECT relname, relrowsecurity AS enabled, relforcerowsecurity AS forced
    FROM pg_catalog.pg_class
    WHERE relnamespace = 'capybara'::regnamespace
      AND relname IN ('catalog_dependency_edges', 'component_org_switches')
    ORDER BY relname
  `.execute(db);
  expect(inventory.rows).toEqual([
    { relname: "catalog_dependency_edges", enabled: false, forced: false },
    { relname: "component_org_switches", enabled: true, forced: true },
  ]);
  const edges = () =>
    kernelDb(db)
      .selectFrom("catalog_dependency_edges")
      .select(["dependency_name", "dependency_version", "template_id"])
      .where("item_id", "=", "00000000-0000-4000-8000-000000000001")
      .orderBy("dependency_name")
      .execute();
  const missing = { dependency_name: "dep-missing", dependency_version: null, template_id: "" };
  const target = { dependency_name: "dep-target", dependency_version: "1.0.0", template_id: "" };
  expect(await edges()).toEqual([missing, target]);

  const publish = (commit: boolean) =>
    db.transaction().execute(async (trx) => {
      const kernel = kernelDb(trx);
      await kernel
        .updateTable("catalog_items")
        .set({ platform_synced_version: "2.0.0" })
        .where("name", "=", "dep-target")
        .execute();
      await refreshCatalogDependencyEdges(kernel);
      if (!commit) throw new Error("abort publication");
    });
  await expect(publish(false)).rejects.toThrow("abort publication");
  expect(await edges()).toEqual([missing, target]);
  await publish(true);
  expect(await edges()).toEqual([missing, { ...target, dependency_version: null }]);
  await db.transaction().execute(async (trx) => {
    const kernel = kernelDb(trx);
    await kernel
      .updateTable("catalog_items")
      .set({ platform_synced_version: "1.0.0" })
      .where("name", "=", "dep-target")
      .execute();
    await refreshCatalogDependencyEdges(kernel);
  });
  expect(await edges()).toEqual([missing, target]);

  await db.transaction().execute(async (trx) => {
    const kernel = kernelDb(trx);
    const { id } = await kernel
      .updateTable("catalog_items")
      .set({ deleted_at: new Date() })
      .where("name", "=", "dep-target")
      .returning("id")
      .executeTakeFirstOrThrow();
    await retireCatalogDependencyEdges(kernel, id);
  });
  expect(await edges()).toEqual([missing, { ...target, dependency_version: null }]);
});
