-- Seek directly to the newest input and its following ends. Long runs may
-- have many thousands of activity events between these two boundaries.
CREATE INDEX IF NOT EXISTS conversation_events_local_input_idx
  ON conversation_events (org_id, conversation_id, seq DESC)
  WHERE type = 'external_user_message';
CREATE INDEX IF NOT EXISTS conversation_events_local_turn_idx
  ON conversation_events (org_id, conversation_id, seq)
  WHERE type = 'external_turn';
