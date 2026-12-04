import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRlsTestDb, startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

const contract = "0232_contract_plugin_effect_schema.sql";
const current = { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR };
const item = "10000000-0000-4000-a000-000000000001";
const install = "10000000-0000-4000-b000-000000000001";

async function withLegacyDb(
  before: string,
  body: (url: string, db: ReturnType<typeof createDb>, dir: string) => Promise<void>,
): Promise<void> {
  const pg = await startTestPostgres();
  const db = createDb(pg.url, 1);
  const dir = await mkdtemp(join(tmpdir(), "cap-effect-contract-"));
  try {
    const files = await readdir(KERNEL_MIGRATIONS_DIR);
    for (const file of files) {
      if (/^\d{4}_.*\.sql$/.test(file) && file < before) {
        await cp(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
      }
    }
    await migrate(pg.url, { schema: "capybara", dir });
    await sql`INSERT INTO capybara.orgs (id, slug, name)
      VALUES ('one', 'one', 'One'), ('two', 'two', 'Two');
      INSERT INTO capybara.catalog_items (id, name, publisher, description, latest_version, scope)
      VALUES ('10000000-0000-4000-a000-000000000001', 'fixture', 'Test', '', '1.0.0', 'optional')`.execute(
      db,
    );
    await body(pg.url, db, dir);
  } finally {
    await db.destroy();
    await pg.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

const legacySchema = (db: ReturnType<typeof createDb>) =>
  sql<{ failures: boolean; enabled: boolean; applied: boolean }>`
    SELECT to_regclass('capybara.plugin_scope_sync_failures') IS NOT NULL AS failures,
      EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'capybara' AND table_name = 'extension_org_configs'
          AND column_name = 'enabled') AS enabled,
      EXISTS (SELECT 1 FROM capybara._migrations WHERE name = ${contract}) AS applied
  `.execute(db);

it("refuses each undrained legacy writer or queue artifact before dropping either relation", async () => {
  await withLegacyDb(contract, async (url, raw) => {
    const db = kernelDb(raw);
    await db
      .insertInto("plugin_installs")
      .values({
        id: install,
        item_id: item,
        org_id: "one",
        version: "1.0.0",
        status: "on",
        installed_by: null,
      })
      .execute();
    const reject = async (message: RegExp) => {
      await expect(migrate(url, current)).rejects.toThrow(message);
      expect((await legacySchema(raw)).rows).toEqual([
        { failures: true, enabled: true, applied: false },
      ]);
    };

    await sql`INSERT INTO capybara.extension_org_configs (plugin, org_id, enabled)
      VALUES ('fixture', 'one', true)`.execute(raw);
    await reject(/extension_org_configs.*after 0228/);
    await sql`UPDATE capybara.extension_org_configs SET updated_at = '2000-01-01Z'`.execute(raw);

    await sql`INSERT INTO capybara.plugin_scope_sync_failures (item_id, org_id, op, code, message)
      VALUES (${item}, 'one', 'install', 'catalog.not_deployed', 'Historical failure')`.execute(
      raw,
    );
    await reject(/plugin_scope_sync_failures.*not empty/);
    await sql`DELETE FROM capybara.plugin_scope_sync_failures`.execute(raw);

    await sql`INSERT INTO capybara.outbox (queue, job_name, job_id, data, dead_at)
      VALUES ('cap-kernel-plugin-scope', 'scope-item', 'legacy-dead', '{}', now())`.execute(raw);
    await reject(/cap-kernel-plugin-scope.*outbox/);
    await sql`DELETE FROM capybara.outbox WHERE job_id = 'legacy-dead'`.execute(raw);

    await db
      .insertInto("plugin_install_components")
      .values({
        install_id: install,
        kind: "extension",
        ref: "fixture",
        created: true,
      })
      .execute();
    await reject(/plugin_install_components.*extension/);
    await db.deleteFrom("plugin_install_components").where("install_id", "=", install).execute();

    await expect(migrate(url, current)).resolves.toEqual({ applied: [contract] });
    expect((await legacySchema(raw)).rows).toEqual([
      { failures: false, enabled: false, applied: true },
    ]);
    expect(await orgCatalogDrift(db)).toBeUndefined();
  });
});

it("preserves converted switches, overrides and owed effects when the schema owner contracts under split roles", async () => {
  await withLegacyDb("0228", async (url, raw, dir) => {
    await sql`INSERT INTO capybara.extension_org_configs (plugin, org_id, enabled)
      VALUES ('standalone', 'one', true), ('standalone', 'two', false);
      INSERT INTO capybara.extension_org_overrides (plugin, org_id, config)
      VALUES ('standalone', 'one', '{"label":"keep"}');
      INSERT INTO capybara.plugin_installs (id, item_id, org_id, version, status, installed_at)
      VALUES ('10000000-0000-4000-b000-000000000001', '10000000-0000-4000-a000-000000000001',
        'one', '1.0.0', 'uninstalling', '2000-01-01T00:00:00Z');
      INSERT INTO capybara.plugin_scope_sync_failures (item_id, org_id, op, code, message, failed_at)
      VALUES ('10000000-0000-4000-a000-000000000001', 'one', 'uninstall', 'catalog.not_deployed',
        'Legacy failure', '2001-01-01T00:00:00Z');
      INSERT INTO capybara.plugin_install_components (install_id, kind, ref, created)
      VALUES ('10000000-0000-4000-b000-000000000001', 'connector', 'kept', true)`.execute(raw);
    const files = await readdir(KERNEL_MIGRATIONS_DIR);
    for (const file of files) {
      if (/^\d{4}_.*\.sql$/.test(file) && file >= "0228" && file < contract) {
        await cp(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
      }
    }
    await migrate(url, { schema: "capybara", dir });
    const db = kernelDb(raw);
    const applied = await db.selectFrom("plugin_installs").selectAll().execute();
    const work = await db.selectFrom("plugin_effect_work").selectAll().execute();
    const owed = await db.selectFrom("outbox").selectAll().execute();
    expect(applied).toMatchObject([
      {
        id: install,
        status: "install_failed",
        version: "1.0.0",
        error: { operation: "uninstall", code: "catalog.not_deployed" },
      },
    ]);
    expect(work).toMatchObject([{ item_id: item, org_id: "one", state: "pending" }]);
    expect(owed).toMatchObject([{ job_name: "plugin-effect" }]);

    const drained = await sql<{ item_id: string }>`
      DELETE FROM capybara.plugin_scope_sync_failures AS legacy
      USING capybara._migrations AS cutover
      WHERE cutover.name = '0231_plugin_effect_work.sql'
        AND legacy.failed_at < cutover.applied_at
      RETURNING legacy.item_id
    `.execute(raw);
    expect(drained.rows).toEqual([{ item_id: item }]);

    const config = await prepareRlsTestDb(
      KernelConfigSchema.shape.db.parse({ url, rls: "enforce" }),
    );
    expect((await legacySchema(raw)).rows).toEqual([
      { failures: false, enabled: false, applied: true },
    ]);
    expect(await orgCatalogDrift(db)).toBeUndefined();
    expect(await db.selectFrom("plugin_installs").selectAll().execute()).toEqual(applied);
    expect(await db.selectFrom("plugin_effect_work").selectAll().execute()).toEqual(work);
    expect(await db.selectFrom("outbox").selectAll().execute()).toEqual(owed);
    expect(
      await db.selectFrom("plugin_install_components").select(["ref", "created"]).execute(),
    ).toEqual([{ ref: "kept", created: true }]);
    expect(
      await db.selectFrom("extension_org_configs").select("org_id").orderBy("org_id").execute(),
    ).toEqual([{ org_id: "one" }, { org_id: "two" }]);

    const runtime = createDb(config.url, 1);
    try {
      await runtime.transaction().execute(async (tx) => {
        await sql`SELECT set_config('capybara.rls', 'enforce', true),
          set_config('capybara.scope', 'org', true), set_config('capybara.org_id', 'one', true)`.execute(
          tx,
        );
        const scoped = kernelDb(tx);
        expect(
          await scoped
            .selectFrom("component_org_switches")
            .select(["component_id", "enabled"])
            .execute(),
        ).toEqual([{ component_id: "standalone", enabled: true }]);
        expect(
          await scoped.selectFrom("extension_org_overrides").select("config").execute(),
        ).toEqual([{ config: { label: "keep" } }]);
        await sql`SELECT set_config('capybara.org_id', 'two', true)`.execute(tx);
        expect(
          await scoped.selectFrom("component_org_switches").select("component_id").execute(),
        ).toEqual([]);
        expect(
          await scoped.selectFrom("extension_org_overrides").select("config").execute(),
        ).toEqual([]);
      });
    } finally {
      await runtime.destroy();
    }
  });
});
