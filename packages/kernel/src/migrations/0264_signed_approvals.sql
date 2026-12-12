-- Signing keys registered by an account, independently of the keys pinned by any device.
CREATE TABLE IF NOT EXISTS account_signing_keys (
  key_id text PRIMARY KEY,
  org_id text NOT NULL,
  account_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('webauthn', 'app')),
  alg integer NOT NULL,
  public_key_spki text NOT NULL,
  credential_id text,
  client_name text NOT NULL,
  sign_count bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE INDEX IF NOT EXISTS account_signing_keys_live_account_idx
  ON account_signing_keys (account_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS account_signing_keys_org_account_idx
  ON account_signing_keys (org_id, account_id);

DROP POLICY IF EXISTS org_scope ON account_signing_keys;
CREATE POLICY org_scope ON account_signing_keys
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE account_signing_keys ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- A signed delegation grants scope to one conversation or one automation.
CREATE TABLE IF NOT EXISTS device_delegations (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  account_id text NOT NULL,
  conversation_id text,
  task_id text,
  statement jsonb NOT NULL,
  signature jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(conversation_id, task_id) = 1)
);

CREATE INDEX IF NOT EXISTS device_delegations_org_account_idx
  ON device_delegations (org_id, account_id);
CREATE INDEX IF NOT EXISTS device_delegations_device_idx ON device_delegations (device_id);

DROP POLICY IF EXISTS org_scope ON device_delegations;
CREATE POLICY org_scope ON device_delegations
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_delegations ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- Signed operations owed to the machine in sequence order.
CREATE TABLE IF NOT EXISTS device_signed_ops (
  org_id text NOT NULL,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  seq bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('revocations', 'record')),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  acked_at timestamptz,
  failed_reason text,
  PRIMARY KEY (device_id, seq)
);

CREATE INDEX IF NOT EXISTS device_signed_ops_org_idx ON device_signed_ops (org_id);

DROP POLICY IF EXISTS org_scope ON device_signed_ops;
CREATE POLICY org_scope ON device_signed_ops
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_signed_ops ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

ALTER TABLE approvals ADD COLUMN IF NOT EXISTS signature jsonb;
ALTER TABLE conversation_device_directories ADD COLUMN IF NOT EXISTS signature jsonb;
ALTER TABLE device_projects ADD COLUMN IF NOT EXISTS signature jsonb;

-- The pinned keys reported by the machine and the revision of that report.
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS pinned_keys jsonb;
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS keys_revision jsonb;
