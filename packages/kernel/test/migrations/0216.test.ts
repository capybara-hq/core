import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { readSettledModelUsage } from "../../src/models/budget-counters.js";

const file = "0216_model_budget_counters.sql";
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let migrations: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  migrations = mkdtempSync(join(tmpdir(), "cap-budget-counter-migration-"));
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < file) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(migrations, name));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir: migrations });
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  if (migrations) rmSync(migrations, { recursive: true, force: true });
});

it("starts empty with an independent first-month baseline and dark org policies", async () => {
  await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('o','o','Org')`.execute(db);
  await sql`INSERT INTO capybara.model_usage (org_id, extension, purpose, provider, model, input_tokens)
    VALUES ('o','memory','embedding','p','e',12)`.execute(db);
  const now = () => db.selectNoFrom(sql<Date>`now()`.as("at")).executeTakeFirstOrThrow();
  const before = await now();
  copyFileSync(join(KERNEL_MIGRATIONS_DIR, file), join(migrations, file));
  await migrate(pg.url, { schema: "capybara", dir: migrations });
  const after = await now();
  const settings = kernelDb(db);
  const baseline = await settings
    .selectFrom("_migrations")
    .select("applied_at")
    .where("name", "=", file)
    .executeTakeFirstOrThrow();
  const at = baseline.applied_at;
  expect(at.getTime()).toBeGreaterThanOrEqual(before.at.getTime());
  expect(at.getTime()).toBeLessThanOrEqual(after.at.getTime());
  await settings
    .insertInto("deployment_settings")
    .values({ key: "priceCurrency", value: JSON.stringify("EUR"), updated_by: null })
    .execute();
  const view = await readSettledModelUsage(settings, "o", null, at);
  expect(view.coverageStart).toBe(at.toISOString());
  expect(view.priceCurrency).toBe("EUR");
  expect(view.org.tokens).toBe("0");
  const policies = await sql<{
    relname: string;
    relrowsecurity: boolean;
    qualifies: boolean;
    checks: boolean;
  }>`
    SELECT c.relname, c.relrowsecurity, pg_get_expr(p.polqual, p.polrelid) LIKE '%rls_admits(org_id)%' AS qualifies,
      pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%rls_admits(org_id)%' AS checks
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE c.relnamespace='capybara'::regnamespace AND c.relname IN ('model_budget_member_usage','model_budget_org_usage')
      AND p.polname='org_scope' ORDER BY c.relname`.execute(db);
  expect(policies.rows).toEqual(
    ["model_budget_member_usage", "model_budget_org_usage"].map((relname) => ({
      relname,
      relrowsecurity: false,
      qualifies: true,
      checks: true,
    })),
  );
});
