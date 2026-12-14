-- Older placements lack dispatch evidence. Treat every one as possibly sent.
-- Only a freshly reserved generation explicitly writes NULL before the install boundary.
ALTER TABLE device_service_placements
  ADD COLUMN IF NOT EXISTS install_dispatched_at timestamptz DEFAULT now();

CREATE INDEX IF NOT EXISTS host_start_message
  ON device_host_decisions(org_id, conversation_id, turn_id, created_at DESC)
  WHERE kind = 'start' AND conversation_id IS NOT NULL;
