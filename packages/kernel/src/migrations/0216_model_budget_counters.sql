-- A bucket is the snapshot currency or the reason its tokens have no known price.
CREATE TABLE IF NOT EXISTS model_budget_org_usage (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  period_start date NOT NULL,
  bucket text NOT NULL CHECK (bucket ~ '^[A-Z]{3}$' OR bucket IN ('unpriced', 'unknown')),
  tokens bigint NOT NULL,
  amount numeric NOT NULL,
  shard smallint NOT NULL CHECK (shard BETWEEN 0 AND 15),
  PRIMARY KEY (org_id, period_start, bucket, shard)
);
DROP POLICY IF EXISTS org_scope ON model_budget_org_usage;
CREATE POLICY org_scope ON model_budget_org_usage USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

CREATE TABLE IF NOT EXISTS model_budget_member_usage (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  period_start date NOT NULL,
  bucket text NOT NULL CHECK (bucket ~ '^[A-Z]{3}$' OR bucket IN ('unpriced', 'unknown')),
  tokens bigint NOT NULL,
  amount numeric NOT NULL,
  PRIMARY KEY (org_id, account_id, period_start, bucket)
);
DROP POLICY IF EXISTS org_scope ON model_budget_member_usage;
CREATE POLICY org_scope ON model_budget_member_usage USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
