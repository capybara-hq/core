ALTER TABLE agents ADD COLUMN IF NOT EXISTS is_direct boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS agents_direct_org_idx ON agents (org_id) WHERE is_direct;
