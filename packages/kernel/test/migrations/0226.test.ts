import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

const ACTIVATION = "0226_enable_kernel_rls.sql";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let earlier: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  earlier = mkdtempSync(join(tmpdir(), "cap-kernel-rls-"));
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < ACTIVATION) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(earlier, name));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir: earlier });
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  if (earlier) rmSync(earlier, { recursive: true, force: true });
});

it("requires every kernel org policy before activating RLS and leaves extension policies dark", async () => {
  await sql`
    CREATE SCHEMA plugin_test;
    CREATE TABLE plugin_test.things (org_id text);
    CREATE POLICY org_scope ON plugin_test.things USING (false);
    DROP POLICY org_scope ON capybara.memberships;
  `.execute(db);
  const apply = () => migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const flags = async () =>
    (
      await sql<{ schema: string; table: string; enabled: boolean; forced: boolean }>`
        SELECT n.nspname AS "schema", c.relname AS "table",
          c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE (n.nspname, c.relname) IN (
          ('capybara', 'agents'),
          ('capybara', 'extension_effect_cancellations'),
          ('capybara', 'extension_effect_receipts'),
          ('capybara', 'memberships'),
          ('plugin_test', 'things')
        )
        ORDER BY 1, 2
      `.execute(db)
    ).rows;
  const before = await flags();
  expect(before).toHaveLength(5);
  expect(before.every((table) => !table.enabled && !table.forced)).toBe(true);
  await expect(apply()).rejects.toThrow("Missing org_scope policy on capybara.memberships");
  expect(await flags()).toEqual(before);
  await sql`
    CREATE POLICY org_scope ON capybara.memberships USING (capybara.rls_admits(org_id))
      WITH CHECK (capybara.rls_admits(org_id))
  `.execute(db);
  expect((await apply()).applied).toContain(ACTIVATION);
  expect(await flags()).toEqual([
    { schema: "capybara", table: "agents", enabled: true, forced: true },
    { schema: "capybara", table: "extension_effect_cancellations", enabled: false, forced: false },
    { schema: "capybara", table: "extension_effect_receipts", enabled: true, forced: true },
    { schema: "capybara", table: "memberships", enabled: true, forced: true },
    { schema: "plugin_test", table: "things", enabled: false, forced: false },
  ]);
});
