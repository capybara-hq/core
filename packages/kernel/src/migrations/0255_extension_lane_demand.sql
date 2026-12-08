-- Advisory capacity design demand record. Deployment serving groups have no org.
CREATE TABLE IF NOT EXISTS extension_lane_demand (
  plugin text NOT NULL,
  revision text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('org', 'deployment')),
  org_id text REFERENCES orgs(id) ON DELETE CASCADE,
  sampled_at timestamptz NOT NULL,
  unary_demand integer NOT NULL CHECK (unary_demand >= 0),
  stream_demand integer NOT NULL CHECK (stream_demand >= 0),
  CHECK ((mode = 'org') = (org_id IS NOT NULL)),
  CONSTRAINT extension_lane_demand_group UNIQUE NULLS NOT DISTINCT (plugin, revision, mode, org_id)
);

CREATE INDEX IF NOT EXISTS extension_lane_demand_sampled_at_idx ON extension_lane_demand (sampled_at);
CREATE INDEX IF NOT EXISTS extension_lane_demand_org_idx
  ON extension_lane_demand (org_id) WHERE org_id IS NOT NULL;

DROP POLICY IF EXISTS org_scope ON extension_lane_demand;
CREATE POLICY org_scope ON extension_lane_demand
  USING (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))))
  WITH CHECK (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))));
ALTER TABLE extension_lane_demand ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
