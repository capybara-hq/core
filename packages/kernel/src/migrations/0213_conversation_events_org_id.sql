-- Expand conversation_events with nullable org_id, composite conversation ownership FK,
-- batched backfill from conversations, and dark org_scope RLS policy (issue #1175;
-- docs/superpowers/specs/2026-12-01-db-roles-tenancy-design.md, "Conversation events").
-- No trigger is installed: old replicas may still insert without org_id during the rolling
-- window; NOT NULL is applied in a later release after old writers drain.

ALTER TABLE conversation_events ADD COLUMN IF NOT EXISTS org_id text;

-- capybara:allow-destructive add conversations_id_org_id_uq and composite FK idempotently when absent; no rows or columns are removed
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = current_schema()
      AND r.relname = 'conversations'
      AND c.conname = 'conversations_id_org_id_uq'
  ) THEN
    ALTER TABLE conversations
      ADD CONSTRAINT conversations_id_org_id_uq UNIQUE (id, org_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = current_schema()
      AND r.relname = 'conversation_events'
      AND c.conname = 'conversation_events_conversation_org_fkey'
  ) THEN
    ALTER TABLE conversation_events
      ADD CONSTRAINT conversation_events_conversation_org_fkey
      FOREIGN KEY (conversation_id, org_id)
      REFERENCES conversations (id, org_id)
      ON DELETE CASCADE
      NOT VALID;
  END IF;
END
$$;

-- capybara:allow-destructive batched backfill of conversation_events.org_id from conversations; no rows or columns are removed
DO $$
DECLARE
  batch_size CONSTANT integer := 5000;
  cursor_conv text;
  cursor_seq bigint;
  batch_count integer;
BEGIN
  LOOP
    WITH batch AS (
      SELECT e.conversation_id, e.seq, c.org_id
      FROM conversation_events e
      JOIN conversations c ON c.id = e.conversation_id
      WHERE e.org_id IS NULL
        AND (cursor_conv IS NULL OR (e.conversation_id, e.seq) > (cursor_conv, cursor_seq))
      ORDER BY e.conversation_id, e.seq
      LIMIT batch_size
      FOR UPDATE OF e
    ),
    updated AS (
      UPDATE conversation_events e
      SET org_id = batch.org_id
      FROM batch
      WHERE e.conversation_id = batch.conversation_id
        AND e.seq = batch.seq
        AND e.org_id IS NULL
      RETURNING 1
    ),
    tail AS (
      SELECT b.conversation_id, b.seq
      FROM batch b
      ORDER BY b.conversation_id DESC, b.seq DESC
      LIMIT 1
    )
    SELECT count(*)::integer,
           (SELECT conversation_id FROM tail),
           (SELECT seq FROM tail)
    INTO batch_count, cursor_conv, cursor_seq
    FROM batch
    LEFT JOIN (SELECT count(*) AS updated_count FROM updated) u ON true;

    EXIT WHEN batch_count < batch_size;
  END LOOP;
END
$$;

ALTER TABLE conversation_events VALIDATE CONSTRAINT conversation_events_conversation_org_fkey;

DROP POLICY IF EXISTS org_scope ON conversation_events;
CREATE POLICY org_scope ON conversation_events USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
