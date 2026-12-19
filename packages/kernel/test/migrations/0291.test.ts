import { readFile } from "node:fs/promises";
import { startTestPostgres } from "@capybara-hq/testing";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { migrateThrough } from "./migrate-through.js";

const obsolete = [
  "conversation_device_directories.expires_at",
  "device_delegations.expires_at",
  "device_delegations.reminded_revision",
  "device_work_bindings.acked_revision",
  "device_work_bindings.deadline",
  "device_work_dependencies.expires_at",
];
const tables = [
  "conversation_device_directories",
  "device_delegations",
  "device_work_bindings",
  "device_work_dependencies",
];
let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;
let before: Awaited<ReturnType<typeof evidence>>;
let migration: string;

async function obsoleteColumns() {
  const rows = await sql<{ name: string }>`
    SELECT table_name || '.' || column_name AS name FROM information_schema.columns
    WHERE table_schema = 'capybara' AND table_name || '.' || column_name IN (${sql.join(obsolete)})
    ORDER BY 1`.execute(db);
  return rows.rows.map((r) => r.name);
}

// Every surviving column of the contracted tables, the independent host decision timers and
// the owed stop jobs.
async function evidence(tx: Kysely<unknown> = db) {
  const rows = (query: string) => sql.raw<Record<string, unknown>>(query).execute(tx);
  const strip = `- '{expires_at,reminded_revision,deadline,acked_revision}'::text[]`;
  return {
    delegations: (
      await rows(`SELECT to_jsonb(t) ${strip} AS r FROM capybara.device_delegations t ORDER BY id`)
    ).rows,
    directories: (
      await rows(
        `SELECT to_jsonb(t) ${strip} AS r FROM capybara.conversation_device_directories t ORDER BY id`,
      )
    ).rows,
    bindings: (
      await rows(
        `SELECT to_jsonb(t) ${strip} AS r FROM capybara.device_work_bindings t ORDER BY id`,
      )
    ).rows,
    dependencies: (
      await rows(
        `SELECT to_jsonb(t) ${strip} AS r FROM capybara.device_work_dependencies t ORDER BY binding_id`,
      )
    ).rows,
    hostDecisions: (
      await rows(`SELECT to_jsonb(t) AS r FROM capybara.device_host_decisions t ORDER BY id`)
    ).rows,
    outbox: (
      await rows(`SELECT queue, job_name, job_id, data FROM capybara.outbox ORDER BY job_id`)
    ).rows,
  };
}

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrateThrough(pg.url, "0290");
  db = createDb(pg.url, 2);
  migration = await readFile(
    new URL("../../src/migrations/0291_contract_device_grants.sql", import.meta.url),
    "utf8",
  );
  await sql`
    INSERT INTO capybara.orgs (id,slug,name) VALUES ('one','one','One'),('two','two','Two');
    INSERT INTO capybara.accounts (id,display_name) VALUES ('a','Alice');
    INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id)
      VALUES ('dev','one','personal','a'),('dev2','two','personal','a');
    INSERT INTO capybara.conversations (id,org_id,account_id,kind,external)
      VALUES ('c','one','a','external','{}'),('spare','one','a','external','{}'),
             ('c2','two','a','external','{}');
    INSERT INTO capybara.agents (id,org_id,visibility,owner_account_id,current_version)
      VALUES ('agent','one','org','a',1);
    INSERT INTO capybara.automations (id,org_id,account_id,agent_id,name,prompt,trigger,mode)
      VALUES ('task','one','a','agent','Task','Prompt','{"kind":"event"}','new');
    -- A timed decision withdrawn at cutover, its untimed successor and an untimed task grant.
    INSERT INTO capybara.device_delegations
      (id,org_id,device_id,account_id,conversation_id,task_id,revision,scope,decision,starts_at,
       expires_at,revoked_at,revoked_reason,reminded_revision)
      VALUES ('revoked','one','dev','a','c',NULL,2,'{"kinds":["outside-sandbox"]}','{"by":"a"}',
              '2026-01-01Z','2026-01-02Z','2026-01-01T12:00Z','duration_removed',1),
             ('chat','one','dev','a','c',NULL,1,'{}','{}','2026-02-01Z',NULL,NULL,NULL,NULL),
             ('auto','one','dev','a',NULL,'task',3,'{}','{}','2026-02-01Z',NULL,NULL,NULL,NULL),
             ('chat2','two','dev2','a','c2',NULL,1,'{}','{}','2026-02-01Z',NULL,NULL,NULL,NULL);
    INSERT INTO capybara.conversation_device_directories
      (id,org_id,device_id,root_conversation_id,path,granted_by,expires_at,revoked_at)
      VALUES ('dir-old','one','dev','c','/src','a','2026-01-03Z','2026-01-01T12:00Z'),
             ('dir','one','dev','c','/src','a',NULL,NULL),
             ('dir2','two','dev2','c2','/src','a',NULL,NULL);
    -- Outstanding stop debt of work that depended on the withdrawn timed grant.
    INSERT INTO capybara.device_work_bindings
      (id,org_id,device_id,account_id,instance_id,conversation_id,tag,required_scope,revision,
       deadline,status,acked_revision,stop_reason,machine_id,epoch)
      VALUES ('owed','one','dev','a','inst','c','tag-1','{"initiator":"agent"}',2,
              '2026-01-02Z','stopping',1,'duration_removed','11111111-1111-4111-8111-111111111111','e1');
    INSERT INTO capybara.device_work_bindings
      (id,org_id,device_id,account_id,instance_id,conversation_id,placement_id,service,tree_id,
       required_scope,status,stop_reason,stopped_at,machine_id,epoch)
      VALUES ('done','one','dev','a','inst','c','p1','local-agents.agents','tree-1',
              '{"initiator":"person"}','stopped','authority_changed','2026-01-02Z','11111111-1111-4111-8111-111111111111','e1');
    INSERT INTO capybara.device_work_dependencies
      (org_id,binding_id,authority_kind,authority_id,revision,required_scope,expires_at)
      VALUES ('one','owed','delegation','revoked',1,'{}','2026-01-02Z'),
             ('one','owed','directory','dir-old',1,'{}',NULL);
    INSERT INTO capybara.outbox (queue,job_name,job_id,data) VALUES
      ('cap-kernel-maintenance','device-grant','device-grant-stop-owed-2',
       '{"kind":"stop","orgId":"one","deviceId":"dev","id":"owed","revision":2}');
    -- An independent pending host decision keeps its own timer.
    INSERT INTO capybara.device_host_decisions
      (id,org_id,device_id,account_id,kind,conversation_id,request_id,scope,expires_at)
      VALUES ('host','one','dev','a','request','c','req-1','{}','2026-03-01Z');
  `.execute(db);
  before = await evidence();
  expect(await obsoleteColumns()).toEqual(obsolete);
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

