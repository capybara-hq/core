-- One generation per plugin and organization. The outbox uses the generation in each job ID.
CREATE TABLE IF NOT EXISTS plugin_effect_work (
  item_id uuid NOT NULL REFERENCES catalog_items(id) ON DELETE RESTRICT,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  generation bigint NOT NULL CHECK (generation > 0),
  state text NOT NULL CHECK (state IN ('pending', 'settled')),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (item_id, org_id)
);

CREATE INDEX IF NOT EXISTS plugin_effect_work_org_idx ON plugin_effect_work (org_id, item_id);
CREATE INDEX IF NOT EXISTS plugin_effect_work_pending_idx
  ON plugin_effect_work (updated_at, item_id, org_id) WHERE state = 'pending';

DROP POLICY IF EXISTS org_scope ON plugin_effect_work;
CREATE POLICY org_scope ON plugin_effect_work
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE plugin_effect_work ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
