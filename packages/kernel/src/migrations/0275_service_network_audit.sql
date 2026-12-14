-- Preserve the confirmed lease while replacing the per-service intent.
ALTER TABLE device_service_networks
  ADD COLUMN IF NOT EXISTS confirmed jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS confirmed_until timestamptz,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

-- A run of contiguous identical host maps shares its dictionary. Keep each issue time.
CREATE TABLE IF NOT EXISTS device_service_network_history (
  org_id text NOT NULL,
  device_id text NOT NULL,
  account_id text NOT NULL,
  machine_id text NOT NULL,
  epoch text NOT NULL,
  first_revision bigint NOT NULL CHECK (first_revision > 0),
  last_revision bigint NOT NULL CHECK (last_revision >= first_revision),
  issued_ms jsonb NOT NULL CHECK (jsonb_array_length(issued_ms) = last_revision - first_revision + 1),
  scopes jsonb NOT NULL CHECK (jsonb_array_length(scopes) BETWEEN 1 AND 64),
  bytes integer NOT NULL CHECK (bytes > 0),
  last_issued_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, device_id, first_revision),
  FOREIGN KEY (org_id, device_id, account_id)
    REFERENCES devices(org_id, id, owner_account_id) ON DELETE CASCADE
);
DROP POLICY IF EXISTS org_scope ON device_service_network_history;
CREATE POLICY org_scope ON device_service_network_history USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_service_network_history ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS device_service_access_minutes (
  org_id text NOT NULL,
  device_id text NOT NULL,
  account_id text NOT NULL,
  minute bigint NOT NULL,
  count integer NOT NULL CHECK (count BETWEEN 1 AND 2048),
  flushed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, device_id, minute),
  FOREIGN KEY (org_id, device_id, account_id)
    REFERENCES devices(org_id, id, owner_account_id) ON DELETE CASCADE
);
DROP POLICY IF EXISTS org_scope ON device_service_access_minutes;
CREATE POLICY org_scope ON device_service_access_minutes USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_service_access_minutes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS device_service_access_events (
  org_id text NOT NULL,
  device_id text NOT NULL,
  account_id text NOT NULL,
  machine_id text NOT NULL,
  epoch text NOT NULL,
  revision bigint NOT NULL,
  scope_id uuid NOT NULL,
  host_index integer NOT NULL CHECK (host_index BETWEEN 0 AND 63),
  operation_id uuid NOT NULL,
  minute bigint NOT NULL,
  conversation_id text NOT NULL,
  host text NOT NULL,
  PRIMARY KEY (org_id, device_id, operation_id),
  FOREIGN KEY (org_id, device_id, minute)
    REFERENCES device_service_access_minutes(org_id, device_id, minute) ON DELETE CASCADE,
  FOREIGN KEY (org_id, device_id, account_id)
    REFERENCES devices(org_id, id, owner_account_id) ON DELETE CASCADE
);
DROP POLICY IF EXISTS org_scope ON device_service_access_events;
CREATE POLICY org_scope ON device_service_access_events USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_service_access_events ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS device_service_access_events_minute_idx
  ON device_service_access_events(org_id, device_id, minute);