it.each([
  [
    "grant",
    "device_delegations",
    "id,org_id,device_id,account_id,conversation_id,scope,decision,expires_at",
    "'late','one','dev','a','spare','{}','{}',now()+interval '1 hour'",
  ],
  [
    "directory",
    "conversation_device_directories",
    "id,org_id,device_id,root_conversation_id,path,expires_at",
    "'late','one','dev','spare','/late',now()+interval '1 hour'",
  ],
])("refuses to contract while a timed %s is still live", async (kind, table, columns, values) => {
  await expect(
    db.transaction().execute(async (tx) => {
      await sql.raw(`INSERT INTO capybara.${table} (${columns}) VALUES (${values})`).execute(tx);
      await sql`SET LOCAL search_path TO capybara, public`.execute(tx);
      await sql.raw(migration).execute(tx);
    }),
  ).rejects.toThrow(`Withdraw live timed device ${kind === "grant" ? "grants" : "directories"}`);
  expect(await obsoleteColumns()).toEqual(obsolete);
});

it("drops exactly the obsolete timing and keeps every other column, row and owed stop", async () => {
  await migrateThrough(pg.url, "0291");
  // Rerunning the file is a no-op.
  await db.transaction().execute(async (tx) => {
    await sql`SET LOCAL search_path TO capybara, public`.execute(tx);
    await sql.raw(migration).execute(tx);
  });
  expect(await obsoleteColumns()).toEqual([]);
  expect(await evidence()).toEqual(before);
  expect(before.outbox).toHaveLength(1);
  expect(before.hostDecisions).toEqual([
    { r: expect.objectContaining({ id: "host", expires_at: "2026-03-01T00:00:00+00:00" }) },
  ]);
});

