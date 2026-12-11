import { prepareRlsTestDb, startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

// 0257: remembered private hosts, conversation-scoped directories and the machine's consent report
// (device model simplification design, phase 1).
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let runtimeUrl: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  db = createDb(pg.url, 2);
  await sql`
    INSERT INTO capybara.orgs (id, slug, name) VALUES ('one', 'one', 'One'), ('two', 'two', 'Two');
    INSERT INTO capybara.accounts (id, display_name) VALUES ('alice', 'Alice'), ('bob', 'Bob');
    INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id)
    VALUES ('dev-a', 'one', 'personal', 'alice'), ('dev-b', 'two', 'personal', 'bob');
    INSERT INTO capybara.conversations (id, org_id, account_id, kind, external)
    VALUES ('conv-a', 'one', 'alice', 'external', '{}'), ('conv-b', 'two', 'bob', 'external', '{}');
  `.execute(db);
  const config = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
  );
  runtimeUrl = config.url;
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

it("0257 creates tables with forced RLS", async () => {
  const { rows } = await sql<{ table: string; enabled: boolean; forced: boolean; policy: boolean }>`
    SELECT c.relname AS "table", c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
      EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'org_scope') AS policy
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'capybara'
      AND c.relname IN ('device_private_hosts', 'conversation_device_directories')
    ORDER BY 1`.execute(db);
  expect(rows).toEqual([
    { table: "conversation_device_directories", enabled: true, forced: true, policy: true },
    { table: "device_private_hosts", enabled: true, forced: true, policy: true },
  ]);
  const consent = await sql<{ column: string; type: string; nullable: string }>`
    SELECT column_name AS "column", data_type AS "type", is_nullable AS nullable
    FROM information_schema.columns
    WHERE table_schema = 'capybara' AND table_name = 'device_machines'
      AND column_name IN ('consent', 'consent_revision')
    ORDER BY 1`.execute(db);
  expect(consent.rows).toEqual([
    { column: "consent", type: "jsonb", nullable: "YES" },
    { column: "consent_revision", type: "integer", nullable: "YES" },
  ]);
});

it("one live host per device", async () => {
  const insert = (id: string) => sql`
    INSERT INTO capybara.device_private_hosts (id, org_id, device_id, host, granted_by)
    VALUES (${id}, 'one', 'dev-a', 'nas.local', 'alice')`;
  await insert("host-1").execute(db);
  await expect(insert("host-2").execute(db)).rejects.toThrow(/device_private_hosts_live_uidx/);
  await sql`UPDATE capybara.device_private_hosts SET revoked_at = now() WHERE id = 'host-1'`.execute(
    db,
  );
  await insert("host-3").execute(db);

  const dir = (id: string) => sql`
    INSERT INTO capybara.conversation_device_directories
      (id, org_id, root_conversation_id, device_id, path, expires_at)
    VALUES (${id}, 'one', 'conv-a', 'dev-a', '/Users/alice/notes', now() + interval '1 day')`;
  await dir("dir-1").execute(db);
  await expect(dir("dir-2").execute(db)).rejects.toThrow(
    /conversation_device_directories_live_uidx/,
  );
  await sql`UPDATE capybara.conversation_device_directories SET revoked_at = now()
    WHERE id = 'dir-1'`.execute(db);
  await dir("dir-3").execute(db);
});

it("cross-org read returns nothing under org scope", async () => {
  await sql`
    INSERT INTO capybara.device_private_hosts (id, org_id, device_id, host, granted_by)
    VALUES ('host-b', 'two', 'dev-b', 'printer.lan', 'bob');
    INSERT INTO capybara.conversation_device_directories
      (id, org_id, root_conversation_id, device_id, path, granted_by, expires_at)
    VALUES ('dir-b', 'two', 'conv-b', 'dev-b', '/home/bob', 'bob', now() + interval '1 day');
  `.execute(db);
  const runtime = createDb(runtimeUrl, 1);
  try {
    await runtime.transaction().execute(async (tx) => {
      await sql`SELECT set_config('capybara.rls', 'enforce', true),
        set_config('capybara.scope', 'org', true), set_config('capybara.org_id', 'one', true)`.execute(
        tx,
      );
      const hosts = await sql<{ id: string }>`
        SELECT id FROM capybara.device_private_hosts WHERE id = 'host-b'`.execute(tx);
      const dirs = await sql<{ id: string }>`
        SELECT id FROM capybara.conversation_device_directories WHERE id = 'dir-b'`.execute(tx);
      expect(hosts.rows).toEqual([]);
      expect(dirs.rows).toEqual([]);
      await expect(
        sql`INSERT INTO capybara.device_private_hosts (id, org_id, device_id, host, granted_by)
          VALUES ('host-x', 'two', 'dev-b', 'other.lan', 'alice')`.execute(tx),
      ).rejects.toThrow(/row-level security/);
    });
    await runtime.transaction().execute(async (tx) => {
      await sql`SELECT set_config('capybara.rls', 'enforce', true),
        set_config('capybara.scope', 'org', true), set_config('capybara.org_id', 'two', true)`.execute(
        tx,
      );
      const hosts = await sql<{ id: string }>`
        SELECT id FROM capybara.device_private_hosts ORDER BY id`.execute(tx);
      expect(hosts.rows).toEqual([{ id: "host-b" }]);
    });
  } finally {
    await runtime.destroy();
  }
});
