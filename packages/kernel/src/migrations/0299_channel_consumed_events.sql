-- The connection's RLS and removal lifecycle also govern its bounded refusal history.
ALTER TABLE channel_connections ADD COLUMN IF NOT EXISTS consumed_events jsonb;
