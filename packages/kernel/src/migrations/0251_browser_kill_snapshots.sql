-- Deployment-wide evidence awaiting report generation. Account and org erasure redact the payload.
CREATE TABLE IF NOT EXISTS extension_kill_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  evidence jsonb NOT NULL
);

-- The notification audience is separate from erasable report evidence and queue payloads.
CREATE TABLE IF NOT EXISTS extension_kill_notification_orgs (
  job_id text NOT NULL,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  PRIMARY KEY (org_id, job_id)
);
CREATE INDEX IF NOT EXISTS extension_kill_notification_orgs_job_idx
  ON extension_kill_notification_orgs (job_id);

DROP POLICY IF EXISTS org_scope ON extension_kill_notification_orgs;
CREATE POLICY org_scope ON extension_kill_notification_orgs
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE extension_kill_notification_orgs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
