-- Consent from a person's approval card for one origin and action of their device service.
-- The conversation is the tree's root. Only an unrevoked row whose expiry is in the future
-- authorizes a call. Issuance retires any expired row of the same key before replacing it.
CREATE TABLE IF NOT EXISTS device_site_grants (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  service_id text NOT NULL,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  origin text NOT NULL,
  action text NOT NULL CHECK (action IN ('evaluate', 'storage-read', 'storage-clear', 'permission-grant')),
  approval_id text UNIQUE REFERENCES approvals(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS device_site_grants_live_uidx
  ON device_site_grants (org_id, conversation_id, device_id, service_id, origin, action)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS device_site_grants_device_idx
  ON device_site_grants (org_id, device_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS device_site_grants_retention_idx
  ON device_site_grants (LEAST(expires_at, revoked_at), id);

DROP POLICY IF EXISTS org_scope ON device_site_grants;
CREATE POLICY org_scope ON device_site_grants USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
