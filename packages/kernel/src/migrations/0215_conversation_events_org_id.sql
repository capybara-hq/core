-- Expand conversation_events with nullable org_id, composite conversation ownership FK (NOT VALID),
-- and dark org_scope RLS policy (issue #1175;
-- docs/superpowers/specs/2026-12-01-db-roles-tenancy-design.md, "Conversation events").
-- Short locks only: no backfill and no VALIDATE CONSTRAINT run inside this migration transaction.
-- Existing rows are backfilled in committed 5,000-row batches by the worker maintenance job
-- (EventOrgBackfillJob). No trigger is installed: old replicas may still insert without org_id
-- during the rolling window; VALIDATE CONSTRAINT and SET NOT NULL belong to the next release
-- after old writers drain.

ALTER TABLE conversation_events ADD COLUMN IF NOT EXISTS org_id text;

-- capybara:allow-destructive add conversations_id_org_id_uq and NOT VALID composite FK idempotently when absent; no rows or columns are removed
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

DROP POLICY IF EXISTS org_scope ON conversation_events;
CREATE POLICY org_scope ON conversation_events USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
