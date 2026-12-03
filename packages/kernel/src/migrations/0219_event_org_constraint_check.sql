-- Run after the 0215 writers have fully rolled out and the event backfill has finished.
-- capybara:allow-destructive report a pending backfill and add the temporary check once; no data is changed
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM conversation_events WHERE org_id IS NULL) THEN
    RAISE EXCEPTION 'conversation_events still contains NULL org_id values. Wait for EventOrgBackfillJob to finish on the previous release before rerunning the migration.';
  END IF;
END
$$;

-- Validate under SHARE UPDATE EXCLUSIVE before adding the check takes ACCESS EXCLUSIVE.
ALTER TABLE conversation_events VALIDATE CONSTRAINT conversation_events_conversation_org_fkey;

-- capybara:allow-destructive add the temporary check idempotently after validating the foreign key
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'conversation_events'::regclass AND attname = 'org_id' AND attnotnull
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'conversation_events'::regclass
      AND conname = 'conversation_events_org_id_present'
  ) THEN
    ALTER TABLE conversation_events
      ADD CONSTRAINT conversation_events_org_id_present CHECK (org_id IS NOT NULL) NOT VALID;
  END IF;
END
$$;
