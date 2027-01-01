-- Only outstanding turn stops carry the original enrollment. An undispatched
-- input must remain fenced even after its stop has been acknowledged.
ALTER TABLE local_stop_intents ADD COLUMN IF NOT EXISTS pending_enrollment text;
CREATE INDEX IF NOT EXISTS local_stop_pending ON local_stop_intents(org_id,conversation_id)
  WHERE pending_enrollment IS NOT NULL;
