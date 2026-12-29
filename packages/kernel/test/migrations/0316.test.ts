import { readFile } from "node:fs/promises";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { migrateThrough } from "./migrate-through.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;

async function upgrade() {
  for (const file of ["0315_local_stop_intents.sql", "0316_conversation_local_read_slots.sql"]) {
    const migration = await readFile(
      new URL(`../../src/migrations/${file}`, import.meta.url),
      "utf8",
    );
    await sql.raw(`SET LOCAL search_path TO capybara, public; ${migration}`).execute(db);
  }
}

function stop(id: string, message = 1, click = 1, org = "one") {
  return sql`INSERT INTO capybara.local_stop_intents (org_id, conversation_id, message_seq, click_seq)
    VALUES (${org}, ${id}, ${message}, ${click})`.execute(db);
}

function slot(id: string, method = "readLocalCommands", sequence = 1, seconds = 30, org = "one") {
  return sql`INSERT INTO capybara.conversation_local_read_slots
    (org_id, conversation_id, account_id, device_id, method, sequence, request_id, started_at, expires_at)
    VALUES (${org}, ${id}, 'a', 'device', ${method}, ${sequence}, gen_random_uuid(), now(),
      now() + ${seconds} * interval '1 second')`.execute(db);
}

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrateThrough(pg.url, "0314");
  db = createDb(pg.url, 1);
  await sql`
    INSERT INTO capybara.orgs (id, slug, name) VALUES ('one','one','One'), ('two','two','Two');
    INSERT INTO capybara.accounts (id, display_name) VALUES ('a','Alice');
    INSERT INTO capybara.conversations (id, org_id, account_id, kind, external, last_seq)
      VALUES ('before','one','a','external','{}',1), ('deleted','one','a','external','{}',0);
    INSERT INTO capybara.conversation_events (org_id, conversation_id, seq, type, payload)
      VALUES ('one','before',1,'external_message','{"messageId":"m","role":"user","text":"hello"}');
  `.execute(db);
  await upgrade();
  await sql`INSERT INTO capybara.conversations (id, org_id, account_id, kind, external)
    VALUES ('after','one','a','external','{}')`.execute(db);
  await stop("before");
  await slot("before");
  await upgrade();
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

it("preserves historical events and live claims on reapplication without backfilling old writers", async () => {
  const events = await sql`SELECT payload->>'text' AS text FROM capybara.conversation_events
    WHERE conversation_id = 'before' AND seq = 1`.execute(db);
  expect(events.rows).toEqual([{ text: "hello" }]);
  const stops = await sql`SELECT conversation_id FROM capybara.local_stop_intents
    WHERE conversation_id IN ('before','after')`.execute(db);
  expect(stops.rows).toEqual([{ conversation_id: "before" }]);
  const slots =
    await sql`SELECT conversation_id, finished FROM capybara.conversation_local_read_slots
    WHERE conversation_id IN ('before','after')`.execute(db);
  expect(slots.rows).toEqual([{ conversation_id: "before", finished: false }]);
});

it("forces org isolation and rejects a conversation in another org", async () => {
  const policies = await sql`SELECT tablename, policyname FROM pg_policies p JOIN pg_class c
    ON c.relname = p.tablename AND c.relnamespace = p.schemaname::regnamespace
    WHERE p.schemaname = 'capybara' AND p.tablename IN ('local_stop_intents','conversation_local_read_slots')
      AND c.relrowsecurity AND c.relforcerowsecurity ORDER BY tablename`.execute(db);
  expect(policies.rows).toEqual([
    { tablename: "conversation_local_read_slots", policyname: "org_scope" },
    { tablename: "local_stop_intents", policyname: "org_scope" },
  ]);
  await expect(stop("after", 1, 1, "two")).rejects.toMatchObject({ code: "23503" });
  await expect(slot("after", "readLocalGoal", 1, 30, "two")).rejects.toMatchObject({
    code: "23503",
  });
});

it("requires ordered positive stop positions and a 30-second slot for a supported read", async () => {
  await expect(stop("after", 0, 1)).rejects.toMatchObject({ code: "23514" });
  await expect(stop("after", 2, 1)).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`INSERT INTO capybara.local_stop_intents
      (org_id,conversation_id,message_seq,undispatched,click_seq)
      VALUES ('one','after',1,false,NULL)`.execute(db),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(slot("after", "other")).rejects.toMatchObject({ code: "23514" });
  await expect(slot("after", "readLocalGoal", 0)).rejects.toMatchObject({ code: "23514" });
  for (const seconds of [29, 31]) {
    await expect(slot("after", "readLocalGoal", 1, seconds)).rejects.toMatchObject({
      code: "23514",
    });
  }
});

it("keys stops by message and slots by method, cascading both on conversation deletion", async () => {
  await stop("deleted");
  await stop("deleted", 2, 3);
  // A click can precede or follow the final decision to drop a queued input.
  await sql`INSERT INTO capybara.local_stop_intents
    (org_id,conversation_id,message_seq,undispatched,click_seq)
    VALUES ('one','deleted',3,true,3), ('one','deleted',4,true,NULL)`.execute(db);
  await expect(stop("deleted", 1, 3)).rejects.toMatchObject({ code: "23505" });
  await slot("deleted");
  await slot("deleted", "readLocalGoal");
  await expect(slot("deleted", "readLocalGoal", 2)).rejects.toMatchObject({ code: "23505" });
  await sql`DELETE FROM capybara.conversations WHERE id = 'deleted'`.execute(db);
  const remaining =
    await sql`SELECT 1 FROM capybara.local_stop_intents WHERE conversation_id = 'deleted'
    UNION ALL SELECT 1 FROM capybara.conversation_local_read_slots WHERE conversation_id = 'deleted'`.execute(
      db,
    );
  expect(remaining.rows).toEqual([]);
});
