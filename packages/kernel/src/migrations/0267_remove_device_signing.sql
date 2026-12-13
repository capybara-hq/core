-- Protocol 9 is a drained cutover. Fence old writers and drain execution before migrating.
-- Keep audit events and permission_call_grants (including task-grant evidence) intact.
-- capybara:allow-destructive signature requests have no decision path after the protocol cutover
DELETE FROM approvals WHERE kind = 'signature';
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_kind_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_kind_check
  CHECK (kind IN ('tool', 'network', 'git', 'command', 'secure_input'));

-- capybara:allow-destructive undelivered signing jobs cannot run on protocol 9
DELETE FROM outbox WHERE queue = 'cap-kernel-maintenance' AND job_name IN (
  'device-host-consent-retry', 'device-project-epoch-renewal',
  'device-project-signature-reoffer', 'device-signed-ops'
);

-- A repeat must never revoke new decisions or drop the replacement table.
-- capybara:allow-destructive only discard legacy authority when the signed schema is present
DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema = current_schema()
             AND table_name = 'device_delegations' AND column_name = 'signature') THEN
    IF EXISTS (SELECT FROM device_host_services)
       OR EXISTS (SELECT FROM sandbox_operation_intents i
                  WHERE i.state IN ('admitted', 'dispatching', 'started-or-unknown', 'background-running')
                    AND EXISTS (SELECT FROM device_machines m
                                WHERE m.org_id = i.org_id AND m.device_id = i.device_id)) THEN
      RAISE EXCEPTION 'Drain device work and confirm host service stops before removing signing';
    END IF;
    UPDATE device_machines SET consent = NULL, consent_revision = NULL
      WHERE consent IS NOT NULL OR consent_revision IS NOT NULL;
    UPDATE conversation_device_directories SET revoked_at = now() WHERE revoked_at IS NULL;
    -- No live commands remain after draining. Preserve all previously owed kills.
    UPDATE device_private_hosts SET revoked_at = now(), kill_tags = '{}', kill_acked_at = now()
      WHERE revoked_at IS NULL;
    DROP TABLE IF EXISTS device_delegations;
  END IF;
END
$$;

-- capybara:allow-destructive old keys have no use after the drained protocol cutover
DROP TABLE IF EXISTS account_signing_keys;
-- capybara:allow-destructive old deliveries must never replay against new enrollments
DROP TABLE IF EXISTS device_signed_ops;
-- capybara:allow-destructive sequence removed with its delivery table
ALTER TABLE devices DROP COLUMN IF EXISTS signed_ops_last_seq;
-- capybara:allow-destructive the new protocol has no key report
ALTER TABLE device_machines DROP COLUMN IF EXISTS pinned_keys, DROP COLUMN IF EXISTS keys_revision;
-- capybara:allow-destructive ordinary approval evidence survives without its obsolete proof
ALTER TABLE approvals DROP COLUMN IF EXISTS signature;
-- capybara:allow-destructive all legacy directory permissions are retired above
ALTER TABLE conversation_device_directories DROP COLUMN IF EXISTS signature;
-- capybara:allow-destructive all legacy host permissions are retired above
ALTER TABLE device_private_hosts DROP COLUMN IF EXISTS signature;
-- capybara:allow-destructive retain the path for review and require new owner confirmation
ALTER TABLE device_projects DROP COLUMN IF EXISTS signature;
ALTER TABLE device_projects ADD COLUMN IF NOT EXISTS confirmed_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS devices_org_id_owner_uidx
  ON devices (org_id, id, owner_account_id);
CREATE UNIQUE INDEX IF NOT EXISTS device_machines_enrollment_uidx
  ON device_machines (org_id, device_id, account_id, id);

