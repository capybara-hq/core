-- Old writers always create timed waits. Keep expires_at readable by those
-- replicas while new workers can suspend expiry during an online stop.
ALTER TABLE local_send_windows ADD COLUMN IF NOT EXISTS deadline_active boolean NOT NULL DEFAULT true;
