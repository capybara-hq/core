import type { ConversationEvent, KernelSchemaDb } from "@capybara-hq/kernel";
import { type Kysely, sql } from "kysely";
import { sleep, waitFor } from "./lifecycle.js";

/** Every event of a conversation, in seq order (read from the database). */
export async function eventsOf(
  db: KernelSchemaDb,
  conversationId: string,
): Promise<ConversationEvent[]> {
  const rows = await db
    .selectFrom("conversation_events")
    .select(["conversation_id", "seq", "type", "run_id", "payload", "created_at"])
    .where("conversation_id", "=", conversationId)
    .orderBy("seq")
    .execute();
  return rows.map(
    (r) =>
      ({
        conversationId: r.conversation_id,
        seq: Number(r.seq),
        type: r.type,
        runId: r.run_id,
        payload: r.payload,
        createdAt: r.created_at,
      }) as ConversationEvent,
  );
}

/** Waits for the first event matching `pred` and returns it. */
export function waitForEvent(
  db: KernelSchemaDb,
  conversationId: string,
  pred: (e: ConversationEvent) => boolean,
  timeoutMs = 10_000,
  label = "event",
): Promise<ConversationEvent> {
  return waitFor(async () => (await eventsOf(db, conversationId)).find(pred), timeoutMs, label);
}

/** Waits for the conversation's `n`-th terminal event (run_finished / run_failed / run_aborted). */
export function waitForTerminal(
  db: KernelSchemaDb,
  conversationId: string,
  n = 1,
  timeoutMs = 15_000,
): Promise<ConversationEvent[]> {
  return waitFor(
    async () => {
      const t = (await eventsOf(db, conversationId)).filter((e) =>
        ["run_finished", "run_failed", "run_aborted"].includes(e.type),
      );
      return t.length >= n ? t : null;
    },
    timeoutMs,
    `${n} terminal event(s)`,
  );
}

/**
 * Waits until an IM card's message id is recorded (`channel_card_messages`). The kernel writes it in
 * the transaction after the card is sent; a click before that is treated as "not a card of this
 * conversation", so a test waits for this before it clicks, not only for the platform to get it.
 */
export async function cardRecorded(
  db: KernelSchemaDb,
  card: { messageId: string } | { kind: "approval" | "question" },
  timeoutMs = 20_000,
): Promise<void> {
  await waitFor(
    async () => {
      const q = db.selectFrom("channel_card_messages").select("card_id");
      const row = await ("messageId" in card
        ? q.where("message_id", "=", card.messageId)
        : q.where("card_kind", "=", card.kind)
      ).executeTakeFirst();
      return row !== undefined;
    },
    timeoutMs,
    "card message row",
  );
}

/** PG deadlock (40P01) and lock timeout (55P03). */
const LOCK_CONFLICTS = new Set(["40P01", "55P03"]);
const TRUNCATE_ATTEMPTS = 8;

/**
 * `TRUNCATE <tables> CASCADE` between tests, retried on deadlock / lock timeout: a kernel with the
 * worker role keeps scanning in the background (channel supervisor, deliveries, maintenance), and a
 * background join holding one table while waiting for another deadlocks with TRUNCATE's ordered
 * ACCESS EXCLUSIVE locks. TRUNCATE is atomic, so a retry is safe. `tables` is inlined into the SQL:
 * pass only table names written in the test.
 */
export async function truncateTables<DB>(db: Kysely<DB>, tables: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.transaction().execute(async (t) => {
        await sql`SET LOCAL lock_timeout = '5s'`.execute(t);
        const kept = await detachKeptReferences(t, tables);
        await sql.raw(`TRUNCATE ${tables} CASCADE`).execute(t);
        for (const restore of kept) await sql.raw(restore).execute(t);
      });
      return;
    } catch (e) {
      const code = typeof e === "object" && e !== null ? ((e as { code?: string }).code ?? "") : "";
      if (!LOCK_CONFLICTS.has(code) || attempt >= TRUNCATE_ATTEMPTS) throw e;
      console.warn(`truncateTables: ${code} on attempt ${attempt}/${TRUNCATE_ATTEMPTS}, retrying`);
      await sleep(50 * attempt + Math.floor(Math.random() * 50));
    }
  }
}

/**
 * Deployment-wide tables a test's TRUNCATE must not empty through an `ON DELETE SET NULL`
 * reference: the revision grants the kernel recorded at start (`extensionPermissions.autoApprove`)
 * keep its extensions loadable, and `extension_installs` references them, so a cascade from
 * `accounts` (their approver) would empty both and the next call into an extension fails.
 */
const KEPT_ON_TRUNCATE = ["capybara.extension_revision_grants"];

/**
 * Before a `TRUNCATE ... CASCADE` (in its transaction): drops the `ON DELETE SET NULL` foreign keys
 * of {@link KEPT_ON_TRUNCATE} that point at a table the TRUNCATE empties and nulls their columns,
 * as a DELETE would. The emptied tables are the cascade's transitive closure (every table with a
 * foreign key to an emptied one), not just the listed ones: `accounts.last_org_id` references
 * `orgs`, so truncating `orgs` empties `accounts` too. Returns the statements that add the
 * constraints back, unchanged (`pg_get_constraintdef`), to run after the TRUNCATE.
 */
async function detachKeptReferences<DB>(t: Kysely<DB>, tables: string): Promise<string[]> {
  const regclasses = (names: readonly string[]) =>
    sql.raw(`ARRAY[${names.map((n) => `'${n}'::regclass`).join(",")}]::oid[]`);
  const listed = tables.split(",").map((name) => name.trim());
  const { rows } = await sql<{ tbl: string; name: string; column: string; def: string }>`
    WITH RECURSIVE kept_fk AS (
      SELECT c.oid FROM pg_constraint c
      WHERE c.contype = 'f' AND c.confdeltype = 'n' AND cardinality(c.conkey) = 1
        AND c.conrelid = ANY(${regclasses(KEPT_ON_TRUNCATE)})
    ), emptied(rel) AS (
      SELECT unnest(${regclasses(listed)})
      UNION
      SELECT c.conrelid FROM pg_constraint c JOIN emptied e ON c.confrelid = e.rel
      WHERE c.contype = 'f' AND c.oid NOT IN (SELECT oid FROM kept_fk)
    )
    SELECT format('%I.%I', n.nspname, r.relname) AS tbl, c.conname AS name, a.attname AS column,
      pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.oid IN (SELECT oid FROM kept_fk)
      AND c.confrelid IN (SELECT rel FROM emptied)
      -- a kept table the TRUNCATE reaches anyway (listed, or by another foreign key) is emptied
      AND c.conrelid NOT IN (SELECT rel FROM emptied)
  `.execute(t);
  if (rows.length === 0) return [];
  // the UPDATE fires deferred triggers (`grant_epoch`); ALTER TABLE refuses a table with pending
  // trigger events, so they run at once for the rest of this transaction
  await sql`SET CONSTRAINTS ALL IMMEDIATE`.execute(t);
  const restore: string[] = [];
  for (const row of rows) {
    await sql.raw(`ALTER TABLE ${row.tbl} DROP CONSTRAINT "${row.name}"`).execute(t);
    await sql.raw(`UPDATE ${row.tbl} SET "${row.column}" = NULL`).execute(t);
    restore.push(`ALTER TABLE ${row.tbl} ADD CONSTRAINT "${row.name}" ${row.def}`);
  }
  return restore;
}
