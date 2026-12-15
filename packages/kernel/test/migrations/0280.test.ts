import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { migrateThrough } from "./migrate-through.js";

const tables = ["conversation_device_directories", "device_delegations"];
let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrateThrough(pg.url, "0279");
  db = createDb(pg.url, 2);
  await sql`
    INSERT INTO capybara.orgs (id,slug,name) VALUES ('one','one','One');
    INSERT INTO capybara.accounts (id,display_name) VALUES ('a','Alice');
    INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id)
      VALUES ('dev','one','personal','a');
    INSERT INTO capybara.conversations (id,org_id,account_id,kind,external)
      VALUES ('c','one','a','external','{}');
    INSERT INTO capybara.agents (id,org_id,visibility,owner_account_id,current_version)
      VALUES ('agent','one','org','a',1);
    INSERT INTO capybara.automations (id,org_id,account_id,agent_id,name,prompt,trigger,mode)
      VALUES ('task','one','a','agent','Task','Prompt','{"kind":"event"}','new');
    INSERT INTO capybara.device_delegations
      (id,org_id,device_id,account_id,conversation_id,task_id,scope,decision,starts_at,expires_at)
      VALUES ('chat','one','dev','a','c',NULL,'{}','{}','2026-01-01Z','2026-01-02Z'),
             ('auto','one','dev','a',NULL,'task','{}','{}','2026-01-01Z','2026-01-31Z');
    INSERT INTO capybara.conversation_device_directories
      (id,org_id,device_id,root_conversation_id,path,expires_at)
      VALUES ('dir','one','dev','c','/src','2026-01-03Z');
  `.execute(db);
  await migrateThrough(pg.url, "0280");
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

it("allows untimed decisions while retaining the original timestamps and forced RLS", async () => {
  const columns = await sql<{ table_name: string }>`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema='capybara' AND table_name IN (${sql.join(tables)})
      AND column_name='expires_at' AND is_nullable='YES'`.execute(db);
  const nullableColumns = columns.rows.map((row) => row.table_name);
  expect(nullableColumns.sort()).toEqual(tables);

  const protectedTables = [...tables, "device_withdrawals"];
  const policies = await sql`SELECT c.relname FROM pg_class c JOIN pg_policy p ON p.polrelid=c.oid
    WHERE c.relnamespace='capybara'::regnamespace AND c.relrowsecurity AND c.relforcerowsecurity
      AND p.polname='org_scope' AND c.relname IN (${sql.join(protectedTables)}) ORDER BY 1`.execute(
    db,
  );
  expect(policies.rows).toEqual(protectedTables.map((relname) => ({ relname })));

  const dates = await sql`SELECT id, starts_at, expires_at FROM capybara.device_delegations
    UNION ALL SELECT id, NULL, expires_at FROM capybara.conversation_device_directories ORDER BY id`.execute(
    db,
  );
  expect(dates.rows).toEqual([
    { id: "auto", starts_at: new Date("2026-01-01"), expires_at: new Date("2026-01-31") },
    { id: "chat", starts_at: new Date("2026-01-01"), expires_at: new Date("2026-01-02") },
    { id: "dir", starts_at: null, expires_at: new Date("2026-01-03") },
  ]);
  for (const table of tables)
    await sql`UPDATE ${sql.id("capybara", table)} SET expires_at=NULL`.execute(db);
});

it.each(["auto", "chat"])("keeps the finite duration cap for %s", async (id) => {
  await expect(
    sql`UPDATE capybara.device_delegations SET expires_at=starts_at+
    CASE WHEN task_id IS NULL THEN interval '24 hours' ELSE interval '720 hours' END
    + interval '1 second' WHERE id=${id}`.execute(db),
  ).rejects.toMatchObject({ code: "23514" });
});

it.each(["infinity", "-infinity"])("rejects %s as an untimed grant start", async (start) => {
  await expect(
    sql`UPDATE capybara.device_delegations SET starts_at=${start}, expires_at=NULL
    WHERE id='chat'`.execute(db),
  ).rejects.toMatchObject({ code: "23514" });
});

it("keeps a finite start constraint independent of expiration", async () => {
  const checks = await sql`SELECT pg_get_expr(conbin, conrelid) AS expression FROM pg_constraint
    WHERE conrelid='capybara.device_delegations'::regclass AND conname='device_delegations_finite_start'`.execute(
    db,
  );
  expect(checks.rows).toEqual([{ expression: "isfinite(starts_at)" }]);
});

it("isolates one withdrawal per provider and org", async () => {
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('two','two','Two')`.execute(db);
  await sql`INSERT INTO capybara.device_withdrawals (id,org_id,provider)
    VALUES ('first','one','local'), ('second','two','local')`.execute(db);
  await expect(
    sql`INSERT INTO capybara.device_withdrawals (id,org_id,provider)
    VALUES ('duplicate','one','local')`.execute(db),
  ).rejects.toMatchObject({ code: "23505" });
  await expect(
    sql`INSERT INTO capybara.device_withdrawals (id,org_id,provider)
    VALUES ('missing',NULL,'local')`.execute(db),
  ).rejects.toMatchObject({ code: "23502" });
  await expect(
    db.transaction().execute(async (tx) => {
      await sql`SET LOCAL ROLE pg_read_all_data`.execute(tx);
      await sql`SELECT set_config('capybara.rls','enforce',true),set_config('capybara.scope','org',true),
      set_config('capybara.org_id','one',true)`.execute(tx);
      expect((await sql`SELECT id FROM capybara.device_withdrawals`.execute(tx)).rows).toEqual([
        { id: "first" },
      ]);
      await sql`SET LOCAL ROLE pg_write_all_data`.execute(tx);
      await sql`INSERT INTO capybara.device_withdrawals (id,org_id,provider)
      VALUES ('foreign','two','other')`.execute(tx);
    }),
  ).rejects.toMatchObject({
    code: "42501",
    message: expect.stringContaining("row-level security"),
  });
});
