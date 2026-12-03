ALTER TABLE accounts ADD COLUMN IF NOT EXISTS erasure_requested boolean NOT NULL DEFAULT false;

-- Operation receipts survive the removal of their targets. A completed receipt has no target.
CREATE TABLE IF NOT EXISTS data_erasure_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('org', 'account')),
  org_id text,
  target_id text,
  generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  stage text NOT NULL DEFAULT 'pending' CHECK (stage IN ('pending', 'blocked', 'roots', 'objects', 'rows', 'prefix', 'late', 'account-orgs', 'account-external', 'account-final', 'done')),
  blocked_reason text,
  scope_boundaries text[] NOT NULL DEFAULT ARRAY[]::text[],
  progress jsonb CHECK (jsonb_typeof(progress) = 'object'),
  due_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (kind, target_id),
  CHECK (scope_boundaries <@ ARRAY['third-party-conversation-content']::text[]),
  CHECK (kind = 'account' OR cardinality(scope_boundaries) = 0),
  CHECK ((stage = 'done') = (target_id IS NULL)),
  CHECK ((stage = 'done') = (completed_at IS NOT NULL)),
  CHECK (stage <> 'done' OR (blocked_reason IS NULL AND progress IS NULL)),
  CHECK ((kind = 'account' AND org_id IS NULL) OR
         (kind = 'org' AND org_id IS NOT DISTINCT FROM target_id))
);
DROP POLICY IF EXISTS org_scope ON data_erasure_requests;
CREATE POLICY org_scope ON data_erasure_requests USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
CREATE INDEX IF NOT EXISTS data_erasure_due ON data_erasure_requests (due_at, id) WHERE stage <> 'done';
CREATE INDEX IF NOT EXISTS data_erasure_completed ON data_erasure_requests (completed_at, id) WHERE stage = 'done';

-- Preserve shared records when an erased account was their historical author.
ALTER TABLE agent_versions ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE api_tokens ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE channel_connections ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE invitations ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE eval_runs ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE eval_sets ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE eval_cases ALTER COLUMN added_by DROP NOT NULL;
ALTER TABLE device_projects ALTER COLUMN created_by DROP NOT NULL;

-- Written only after the bound provider acknowledged both instance and file destruction.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS files_destroyed_at timestamptz;
