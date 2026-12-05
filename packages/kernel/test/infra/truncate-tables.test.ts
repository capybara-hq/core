import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor, orgsFor } from "../helpers/identity.js";

/**
 * `truncateTables` keeps the revision grants the kernel recorded at start: TRUNCATE CASCADE would
 * follow their `ON DELETE SET NULL` approver references from `accounts`, also when `accounts` is
 * only reached transitively (`accounts.last_org_id` references `orgs`), and empty them together
 * with `extension_installs`. The approver is nulled as a DELETE would, and the constraints are
 * back afterwards.
 */

let pgc: TestContainer;
// biome-ignore lint/suspicious/noExplicitAny: the pool has no schema types
let pool: Kysely<any>;

const SHA512 = "a".repeat(128);

async function seedGrant(): Promise<string> {
  const account = await accountsFor(pool).createLocal({
    login: "approver",
    password: "correct horse battery",
    displayName: "A",
  });
  const org = await orgsFor(pool).create({ name: "Org" }, account);
  await sql`UPDATE capybara.accounts SET last_org_id = ${org.id} WHERE id = ${account.id}`.execute(
    pool,
  );
  await sql`
    INSERT INTO capybara.extension_revision_grants
      (plugin, version, sha512, generation, keys, purposes, purposes_digest, review_hash,
       approval_scope, source, authority, publisher_evidence, approved_by, state_changed_by)
    VALUES ('fixture', '1.0.0', ${SHA512}, 1, '[]', '[]', ${"b".repeat(64)}, 'h', 'all',
      'review', 'super_admin', 'none', ${account.id}, ${account.id})
  `.execute(pool);
  return account.id;
}

const grants = async () =>
  (
    await sql<{
      approved_by: string | null;
      state_changed_by: string | null;
    }>`SELECT approved_by, state_changed_by FROM capybara.extension_revision_grants`.execute(pool)
  ).rows;

const approverForeignKeys = async () =>
  (
    await sql<{ name: string }>`
      SELECT conname AS name FROM pg_constraint
      WHERE conrelid = 'capybara.extension_revision_grants'::regclass AND contype = 'f'
        AND confrelid = 'capybara.accounts'::regclass ORDER BY conname`.execute(pool)
  ).rows.map((r) => r.name);

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  pool = createDb(pgc.url, 3);
});

afterAll(async () => {
  await pool?.destroy();
  await pgc?.stop();
});

beforeEach(async () => {
  await sql`TRUNCATE capybara.extension_revision_grants, capybara.accounts, capybara.orgs CASCADE`.execute(
    pool,
  );
});

it("truncating accounts keeps the grants and nulls their approver", async () => {
  await seedGrant();
  const before = await approverForeignKeys();
  expect(before).toHaveLength(2);
  await truncateTables(pool, "capybara.accounts, capybara.orgs");
  expect(await grants()).toEqual([{ approved_by: null, state_changed_by: null }]);
  expect(await approverForeignKeys()).toEqual(before);
});

it("truncating only orgs, which reaches accounts through last_org_id, keeps the grants", async () => {
  await seedGrant();
  await truncateTables(pool, "capybara.orgs");
  const accounts = await sql`SELECT id FROM capybara.accounts`.execute(pool);
  expect(accounts.rows).toEqual([]);
  expect(await grants()).toEqual([{ approved_by: null, state_changed_by: null }]);
});

it("the restored constraints still refuse an approver that does not exist", async () => {
  await seedGrant();
  await truncateTables(pool, "capybara.orgs");
  await expect(
    sql`UPDATE capybara.extension_revision_grants SET approved_by = 'nobody'`.execute(pool),
  ).rejects.toThrow(/foreign key/);
});

it("a test that lists the grant table empties it", async () => {
  await seedGrant();
  await truncateTables(pool, "capybara.extension_revision_grants, capybara.accounts");
  expect(await grants()).toEqual([]);
});
