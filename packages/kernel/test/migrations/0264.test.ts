import { prepareRlsTestDb, startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let runtime: ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  db = createDb(pg.url, 2);
  await sql`
    INSERT INTO capybara.orgs (id, slug, name) VALUES ('one', 'one', 'One'), ('two', 'two', 'Two');
    INSERT INTO capybara.accounts (id, display_name) VALUES ('alice', 'Alice'), ('bob', 'Bob');
    INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id)
    VALUES ('dev-a', 'one', 'personal', 'alice'), ('dev-b', 'two', 'personal', 'bob'),
      ('dev-c', 'one', 'personal', 'alice');
  `.execute(db);
  const config = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
  );
  runtime = createDb(config.url, 1);
});

afterAll(async () => {
  await runtime?.destroy();
  await db?.destroy();
  await pg?.stop();
});

const tables = ["account_signing_keys", "device_delegations", "device_signed_ops"];

it("forces RLS on all three signed approval tables", async () => {
  const { rows } = await sql`
    SELECT c.relname AS "table", c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
      EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'org_scope') AS policy
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'capybara' AND c.relname IN (${sql.join(tables)})
    ORDER BY 1
  `.execute(db);
  expect(rows).toEqual(
    tables.map((table) => ({ table, enabled: true, forced: true, policy: true })),
  );
});

it("requires a delegation to name exactly one of conversation and task", async () => {
  const insert = (id: string, conversationId: string | null, taskId: string | null) =>
    sql`
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, conversation_id, task_id, statement, signature, expires_at)
    VALUES (${id}, 'one', 'dev-a', 'alice', ${conversationId}, ${taskId}, '{}', '{}', now())
  `.execute(db);
  await expect(insert("no-target", null, null)).rejects.toMatchObject({ code: "23514" });
  await expect(insert("both-targets", "conv-a", "task-a")).rejects.toMatchObject({ code: "23514" });
  await insert("conversation-target", "conv-a", null);
  await insert("task-target", null, "task-a");
});

it("hides each org's signed approval rows from the other org", async () => {
  await sql`
    INSERT INTO capybara.account_signing_keys
      (key_id, org_id, account_id, kind, alg, public_key_spki, client_name)
    VALUES ('key-b', 'two', 'bob', 'app', -7, 'spki', 'Client');
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, conversation_id, statement, signature, expires_at)
    VALUES ('delegation-b', 'two', 'dev-b', 'bob', 'conv-b', '{}', '{}', now());
    INSERT INTO capybara.device_signed_ops (org_id, device_id, seq, kind, payload)
    VALUES ('two', 'dev-b', 1, 'record', '{}');
  `.execute(db);

  for (const orgId of ["one", "two"]) {
    await runtime.transaction().execute(async (tx) => {
      await sql`SELECT set_config('capybara.rls', 'enforce', true),
        set_config('capybara.scope', 'org', true), set_config('capybara.org_id', ${orgId}, true)
      `.execute(tx);
      for (const table of tables) {
        const { rows } = await sql`
          SELECT org_id FROM ${sql.id("capybara", table)} WHERE org_id = 'two'
        `.execute(tx);
        expect(rows).toEqual(orgId === "two" ? [{ org_id: "two" }] : []);
      }
    });
  }
});

it("cascades delegations and signed operations when a device is deleted", async () => {
  await sql`
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, task_id, statement, signature, expires_at)
    VALUES ('delegation-c', 'one', 'dev-c', 'alice', 'task-a', '{}', '{}', now());
    INSERT INTO capybara.device_signed_ops (org_id, device_id, seq, kind, payload)
    VALUES ('one', 'dev-c', 1, 'revocations', '{}');
    DELETE FROM capybara.devices WHERE id = 'dev-c';
  `.execute(db);
  for (const table of ["device_delegations", "device_signed_ops"]) {
    const { rows } = await sql`
      SELECT FROM ${sql.id("capybara", table)} WHERE device_id = 'dev-c'
    `.execute(db);
    expect(rows).toEqual([]);
  }
});
