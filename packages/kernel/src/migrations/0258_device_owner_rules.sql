-- The owner's standing rules for a personal device (device model simplification design,
-- docs/superpowers/specs/2026-12-06-device-model-simplification-design.md, phase 1).
-- Ids follow the kernel's text ids; `granted_by` is an account id without a foreign key, as
-- `device_machines.account_id` (account erasure removes these rows with the device).

-- A private host the owner let their device reach, remembered until revoked. `approval_id` is the
-- approval card that granted it (null when the owner added it in the device panel); `signature`
-- is the signed approval, when one was given. At most one live row per (device, host).
CREATE TABLE IF NOT EXISTS device_private_hosts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  host text NOT NULL,
  approval_id text REFERENCES approvals(id) ON DELETE SET NULL,
  signature jsonb,
  granted_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS device_private_hosts_live_uidx
  ON device_private_hosts (device_id, host)
  WHERE revoked_at IS NULL;

-- The org cascade delete looks rows up by org; device cleanup by org and device.
CREATE INDEX IF NOT EXISTS device_private_hosts_org_idx ON device_private_hosts (org_id);
CREATE INDEX IF NOT EXISTS device_private_hosts_device_idx
  ON device_private_hosts (org_id, device_id);

DROP POLICY IF EXISTS org_scope ON device_private_hosts;
CREATE POLICY org_scope ON device_private_hosts
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_private_hosts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- A directory outside the device's projects that one conversation tree may use, until it expires
-- or is revoked. `root_conversation_id` is the tree's root. `granted_by` is null when no person
-- decided (a later rule granted it). At most one live row per (root conversation, device, path).
CREATE TABLE IF NOT EXISTS conversation_device_directories (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  root_conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  path text NOT NULL,
  approval_id text REFERENCES approvals(id) ON DELETE SET NULL,
  granted_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS conversation_device_directories_live_uidx
  ON conversation_device_directories (root_conversation_id, device_id, path)
  WHERE revoked_at IS NULL;

-- The conversation cascade, device cleanup and the org cascade look rows up by root conversation,
-- device and org.
CREATE INDEX IF NOT EXISTS conversation_device_directories_root_idx
  ON conversation_device_directories (root_conversation_id);
CREATE INDEX IF NOT EXISTS conversation_device_directories_device_idx
  ON conversation_device_directories (device_id);
CREATE INDEX IF NOT EXISTS conversation_device_directories_org_idx
  ON conversation_device_directories (org_id);

DROP POLICY IF EXISTS org_scope ON conversation_device_directories;
CREATE POLICY org_scope ON conversation_device_directories
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE conversation_device_directories ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- What the machine last reported the owner consented to on it, and that report's revision; null
-- until the machine first reports.
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS consent jsonb;
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS consent_revision integer;
