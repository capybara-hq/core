-- One row denies one extension's provider of one point. Missing rows allow the provider,
-- subject to the extension's existing admission and the caller's org eligibility.
CREATE TABLE IF NOT EXISTS platform_capability_denials (
  point text NOT NULL,
  extension text NOT NULL,
  PRIMARY KEY (point, extension)
);

CREATE TABLE IF NOT EXISTS org_capability_denials (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  point text NOT NULL,
  extension text NOT NULL,
  PRIMARY KEY (org_id, point, extension)
);

DROP POLICY IF EXISTS org_scope ON org_capability_denials;
CREATE POLICY org_scope ON org_capability_denials
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE org_capability_denials ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
