-- Each scope has one active gate per org and provider. A replacement worker resumes the same
-- generation at its committed page, even if the original device has since gone.
CREATE TABLE IF NOT EXISTS device_withdrawals (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id text NOT NULL,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('org', 'org-provider', 'platform-provider')),
  provider text CHECK (btrim(provider) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'complete')),
  phase text NOT NULL DEFAULT 'delegation'
    CHECK (phase IN ('delegation', 'directory', 'person-mode', 'consent', 'binding', 'done')),
  device_id text,
  cursor text,
  PRIMARY KEY (org_id, id),
  CHECK ((scope = 'org') = (provider IS NULL)),
  CHECK ((state = 'complete') = (phase = 'done'))
);
CREATE UNIQUE INDEX IF NOT EXISTS device_withdrawals_active_scope_uidx
  ON device_withdrawals (org_id, scope, (coalesce(provider, ''))) WHERE state <> 'complete';
CREATE INDEX IF NOT EXISTS device_withdrawals_active_idx
  ON device_withdrawals (provider, org_id) WHERE state <> 'complete';

DROP POLICY IF EXISTS org_scope ON device_withdrawals;
CREATE POLICY org_scope ON device_withdrawals USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_withdrawals ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
