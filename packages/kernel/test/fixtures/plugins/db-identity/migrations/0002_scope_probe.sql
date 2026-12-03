CREATE TABLE IF NOT EXISTS tenant_values (
  org_id text PRIMARY KEY,
  label text NOT NULL
);
CREATE TABLE IF NOT EXISTS observations (
  org_id text NOT NULL,
  boundary text NOT NULL,
  label text NOT NULL,
  PRIMARY KEY (org_id, boundary)
);

CREATE POLICY org_scope ON tenant_values USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
CREATE POLICY org_scope ON observations USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
