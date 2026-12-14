-- Keep the revision high-water mark across disconnects and empty replacements.
CREATE TABLE IF NOT EXISTS device_service_networks (
  org_id text NOT NULL,
  device_id text NOT NULL,
  account_id text NOT NULL,
  machine_id text NOT NULL,
  epoch text NOT NULL,
  service text NOT NULL CHECK (service = 'browser.browser'),
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  generation uuid NOT NULL,
  pending boolean NOT NULL,
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  provenance text NOT NULL,
  scopes jsonb NOT NULL CHECK (jsonb_typeof(scopes) = 'array' AND jsonb_array_length(scopes) <= 64),
  PRIMARY KEY (org_id, device_id, service),
  FOREIGN KEY (org_id, device_id, account_id)
    REFERENCES devices(org_id, id, owner_account_id) ON DELETE CASCADE
);
DROP POLICY IF EXISTS org_scope ON device_service_networks;
CREATE POLICY org_scope ON device_service_networks USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_service_networks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