it("keeps no check or index on the dropped timing and the remaining invariants", async () => {
  const checks = await sql<{ conname: string; def: string }>`
    SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE contype = 'c' AND conrelid = ANY(${sql.raw(
      `ARRAY[${tables.map((t) => `'capybara.${t}'::regclass`).join(",")}]`,
    )}) ORDER BY conname`.execute(db);
  for (const { def } of checks.rows)
    expect(def).not.toMatch(/expires_at|reminded_revision|deadline|acked_revision/);
  expect(checks.rows.map((c) => c.conname)).toEqual(
    expect.arrayContaining(["device_delegations_finite_start", "device_work_bindings_check2"]),
  );
  const indexes = await sql<{ indexname: string }>`SELECT indexname FROM pg_indexes
    WHERE schemaname = 'capybara' AND tablename IN (${sql.join(tables)}) ORDER BY 1`.execute(db);
  const names = indexes.rows.map((r) => r.indexname);
  expect(names).not.toContain("device_delegations_expiry_idx");
  expect(names).toEqual(
    expect.arrayContaining([
      "conversation_device_directories_live_uidx",
      "device_delegations_current_conversation_uidx",
      "device_delegations_current_task_uidx",
    ]),
  );
});

it.each([
  [
    "conversation grant",
    sql`INSERT INTO capybara.device_delegations
    (id,org_id,device_id,account_id,conversation_id,scope,decision) VALUES ('dup','one','dev','a','c','{}','{}')`,
  ],
  [
    "task grant",
    sql`INSERT INTO capybara.device_delegations
    (id,org_id,device_id,account_id,task_id,scope,decision) VALUES ('dup','one','dev','a','task','{}','{}')`,
  ],
  [
    "directory",
    sql`INSERT INTO capybara.conversation_device_directories
    (id,org_id,device_id,root_conversation_id,path) VALUES ('dup','one','dev','c','/src')`,
  ],
])("allows one live %s per target", async (_, insert) => {
  await expect(insert.execute(db)).rejects.toMatchObject({ code: "23505" });
});

it("accepts a new untimed decision on a free target and still refuses an infinite start", async () => {
  await sql`INSERT INTO capybara.device_delegations
    (id,org_id,device_id,account_id,conversation_id,scope,decision) VALUES ('new','one','dev','a','spare','{}','{}')`.execute(
    db,
  );
  for (const start of ["infinity", "-infinity"])
    await expect(
      sql`UPDATE capybara.device_delegations SET starts_at=${start} WHERE id='new'`.execute(db),
    ).rejects.toMatchObject({ code: "23514" });
});

it("keeps forced org isolation on every contracted table", async () => {
  const forced = await sql<{ relname: string }>`SELECT c.relname FROM pg_class c
    JOIN pg_policy p ON p.polrelid = c.oid
    WHERE c.relnamespace = 'capybara'::regnamespace AND c.relrowsecurity AND c.relforcerowsecurity
      AND p.polname = 'org_scope' AND c.relname IN (${sql.join(tables)}) ORDER BY 1`.execute(db);
  expect(forced.rows.map((r) => r.relname)).toEqual(tables);
  for (const [org, delegations, directories] of [
    ["one", ["auto", "chat", "new", "revoked"], ["dir", "dir-old"]],
    ["two", ["chat2"], ["dir2"]],
  ] as const)
    await db.transaction().execute(async (tx) => {
      await sql`SET LOCAL ROLE pg_read_all_data`.execute(tx);
      await sql`SELECT set_config('capybara.rls','enforce',true), set_config('capybara.scope','org',true),
        set_config('capybara.org_id',${org},true)`.execute(tx);
      const ids = async (table: string) =>
        (
          await sql<{
            id: string;
          }>`SELECT id FROM ${sql.table(`capybara.${table}`)} ORDER BY id`.execute(tx)
        ).rows.map((r) => r.id);
      expect(await ids("device_delegations")).toEqual(delegations);
      expect(await ids("conversation_device_directories")).toEqual(directories);
      expect(await ids("device_work_bindings")).toEqual(org === "one" ? ["done", "owed"] : []);
    });
});
