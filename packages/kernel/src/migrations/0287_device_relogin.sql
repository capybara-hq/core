-- One durable decision per proposed local device replacement. The decision outlives the session,
-- the approval deadline, Redis and the machine history. Only the org has a foreign key: its
-- cascade never establishes ownership, which the personal device row supplies.
CREATE TABLE IF NOT EXISTS device_relogin (
  candidate_hash text PRIMARY KEY CHECK (candidate_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  code_hash text NOT NULL UNIQUE CHECK (code_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL,
  predecessor_id uuid NOT NULL,
  successor_id uuid CHECK (successor_id <> predecessor_id),
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'cancelled', 'committed')),
  -- Approval details exist only while the decision is pending.
  account_id text,
  session_id text,
  provider text,
  machine jsonb,
  expires_at timestamptz,
  CHECK ((outcome = 'committed') = (successor_id IS NOT NULL)),
  CHECK (num_nonnulls(account_id, session_id, provider, machine, expires_at)
    = CASE WHEN outcome = 'pending' THEN 5 ELSE 0 END)
);
CREATE INDEX IF NOT EXISTS device_relogin_device_idx
  ON device_relogin (org_id, device_id, candidate_hash);
-- Deployment-wide blocker lookups by device and by either machine, and the org-scoped purge
-- lookups by the account and session a pending decision names.
CREATE INDEX IF NOT EXISTS device_relogin_device_id_idx ON device_relogin (device_id);
CREATE INDEX IF NOT EXISTS device_relogin_predecessor_idx ON device_relogin (predecessor_id);
CREATE INDEX IF NOT EXISTS device_relogin_successor_idx ON device_relogin (successor_id)
  WHERE successor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS device_relogin_account_idx ON device_relogin (org_id, account_id)
  WHERE account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS device_relogin_session_idx ON device_relogin (org_id, session_id)
  WHERE session_id IS NOT NULL;

DROP POLICY IF EXISTS org_scope ON device_relogin;
CREATE POLICY org_scope ON device_relogin USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_relogin ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
