-- The fence survives allocation replacement. A lost writer leaves an uncertain policy:
-- a successor must kill on both sides of the next update.
CREATE TABLE IF NOT EXISTS device_e2b_network (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  fence bigint NOT NULL DEFAULT -1,
  policy text,
  writer uuid,
  pending bigint,
  expires_at timestamptz,
  PRIMARY KEY (org_id,device_id),
  CHECK ((writer IS NULL) = (expires_at IS NULL) AND (writer IS NULL) = (pending IS NULL))
);
DROP POLICY IF EXISTS org_scope ON device_e2b_network;
CREATE POLICY org_scope ON device_e2b_network USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_e2b_network ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS device_e2b_tags (
  org_id text NOT NULL,
  device_id text NOT NULL,
  tag text NOT NULL,
  stopped boolean NOT NULL,
  PRIMARY KEY (org_id,device_id,tag),
  FOREIGN KEY (org_id,device_id) REFERENCES device_e2b_network(org_id,device_id) ON DELETE CASCADE
);
DROP POLICY IF EXISTS org_scope ON device_e2b_tags;
CREATE POLICY org_scope ON device_e2b_tags USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_e2b_tags ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
