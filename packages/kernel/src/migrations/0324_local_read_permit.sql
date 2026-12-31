-- NULL until issued, a private handoff fingerprint while outstanding, then spent.
-- Keep the spent state until the next reservation, even if no reply arrives.
ALTER TABLE conversation_local_read_slots
  ADD COLUMN IF NOT EXISTS permit_digest text
    CHECK (permit_digest = 'spent' OR permit_digest COLLATE "C" ~ '^[0-9a-f]{64}$');
