-- Capacity design section 3. A NULL org_id is the extension's deployment-wide override.
CREATE TABLE IF NOT EXISTS extension_capacity_overrides (
  plugin text NOT NULL,
  org_id text REFERENCES orgs(id) ON DELETE CASCADE,
  overrides jsonb NOT NULL CHECK (jsonb_typeof(overrides) = 'object'),
  CONSTRAINT extension_capacity_overrides_scope UNIQUE NULLS NOT DISTINCT (plugin, org_id)
);

CREATE INDEX IF NOT EXISTS extension_capacity_overrides_org_idx
  ON extension_capacity_overrides (org_id) WHERE org_id IS NOT NULL;

DROP POLICY IF EXISTS org_scope ON extension_capacity_overrides;
CREATE POLICY org_scope ON extension_capacity_overrides
  USING (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))))
  WITH CHECK (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))));
ALTER TABLE extension_capacity_overrides ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
