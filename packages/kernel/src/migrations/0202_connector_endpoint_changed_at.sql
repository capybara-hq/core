ALTER TABLE connectors ADD COLUMN IF NOT EXISTS endpoint_changed_at timestamptz;