-- The row id is stable across continuous renewals. After a gap, retire it and issue a new id.
CREATE TABLE IF NOT EXISTS device_delegations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL,
  account_id text NOT NULL,
  conversation_id text,
  task_id text,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'object'),
  decision jsonb NOT NULL CHECK (jsonb_typeof(decision) = 'object'),
  starts_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  reminded_revision integer CHECK (reminded_revision BETWEEN 1 AND revision),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(conversation_id, task_id) = 1),
  CHECK (isfinite(starts_at) AND expires_at > starts_at AND expires_at <= starts_at +
    CASE WHEN task_id IS NULL THEN interval '24 hours' ELSE interval '720 hours' END),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  FOREIGN KEY (org_id, device_id, account_id) REFERENCES devices(org_id, id, owner_account_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, conversation_id) REFERENCES conversations(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, task_id) REFERENCES automations(org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS device_delegations_current_conversation_uidx
  ON device_delegations (org_id, device_id, conversation_id)
  WHERE conversation_id IS NOT NULL AND revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS device_delegations_current_task_uidx
  ON device_delegations (org_id, device_id, task_id)
  WHERE task_id IS NOT NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS device_delegations_expiry_idx ON device_delegations (expires_at)
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS device_delegations_org_account_idx ON device_delegations (org_id, account_id);
CREATE INDEX IF NOT EXISTS device_delegations_device_idx ON device_delegations (device_id);
CREATE INDEX IF NOT EXISTS device_delegations_conversation_idx
  ON device_delegations (org_id, conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS device_delegations_task_idx
  ON device_delegations (org_id, task_id) WHERE task_id IS NOT NULL;

-- A machine report is a ceiling only. The owner enables each switch separately and
-- approves exactly one files digest per service in the enrollment.
CREATE TABLE IF NOT EXISTS device_owner_consents (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL,
  account_id text NOT NULL,
  machine_id uuid NOT NULL,
  epoch text NOT NULL CHECK (epoch <> ''),
  kind text NOT NULL CHECK (kind IN ('outsideSandbox','hostServices','service')),
  service text CHECK (service <> ''),
  files_digest text CHECK (files_digest <> ''),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  decision jsonb NOT NULL CHECK (jsonb_typeof(decision) = 'object'),
  revoked_at timestamptz,
  revoked_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'service') = (service IS NOT NULL)),
  CHECK ((kind = 'service') = (files_digest IS NOT NULL)),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  FOREIGN KEY (org_id, device_id, account_id) REFERENCES devices(org_id, id, owner_account_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, device_id, account_id, machine_id)
    REFERENCES device_machines(org_id, device_id, account_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS device_owner_consents_live_uidx
  ON device_owner_consents (org_id, device_id, machine_id, epoch, kind, service) NULLS NOT DISTINCT
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS device_owner_consents_device_idx ON device_owner_consents (org_id, device_id);

CREATE TABLE IF NOT EXISTS device_person_modes (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL,
  account_id text NOT NULL,
  conversation_id text NOT NULL,
  agent text NOT NULL,
  mode text NOT NULL,
  root text NOT NULL CHECK (root <> ''),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  decision jsonb NOT NULL CHECK (jsonb_typeof(decision) = 'object'),
  revoked_at timestamptz,
  revoked_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  FOREIGN KEY (org_id, device_id, account_id) REFERENCES devices(org_id, id, owner_account_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, conversation_id) REFERENCES conversations(org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS device_person_modes_live_uidx
  ON device_person_modes (org_id, conversation_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS device_person_modes_device_idx ON device_person_modes (org_id, device_id);

-- Stop and refresh delivery must survive deletion of the original authority, target,
-- placement or enrollment. Keep the immutable dispatch identity on the binding itself.
CREATE TABLE IF NOT EXISTS device_work_bindings (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL,
  account_id text NOT NULL,
  instance_id text NOT NULL CHECK (instance_id <> ''),
  conversation_id text,
  task_id text,
  tag text CHECK (tag <> ''),
  service text CHECK (service <> ''),
  placement_id text CHECK (placement_id <> ''),
  tree_id text CHECK (tree_id <> ''),
  required_scope jsonb NOT NULL CHECK (jsonb_typeof(required_scope) = 'object'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  deadline timestamptz CHECK (isfinite(deadline)),
  status text NOT NULL CHECK (status IN ('admitted','dispatching','started-or-unknown',
    'background-running','running','stopping','stopped')),
  acked_revision integer CHECK (acked_revision BETWEEN 1 AND revision),
  stop_reason text,
  stopped_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  CHECK ((tag IS NOT NULL AND num_nonnulls(service, placement_id, tree_id) = 0)
      OR (tag IS NULL AND num_nonnulls(service, placement_id, tree_id) = 3)),
  CHECK ((status = 'stopped') = (stopped_at IS NOT NULL)),
  FOREIGN KEY (org_id, device_id, account_id) REFERENCES devices(org_id, id, owner_account_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS device_work_bindings_tag_uidx
  ON device_work_bindings (org_id, device_id, instance_id, tag) WHERE tag IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS device_work_bindings_tree_uidx
  ON device_work_bindings (org_id, device_id, instance_id, placement_id, tree_id) WHERE tree_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS device_work_bindings_repair_idx
  ON device_work_bindings (status, updated_at) WHERE status <> 'stopped';
CREATE INDEX IF NOT EXISTS device_work_bindings_conversation_idx
  ON device_work_bindings (org_id, conversation_id) WHERE conversation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS device_work_dependencies (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  binding_id text NOT NULL,
  authority_kind text NOT NULL CHECK (authority_kind <> ''),
  authority_id text NOT NULL CHECK (authority_id <> ''),
  revision integer NOT NULL CHECK (revision > 0),
  required_scope jsonb NOT NULL CHECK (jsonb_typeof(required_scope) = 'object'),
  expires_at timestamptz CHECK (isfinite(expires_at)),
  PRIMARY KEY (org_id, binding_id, authority_kind, authority_id),
  FOREIGN KEY (org_id, binding_id) REFERENCES device_work_bindings(org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS device_work_dependencies_authority_idx
  ON device_work_dependencies (org_id, authority_kind, authority_id, revision);

DROP POLICY IF EXISTS org_scope ON device_delegations;
CREATE POLICY org_scope ON device_delegations USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_delegations ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_scope ON device_owner_consents;
CREATE POLICY org_scope ON device_owner_consents USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_owner_consents ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_scope ON device_person_modes;
CREATE POLICY org_scope ON device_person_modes USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_person_modes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_scope ON device_work_bindings;
CREATE POLICY org_scope ON device_work_bindings USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_work_bindings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_scope ON device_work_dependencies;
CREATE POLICY org_scope ON device_work_dependencies USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_work_dependencies ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
