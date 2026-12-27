-- A sidebar page needs the owner's requests, even when hidden behind long message histories.
CREATE INDEX IF NOT EXISTS conversation_events_external_request_idx
  ON conversation_events (org_id, conversation_id)
  WHERE type = 'external_request';
