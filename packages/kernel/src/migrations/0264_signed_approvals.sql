-- Signing keys registered by an account, independently of the keys pinned by any device.
CREATE TABLE IF NOT EXISTS account_signing_keys (
  key_id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  account_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('webauthn', 'app')),
  alg integer NOT NULL,
  public_key_spki text NOT NULL CHECK (octet_length(public_key_spki) <= 4096),
  credential_id text,
  client_name text NOT NULL CHECK (octet_length(client_name) <= 200),
  sign_count bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CHECK ((kind = 'webauthn') = (credential_id IS NOT NULL))
);

COMMENT ON COLUMN account_signing_keys.key_id IS
  'Server-generated random UUID stored as text; never derived from a client-supplied credential ID.';

CREATE INDEX IF NOT EXISTS account_signing_keys_live_account_idx
  ON account_signing_keys (account_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS account_signing_keys_org_account_idx
  ON account_signing_keys (org_id, account_id);
CREATE UNIQUE INDEX IF NOT EXISTS account_signing_keys_live_org_credential_uidx
  ON account_signing_keys (org_id, credential_id)
  WHERE credential_id IS NOT NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS account_signing_keys_live_credential_idx
  ON account_signing_keys (credential_id)
  WHERE credential_id IS NOT NULL AND revoked_at IS NULL;

DROP POLICY IF EXISTS org_scope ON account_signing_keys;
CREATE POLICY org_scope ON account_signing_keys
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE account_signing_keys ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- A signed delegation grants scope to one conversation or one automation.
-- Include the org in each target FK so a cascade cannot remove another org's delegation.
CREATE UNIQUE INDEX IF NOT EXISTS conversations_org_id_id_uidx ON conversations (org_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS automations_org_id_id_uidx ON automations (org_id, id);

CREATE TABLE IF NOT EXISTS device_delegations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  account_id text NOT NULL,
  conversation_id text,
  task_id text,
  statement jsonb NOT NULL CHECK (octet_length(statement::text) <= 16384),
  signature jsonb NOT NULL CHECK (octet_length(signature::text) <= 2048),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(conversation_id, task_id) = 1),
  CHECK (expires_at > created_at),
  FOREIGN KEY (org_id, conversation_id) REFERENCES conversations(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, task_id) REFERENCES automations(org_id, id) ON DELETE CASCADE
);

-- One current statement per device and target. Replacement retires the old statement
-- in the same transaction, even when its signature has already expired.
CREATE UNIQUE INDEX IF NOT EXISTS device_delegations_current_conversation_uidx
  ON device_delegations (org_id, device_id, conversation_id)
  WHERE conversation_id IS NOT NULL AND revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS device_delegations_current_task_uidx
  ON device_delegations (org_id, device_id, task_id)
  WHERE task_id IS NOT NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS device_delegations_live_key_idx
  ON device_delegations (org_id, (signature->>'keyId')) WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS device_delegations_org_account_idx
  ON device_delegations (org_id, account_id);
CREATE INDEX IF NOT EXISTS device_delegations_device_idx ON device_delegations (device_id);
CREATE INDEX IF NOT EXISTS device_delegations_conversation_idx
  ON device_delegations (org_id, conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS device_delegations_task_idx
  ON device_delegations (org_id, task_id) WHERE task_id IS NOT NULL;

DROP POLICY IF EXISTS org_scope ON device_delegations;
CREATE POLICY org_scope ON device_delegations
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_delegations ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- Signed operations owed to the machine in sequence order.
CREATE TABLE IF NOT EXISTS device_signed_ops (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  seq bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('revocations', 'record', 'remember')),
  payload jsonb NOT NULL CHECK (octet_length(payload::text) <= 16384),
  created_at timestamptz NOT NULL DEFAULT now(),
  acked_at timestamptz,
  failed_reason text,
  host_retry_request_id text,
  host_retry_claimed_at timestamptz,
  PRIMARY KEY (device_id, seq)
);

CREATE INDEX IF NOT EXISTS device_signed_ops_stalled_idx
  ON device_signed_ops (org_id, device_id, seq, created_at)
  WHERE acked_at IS NULL AND failed_reason IS NULL;

CREATE INDEX IF NOT EXISTS device_signed_ops_org_idx ON device_signed_ops (org_id);

DROP POLICY IF EXISTS org_scope ON device_signed_ops;
CREATE POLICY org_scope ON device_signed_ops
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_signed_ops ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- Allocate with UPDATE devices SET signed_ops_last_seq = signed_ops_last_seq + 1
-- WHERE org_id = $1 AND id = $2 RETURNING signed_ops_last_seq, in the same transaction
-- as inserting the signed operation and its outbox row. Pruning acknowledged rows leaves
-- this counter intact.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS signed_ops_last_seq bigint NOT NULL DEFAULT 0;

-- These columns hold the full SignedApproval envelope, including the statement.
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS signature jsonb
  CHECK (octet_length(signature::text) <= 20480);
ALTER TABLE conversation_device_directories ADD COLUMN IF NOT EXISTS signature jsonb
  CHECK (octet_length(signature::text) <= 20480);
ALTER TABLE device_projects ADD COLUMN IF NOT EXISTS signature jsonb
  CHECK (octet_length(signature::text) <= 20480);
ALTER TABLE device_private_hosts DROP CONSTRAINT IF EXISTS device_private_hosts_signature_size;
ALTER TABLE device_private_hosts ADD CONSTRAINT device_private_hosts_signature_size
  CHECK (octet_length(signature::text) <= 20480);

-- The pinned keys reported by the machine and the revision of that report.
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS pinned_keys jsonb;
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS keys_revision jsonb;

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_kind_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_kind_check
  CHECK (kind IN ('tool', 'network', 'git', 'command', 'secure_input', 'signature'));

-- A task delegation settles only the crossing recorded in the review event.
ALTER TABLE permission_call_grants DROP CONSTRAINT IF EXISTS permission_call_grants_source_check;
ALTER TABLE permission_call_grants ADD CONSTRAINT permission_call_grants_source_check
  CHECK (source IN ('human', 'review-model', 'full-access', 'task-grant')) NOT VALID;
ALTER TABLE permission_call_grants VALIDATE CONSTRAINT permission_call_grants_source_check;
-- the evidence shape of each source (0150 created it unnamed: PostgreSQL named it `_check`)
ALTER TABLE permission_call_grants DROP CONSTRAINT IF EXISTS permission_call_grants_check;
ALTER TABLE permission_call_grants DROP CONSTRAINT IF EXISTS permission_call_grants_evidence_check;
ALTER TABLE permission_call_grants ADD CONSTRAINT permission_call_grants_evidence_check
  CHECK ((source = 'human' AND approval_id IS NOT NULL AND decided_by IS NOT NULL AND review_event_seq IS NULL)
    OR (source IN ('review-model', 'full-access', 'task-grant') AND approval_id IS NULL AND decided_by IS NULL
      AND review_event_seq IS NOT NULL)) NOT VALID;
ALTER TABLE permission_call_grants VALIDATE CONSTRAINT permission_call_grants_evidence_check;
