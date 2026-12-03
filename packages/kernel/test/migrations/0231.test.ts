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
    });
    const config = await prepareRlsTestDb(
      KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
    );
    const db = kernelDb(raw);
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
    const work = await db.selectFrom("plugin_effect_work").selectAll().orderBy("item_id").execute();
    expect(work.map(({ updated_at: _, ...row }) => row)).toEqual(
      [item, dep].map((item_id) => ({
        item_id,
        org_id: "one",
        generation: "1",
        state: "pending",
      })),
    );
    const owed = await db
      .selectFrom("outbox")
      .select(["job_id", "job_name", "data"])
      .where("queue", "in", ["cap-kernel-plugin-scope", "cap-kernel-plugin-effects"])
      .orderBy("job_id")
      .execute();
    expect(owed).toEqual(
      [item, dep].map((itemId) => ({
        job_id: `${itemId}-one-1`,
        job_name: "plugin-effect",
        data: { kind: "chunk", itemId, orgIds: ["one"] },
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
          await kernelDb(tx).selectFrom("plugin_effect_work").select("item_id").execute(),
        ).toEqual([]);
        await sql`SELECT set_config('capybara.org_id', 'one', true)`.execute(tx);
        expect(
          await kernelDb(tx).selectFrom("plugin_effect_work").select("item_id").execute(),
        ).toHaveLength(2);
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
