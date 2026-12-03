-- Migration 0219 committed the temporary CHECK. Validate it under SHARE UPDATE EXCLUSIVE
-- so the scan permits ordinary reads and writes.
-- capybara:allow-destructive skip check validation on reapplication after the temporary check was removed
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'conversation_events'::regclass AND attname = 'org_id' AND attnotnull
  ) THEN
    ALTER TABLE conversation_events VALIDATE CONSTRAINT conversation_events_org_id_present;
  END IF;
END
$$;

-- The validated CHECK proves there are no NULLs, so SET NOT NULL takes ACCESS EXCLUSIVE
-- without scanning the table. Drop the check in a separate statement to preserve that proof.
ALTER TABLE conversation_events ALTER COLUMN org_id SET NOT NULL;
ALTER TABLE conversation_events DROP CONSTRAINT IF EXISTS conversation_events_org_id_present;
