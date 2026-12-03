-- The target may disappear in the last batch. Its progress row survives for replay and reporting.
CREATE TABLE IF NOT EXISTS retention_work (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text REFERENCES orgs(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('purge','org-scan','platform-audit')),
  target text NOT NULL,
  generation integer NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'ready' CHECK (state IN ('ready','blocked','done')),
  blocked_reason text,
  cursor_id text,
  usage_cursor text,
  due_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((org_id IS NULL) = (kind = 'platform-audit')),
  UNIQUE (kind,target)
);
DROP POLICY IF EXISTS org_scope ON retention_work;
CREATE POLICY org_scope ON retention_work USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
CREATE INDEX IF NOT EXISTS retention_due ON retention_work (due_at,id) WHERE state <> 'done';

CREATE TABLE IF NOT EXISTS retention_coverage (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  usage_incomplete_since timestamptz,
  usage_incomplete_through timestamptz,
  runs_incomplete_through timestamptz,
  runs_incomplete_since timestamptz
);
DROP POLICY IF EXISTS org_scope ON retention_coverage;
CREATE POLICY org_scope ON retention_coverage USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

CREATE INDEX IF NOT EXISTS retention_tombstones ON conversations (deleted_at,id)
  WHERE deleted_at IS NOT NULL AND parent_conversation_id IS NULL;
CREATE INDEX IF NOT EXISTS retention_roots ON conversations (org_id,id) WHERE parent_conversation_id IS NULL;
CREATE INDEX IF NOT EXISTS retention_audit ON audit_events (org_id,at,id);
CREATE INDEX IF NOT EXISTS retention_usage ON model_usage (org_id,occurred_at,id)
  WHERE reported_at IS NOT NULL OR report_failed_at IS NULL;

-- Failed report jobs may leave Redis before the source's recovery hold expires.
CREATE TABLE IF NOT EXISTS usage_report_obligations (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  job_id text NOT NULL,
  PRIMARY KEY (org_id,job_id)
);
DROP POLICY IF EXISTS org_scope ON usage_report_obligations;
CREATE POLICY org_scope ON usage_report_obligations USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
