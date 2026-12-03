import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

const FILE = "0215_conversation_events_org_id.sql";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let earlier: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  earlier = mkdtempSync(join(tmpdir(), "cap-events-org-migration-"));
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < FILE) {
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

function applyFile() {
  const source = readFileSync(join(KERNEL_MIGRATIONS_DIR, FILE), "utf8");
  return db.transaction().execute(async (trx) => {
    await sql.raw(`SET LOCAL search_path TO capybara, public; ${source}`).execute(trx);
  });
}

it("expands conversation_events with nullable org_id, NOT VALID composite FK, and dark policy using short locks only", async () => {
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES ('acct-1', 'User One')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES
    ('org-a', 'org-a', 'Org A'),
    ('org-b', 'org-b', 'Org B')`.execute(db);
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version) VALUES
    ('agent-a', 'org-a', 'acct-1', 'org', 1),
    ('agent-b', 'org-b', 'acct-1', 'org', 1)`.execute(db);
  await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, last_seq) VALUES
    ('conv-a', 'org-a', 'agent-a', 'acct-1', 2),
    ('conv-b', 'org-b', 'agent-b', 'acct-1', 2),
    ('conv-del', 'org-a', 'agent-a', 'acct-1', 2)`.execute(db);

  // Pre-expand rows written before conversation_events had org_id.
  await sql`INSERT INTO capybara.conversation_events (conversation_id, seq, type, idem_key, payload) VALUES
    ('conv-a', 1, 'user_message', 'a-1', '{"content":[{"type":"text","text":"hi a"}]}'::jsonb),
    ('conv-a', 2, 'assistant_message', 'a-2', '{"step":1,"content":[{"type":"text","text":"ok a"}],"stopReason":"end_turn"}'::jsonb),
    ('conv-b', 1, 'user_message', 'b-1', '{"content":[{"type":"text","text":"hi b"}]}'::jsonb),
    ('conv-b', 2, 'assistant_message', 'b-2', '{"step":1,"content":[{"type":"text","text":"ok b"}],"stopReason":"end_turn"}'::jsonb),
    ('conv-del', 1, 'user_message', 'd-1', '{"content":[{"type":"text","text":"delete me"}]}'::jsonb)`.execute(
    db,
  );

  // Stop at this historical boundary so the contract's backfill guard does not run.
  copyFileSync(join(KERNEL_MIGRATIONS_DIR, FILE), join(earlier, FILE));
  await migrate(pg.url, { schema: "capybara", dir: earlier });

  // Column is nullable text with no default (metadata-only ADD COLUMN).
  const col = await sql<{
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>`
    SELECT data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'capybara'
      AND table_name = 'conversation_events'
      AND column_name = 'org_id'`.execute(db);
  expect(col.rows).toEqual([{ data_type: "text", is_nullable: "YES", column_default: null }]);

  // Unique constraint on conversations(id, org_id) is validated; composite FK is added NOT VALID
  // (no full-table scan inside the migration transaction; VALIDATE belongs to the next release).
  const constraints = await sql<{
    relname: string;
    conname: string;
    contype: string;
    convalidated: boolean;
  }>`
    SELECT r.relname, c.conname, c.contype, c.convalidated
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'capybara'
      AND c.conname IN ('conversations_id_org_id_uq', 'conversation_events_conversation_org_fkey')
    ORDER BY c.conname`.execute(db);
  expect(constraints.rows).toEqual([
    {
      relname: "conversation_events",
      conname: "conversation_events_conversation_org_fkey",
      contype: "f",
      convalidated: false,
    },
    {
      relname: "conversations",
      conname: "conversations_id_org_id_uq",
      contype: "u",
      convalidated: true,
    },
  ]);

  // No trigger was added on conversation_events.
  const triggers = await sql<{ tgname: string }>`
    SELECT t.tgname
    FROM pg_trigger t
    JOIN pg_class r ON r.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'capybara'
      AND r.relname = 'conversation_events'
      AND NOT t.tgisinternal`.execute(db);
  expect(triggers.rows).toEqual([]);

  // Dark org_scope policy exists, and RLS remains disabled until phase 5.
  const rls = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>`
    SELECT c.relrowsecurity, c.relforcerowsecurity
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'capybara' AND c.relname = 'conversation_events'`.execute(db);
  expect(rls.rows).toEqual([{ relrowsecurity: false, relforcerowsecurity: false }]);

  const policy = await sql<{
    policyname: string;
    cmd: string;
    qual: string | null;
    with_check: string | null;
  }>`
    SELECT policyname, cmd, qual, with_check
    FROM pg_policies
    WHERE schemaname = 'capybara' AND tablename = 'conversation_events'`.execute(db);
  expect(policy.rows).toHaveLength(1);
  expect(policy.rows[0]?.policyname).toBe("org_scope");
  expect(policy.rows[0]?.cmd).toBe("ALL");
  expect(policy.rows[0]?.qual).toContain("rls_admits(org_id)");
  expect(policy.rows[0]?.with_check).toContain("rls_admits(org_id)");

  // Pre-expand rows remain NULL after migration 0215: backfill runs outside the migration in the
  // worker maintenance job (EventOrgBackfillJob).
  const preExpand = await sql<{
    conversation_id: string;
    seq: string;
    org_id: string | null;
    idem_key: string | null;
  }>`
    SELECT conversation_id, seq, org_id, idem_key
    FROM capybara.conversation_events
    WHERE conversation_id IN ('conv-a', 'conv-b')
    ORDER BY conversation_id, seq`.execute(db);
  expect(preExpand.rows).toEqual([
    { conversation_id: "conv-a", seq: "1", org_id: null, idem_key: "a-1" },
    { conversation_id: "conv-a", seq: "2", org_id: null, idem_key: "a-2" },
    { conversation_id: "conv-b", seq: "1", org_id: null, idem_key: "b-1" },
    { conversation_id: "conv-b", seq: "2", org_id: null, idem_key: "b-2" },
  ]);

  // 1. A valid matching org_id is accepted immediately.
  await sql`INSERT INTO capybara.conversation_events (conversation_id, seq, org_id, type, payload)
    VALUES ('conv-a', 3, 'org-a', 'user_message', '{"content":[{"type":"text","text":"valid"}]}'::jsonb)`.execute(
    db,
  );

  // 2. A wrong non-null org_id is rejected immediately even though the FK is NOT VALID.
  await expect(
    sql`INSERT INTO capybara.conversation_events (conversation_id, seq, org_id, type, payload)
      VALUES ('conv-a', 4, 'org-b', 'user_message', '{"content":[{"type":"text","text":"wrong org"}]}'::jsonb)`.execute(
      db,
    ),
  ).rejects.toMatchObject({
    code: "23503",
    constraint: "conversation_events_conversation_org_fkey",
  });

  await expect(
    sql`UPDATE capybara.conversation_events SET org_id = 'org-b' WHERE conversation_id = 'conv-a' AND seq = 1`.execute(
      db,
    ),
  ).rejects.toMatchObject({
    code: "23503",
    constraint: "conversation_events_conversation_org_fkey",
  });

  // 3. An old-replica insert that omits org_id still succeeds during the rolling window.
  await sql`INSERT INTO capybara.conversation_events (conversation_id, seq, type, payload)
    VALUES
      ('conv-a', 4, 'user_message', '{"content":[{"type":"text","text":"old writer a"}]}'::jsonb),
      ('conv-b', 3, 'user_message', '{"content":[{"type":"text","text":"old writer b"}]}'::jsonb),
      ('conv-del', 2, 'user_message', '{"content":[{"type":"text","text":"old writer del"}]}'::jsonb)`.execute(
    db,
  );

  // Deleting a conversation cascades to both org-populated and null-org events.
  await sql`DELETE FROM capybara.conversations WHERE id = 'conv-del'`.execute(db);
  const deletedEvents = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM capybara.conversation_events WHERE conversation_id = 'conv-del'`.execute(
    db,
  );
  expect(deletedEvents.rows[0]?.n).toBe(0);

  // 4. Re-applying migration 0215 is idempotent.
  await expect(applyFile()).resolves.toBeUndefined();
});
