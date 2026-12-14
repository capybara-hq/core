-- One daily bucket per external conversation. The writer already locks this row.
SET LOCAL lock_timeout = '5s';
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS external_event_day integer NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS external_event_count integer NOT NULL DEFAULT 0;
