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

it("consolidates an applied install and newer failed attempt under the migration owner", async () => {
  const pg = await startTestPostgres();
  const dir = await mkdtemp(join(tmpdir(), "cap-plugin-effect-cutover-"));
  const raw = createDb(pg.url, 1);
  try {
    const files = await readdir(KERNEL_MIGRATIONS_DIR);
    await Promise.all(
      files
        .filter((name) => /^\d{4}_/.test(name) && name < "0231")
        .map((name) => cp(join(KERNEL_MIGRATIONS_DIR, name), join(dir, name))),
    );
    await migrate(pg.url, { schema: "capybara", dir });
    const item = "10000000-0000-4000-a000-000000000001";
    const dep = "10000000-0000-4000-a000-000000000002";
    const idle = "10000000-0000-4000-a000-000000000003";
    const master = "10000000-0000-4000-b000-000000000001";
    const latestFailure = "10000000-0000-4000-b000-000000000002";
    const retained = "10000000-0000-4000-b000-000000000003";
    const cases = [
      { name: "all", scope: "all", workOrgs: ["one", "two"], status: null, version: null },
      { name: "builtin", scope: "all", builtin: true, workOrgs: [], status: null, version: null },
      { name: "pure-content", legacy: "installed", workOrgs: [], status: null, version: null },
      {
        name: "failure-only",
        failure: true,
        workOrgs: ["one"],
        status: "install_failed",
        version: null,
        error: { operation: "install", code: "catalog.not_deployed" },
      },
      {
        name: "installing",
        legacy: "installing",
        workOrgs: ["one"],
        status: "install_failed",
        version: null,
        error: { operation: "install", code: "plugin.interrupted" },
      },
      {
        name: "uninstalling",
        legacy: "uninstalling",
        workOrgs: ["one"],
        status: "install_failed",
        version: "1.0.0",
        error: { operation: "uninstall", code: "plugin.interrupted" },
      },
      {
        name: "extension-component",
        legacy: "installed",
        extension: true,
        workOrgs: ["one"],
        status: "on",
        version: "1.0.0",
      },
      { name: "own-template", template: true, workOrgs: ["two"], status: null, version: null },
      { name: "dead-outbox", dead: true, workOrgs: [], status: null, version: null },
    ].map((fixture, index) => ({
      ...fixture,
      itemId: `21000000-0000-4000-a000-${String(index + 1).padStart(12, "0")}`,
      installId: `21000000-0000-4000-b000-${String(index + 1).padStart(12, "0")}`,
    }));
    await raw.transaction().execute(async (tx) => {
      await sql`INSERT INTO capybara.orgs (id, slug, name)
        VALUES ('one', 'one', 'One'), ('two', 'two', 'Two')`.execute(tx);
      await sql`INSERT INTO capybara.catalog_items
        (id, name, publisher, description, latest_version, scope)
        VALUES (${item}, 'sample', 'Sample', '', '2.0.0', 'optional'),
          (${dep}, 'sample-dep', 'Sample', '', '1.0.0', 'optional'),
          (${idle}, 'sample-idle', 'Sample', '', '1.0.0', 'optional')`.execute(tx);
      await sql`INSERT INTO capybara.plugin_installs (id, org_id, item_id, version, status, error, installed_at)
        VALUES (${master}, 'one', ${item}, '1.0.0', 'installed', NULL, '2026-12-01T09:00:00Z'),
          (${latestFailure}, 'one', ${item}, '2.0.0', 'failed', '{"code":"connector.bad_config"}', '2026-12-01T10:00:00Z'),
          (${retained}, 'one', ${dep}, '1.0.0', 'installed', NULL, '2026-12-01T09:00:00Z')`.execute(
        tx,
      );
      await sql`INSERT INTO capybara.plugin_install_components (install_id, kind, ref, created)
        VALUES (${latestFailure}, 'connector', 'connector-owned', true),
          (${retained}, 'plugin', ${latestFailure}, true)`.execute(tx);
      await sql`INSERT INTO capybara.outbox (queue, job_name, job_id, data)
        VALUES ('cap-kernel-plugin-scope', 'scope-item', 'original-task',
          jsonb_build_object('kind', 'item', 'itemId', ${item}::text))`.execute(tx);
      await sql`INSERT INTO capybara.orgs (id, slug, name, deleted_at)
        VALUES ('deleted', 'deleted', 'Deleted', now())`.execute(tx);
      for (const fixture of cases) {
        const { itemId, installId, name } = fixture;
        const manifest = fixture.extension ? '{"extension":{}}' : "{}";
        await sql`INSERT INTO capybara.catalog_items
          (id, name, publisher, description, latest_version, scope, builtin)
          VALUES (${itemId}, ${name}, 'Test', '', '1.0.0', ${fixture.scope ?? "optional"},
            ${fixture.builtin ?? false})`.execute(tx);
        await sql`INSERT INTO capybara.catalog_item_versions
          (item_id, version, manifest, source, source_ref, files, size)
          VALUES (${itemId}, '1.0.0', ${manifest}::jsonb, 'file', 'fixture', '[]', 1)`.execute(tx);
        if (fixture.legacy) {
          await sql`INSERT INTO capybara.plugin_installs (id, org_id, item_id, version, status)
            VALUES (${installId}, 'one', ${itemId}, '1.0.0', ${fixture.legacy})`.execute(tx);
        }
        if (fixture.failure) {
          await sql`INSERT INTO capybara.plugin_scope_sync_failures
            (item_id, org_id, op, code, message)
            VALUES (${itemId}, 'one', 'install', 'catalog.not_deployed', 'Unavailable')`.execute(
            tx,
          );
        }
        if (fixture.extension) {
          await sql`INSERT INTO capybara.plugin_install_components (install_id, kind, ref, created)
            VALUES (${installId}, 'extension', ${name}, true)`.execute(tx);
        }
        if (fixture.template) {
          await sql`INSERT INTO capybara.platform_connector_templates
            (id, catalog_item_id, template_id, current_version, file, scope_mode, scope)
            VALUES ('template-only', ${itemId}, 'fixture', '1.0.0', '{}', 'own', 'named')`.execute(
            tx,
          );
          await sql`INSERT INTO capybara.component_scope_orgs (kind, component_id, org_id)
            VALUES ('connector_template', 'template-only', 'two')`.execute(tx);
        }
        if (fixture.dead) {
          await sql`INSERT INTO capybara.outbox (queue, job_name, job_id, data, dead_at)
            VALUES ('cap-kernel-plugin-scope', 'scope-item', 'dead-legacy',
              jsonb_build_object('kind', 'item', 'itemId', ${itemId}::text), now())`.execute(tx);
        }
      }
    });
    const config = await prepareRlsTestDb(
      KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
    );
    const db = kernelDb(raw);
    expect(await orgCatalogDrift(db)).toBeUndefined();
    const ledger = await db
      .selectFrom("plugin_installs")
      .select(["id", "version", "status", "error"])
      .where("item_id", "=", item)
      .executeTakeFirstOrThrow();
    expect(ledger).toMatchObject({
      id: master,
      version: "1.0.0",
      status: "install_failed",
      error: { code: "connector.bad_config", attemptedAt: "2026-12-01T10:00:00.000Z" },
    });
    expect(
      await db
        .selectFrom("plugin_install_components")
        .select(["install_id", "kind", "ref", "created"])
        .orderBy("kind")
        .execute(),
    ).toEqual([
      { install_id: master, kind: "connector", ref: "connector-owned", created: true },
      { install_id: retained, kind: "plugin", ref: master, created: true },
    ]);
    const expectedPairs = [
      { itemId: item, orgId: "one" },
      { itemId: dep, orgId: "one" },
      ...cases.flatMap(({ itemId, workOrgs }) => workOrgs.map((orgId) => ({ itemId, orgId }))),
    ];
    const work = await db
      .selectFrom("plugin_effect_work")
      .select(["item_id", "org_id", "generation", "state"])
      .orderBy(["item_id", "org_id"])
      .execute();
    expect(work).toEqual(
      expectedPairs.map(({ itemId, orgId }) => ({
        item_id: itemId,
        org_id: orgId,
        generation: "1",
        state: "pending",
      })),
    );
    const ledgerRows = await db.selectFrom("plugin_installs").selectAll().execute();
    for (const fixture of cases) {
      const row = ledgerRows.find(({ item_id }) => item_id === fixture.itemId);
      if (fixture.status === null) {
        expect(row, fixture.name).toBeUndefined();
      } else {
        expect(row, fixture.name).toMatchObject({
          org_id: "one",
          status: fixture.status,
          version: fixture.version,
          ...(fixture.legacy && { id: fixture.installId }),
          error: fixture.error ?? null,
        });
      }
    }
    for (const row of ledgerRows) {
      if (row.status === "on") {
        expect(row.version).not.toBeNull();
        expect(row.error).toBeNull();
      } else {
        expect(row.status).toBe("install_failed");
        expect(row.error).not.toBeNull();
      }
    }
    const owed = await db
      .selectFrom("outbox")
      .select(["job_id", "job_name", "data"])
      .where("queue", "in", ["cap-kernel-plugin-scope", "cap-kernel-plugin-effects"])
      .orderBy("job_id")
      .execute();
    expect(owed).toEqual(
      expectedPairs.map(({ itemId, orgId }) => ({
        job_id: `${itemId}-${orgId}-1`,
        job_name: "plugin-effect",
        data: { kind: "chunk", itemId, orgIds: [orgId] },
      })),
    );
    const runtime = createDb(config.url, 1);
    try {
      await runtime.transaction().execute(async (tx) => {
        await sql`SELECT set_config('capybara.rls', 'enforce', true),
          set_config('capybara.scope', 'org', true), set_config('capybara.org_id', 'two', true)`.execute(
          tx,
        );
        expect(
          await kernelDb(tx)
            .selectFrom("plugin_effect_work")
            .select("item_id")
            .orderBy("item_id")
            .execute(),
        ).toEqual(
          expectedPairs
            .filter(({ orgId }) => orgId === "two")
            .map(({ itemId }) => ({ item_id: itemId })),
        );
        await sql`SELECT set_config('capybara.org_id', 'one', true)`.execute(tx);
        expect(
          await kernelDb(tx).selectFrom("plugin_effect_work").select("item_id").execute(),
        ).toHaveLength(expectedPairs.filter(({ orgId }) => orgId === "one").length);
      });
    } finally {
      await runtime.destroy();
    }
  } finally {
    await raw.destroy();
    await pg.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
