import { readFile } from "node:fs/promises";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { migrateThrough } from "./migrate-through.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;

function oldWriter(id: string) {
  return sql`INSERT INTO capybara.device_local_launches
    (org_id,conversation_id,account_id,device_id,machine_id,epoch,instance_id,service,digest,
     placement_id,tree_id,binding_id,mode_id,mode_revision,host_consent_id,host_consent_revision,
     service_consent_id,service_consent_revision,death_reported,stop_acknowledged)
    VALUES ('one',${id},'a','device',gen_random_uuid(),'epoch',
      'instance','local-agents.agents','digest','placement','tree','binding','mode',1,'host',1,'service',1,false,false)`.execute(
    db,
  );
}

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrateThrough(pg.url, "0313");
  db = createDb(pg.url, 1);
  await sql`
    INSERT INTO capybara.orgs (id,slug,name) VALUES ('one','one','One');
    INSERT INTO capybara.accounts (id,display_name) VALUES ('a','Alice');
    INSERT INTO capybara.conversations (id,org_id,account_id,kind,external)
      VALUES ('before','one','a','external','{}'),('after','one','a','external','{}'),
             ('current','one','a','external','{}');
  `.execute(db);
  await oldWriter("before");
  const migration = await readFile(
    new URL("../../src/migrations/0314_local_launch_options.sql", import.meta.url),
    "utf8",
  );
  await sql
    .raw(`SET LOCAL search_path TO capybara, public; ${migration}\n${migration}`)
    .execute(db);
  await oldWriter("after");
  await oldWriter("current");
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

function write(options: unknown) {
  return sql`UPDATE capybara.device_local_launches SET launch_options = ${JSON.stringify(options)}::jsonb
    WHERE conversation_id = 'current' RETURNING launch_options`.execute(db);
}

it("leaves historical launches and rolling old writers without evidence", async () => {
  expect(
    (
      await sql`SELECT conversation_id FROM capybara.device_local_launches
    WHERE conversation_id IN ('before','after') AND launch_options IS NULL ORDER BY 1`.execute(db)
    ).rows,
  ).toEqual([{ conversation_id: "after" }, { conversation_id: "before" }]);
});

it("preserves explicit omissions and choices up to 256 bytes each", async () => {
  for (const options of [
    { model: null, effort: null },
    { model: "model", effort: null },
    { model: null, effort: "high" },
    { model: "é".repeat(128), effort: "a".repeat(256) },
  ]) {
    expect((await write(options)).rows).toEqual([{ launch_options: options }]);
  }
});

it("rejects malformed or incomplete evidence", async () => {
  const omitted = { model: null, effort: null };
  const invalid: unknown[] = [
    null,
    [],
    "model",
    {},
    { model: null },
    { effort: null },
    { ...omitted, extra: true },
  ];
  for (const value of [false, 1, [], {}, "", " \t\n", "\u00a0\ufeff", `${"é".repeat(128)}x`]) {
    invalid.push({ ...omitted, model: value }, { ...omitted, effort: value });
  }
  for (const options of invalid) {
    await expect(write(options)).rejects.toMatchObject({ code: "23514" });
  }
});

it("keeps forced org isolation and the conversation cascade", async () => {
  const policies = await sql`SELECT policyname FROM pg_policies p JOIN pg_class c
    ON c.relname = p.tablename AND c.relnamespace = p.schemaname::regnamespace
    WHERE p.schemaname = 'capybara' AND p.tablename = 'device_local_launches'
      AND c.relrowsecurity AND c.relforcerowsecurity`.execute(db);
  expect(policies.rows).toEqual([{ policyname: "org_scope" }]);
  await sql`INSERT INTO capybara.conversations (id,org_id,account_id,kind,external)
    VALUES ('deleted','one','a','external','{}')`.execute(db);
  await oldWriter("deleted");
  await sql`DELETE FROM capybara.conversations WHERE id = 'deleted'`.execute(db);
  const remaining = await sql`SELECT 1 FROM capybara.device_local_launches
    WHERE conversation_id = 'deleted'`.execute(db);
  expect(remaining.rows).toEqual([]);
});
