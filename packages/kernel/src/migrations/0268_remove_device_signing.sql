-- Protocol 9 fences old writers. Outstanding work settles separately for each machine.
-- Keep audit events and permission_call_grants (including task-grant evidence) intact.

-- Hold the approval table lock through both the snapshot and deletion.
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_kind_check;

-- Removing the last ask must not leave a waiting run without a timeout target.
-- Match RunResume's other waits. The existing run-stop job finishes the run through
-- Waits.abortWaiting and RunFinish, including checkpoint and child cleanup.
WITH pending AS (
  SELECT a.org_id, a.conversation_id, a.run_id, a.id, a.call_id, a.tool_key, r.status,
    coalesce(e.payload->'step', '0'::jsonb) AS step
  FROM approvals a
  JOIN conversations c ON c.id = a.conversation_id AND c.org_id = a.org_id
  JOIN runs r ON r.id = a.run_id AND r.conversation_id = c.id
  LEFT JOIN conversation_events e ON e.conversation_id = c.id AND e.run_id = r.id
    AND e.idem_key = 'approval_requested:' || a.id
  WHERE a.kind = 'signature' AND a.status = 'pending'
), stopping AS (
  SELECT DISTINCT p.org_id, p.conversation_id, p.run_id FROM pending p
  WHERE p.status = 'waiting'
    AND NOT EXISTS (SELECT FROM approvals a WHERE a.run_id = p.run_id
                    AND a.status = 'pending' AND a.kind <> 'signature')
    AND NOT EXISTS (SELECT FROM questions q WHERE q.run_id = p.run_id AND q.status = 'pending')
    AND NOT EXISTS (SELECT FROM subagent_dispatches d JOIN runs child ON child.id = d.child_run_id
                    WHERE d.parent_run_id = p.run_id AND d.for_skill
                      AND child.status IN ('queued','running','waiting'))
), stop_jobs AS (
  INSERT INTO outbox (queue, job_name, job_id, data, org_id)
  SELECT 'cap-kernel-maintenance', 'run-stop', 'run-stop-' || run_id,
    jsonb_build_object('conversationId', conversation_id, 'runId', run_id), org_id
  FROM stopping ON CONFLICT (queue, job_id) WHERE dead_at IS NULL DO NOTHING
), events AS (
  -- ToolPipeline.runStep skips calls with a recorded result. Even a run resumed by
  -- an independent wait cannot retry the retired call. Never create a tool approval.
  SELECT org_id, conversation_id, run_id, 0 AS priority, 'approval_decided' AS type,
    'approval_decided:' || id AS idem_key,
    jsonb_build_object('approvalId', id, 'callId', call_id,
                       'decision', 'cancelled', 'byAccountId', NULL) AS payload
  FROM pending
  UNION ALL
  SELECT org_id, conversation_id, run_id, 1, 'tool_result', 'tool_result:' || run_id || ':' || call_id,
    jsonb_build_object('step', step, 'callId', call_id, 'toolKey', tool_key, 'isError', true,
                       'content', 'The pending device approval was cancelled during upgrade.')
  FROM pending WHERE status IN ('waiting','running','queued')
  UNION ALL
  -- abortWaiting normally finds the remaining calls through the removed approval's step.
  SELECT p.org_id, p.conversation_id, p.run_id, 2, 'tool_result',
    'tool_result:' || p.run_id || ':' || (b->>'id'),
    jsonb_build_object('step', p.step, 'callId', b->>'id', 'toolKey', b->>'name', 'isError', true,
                       'content', 'The run was stopped before this tool call was executed.')
  FROM pending p JOIN stopping s USING (org_id, conversation_id, run_id)
  JOIN conversation_events e ON e.conversation_id = p.conversation_id AND e.run_id = p.run_id
    AND e.idem_key = 'assistant:' || p.run_id || ':' || p.step::text
  CROSS JOIN LATERAL jsonb_array_elements(e.payload->'content') b
  WHERE b->>'type' = 'tool_call' AND b->>'id' IS NOT NULL
), fresh AS (
  SELECT DISTINCT ON (conversation_id, idem_key) * FROM events e
  WHERE NOT EXISTS (SELECT FROM conversation_events old
                    WHERE old.conversation_id = e.conversation_id AND old.idem_key = e.idem_key)
  ORDER BY conversation_id, idem_key, priority
), positions AS (
  UPDATE conversations c SET last_seq = c.last_seq + f.n, updated_at = now()
  FROM (SELECT conversation_id, count(*) AS n FROM fresh GROUP BY conversation_id) f
  WHERE c.id = f.conversation_id RETURNING c.id, c.org_id, c.last_seq, c.last_seq - f.n AS base
), delivery AS (
  INSERT INTO outbox (queue, job_name, job_id, data, org_id)
  SELECT 'cap-kernel-channels', 'deliver', 'deliver-' || p.id || '-' || p.last_seq,
    jsonb_build_object('conversationId', p.id), p.org_id
  FROM positions p JOIN channel_deliveries d ON d.conversation_id = p.id
  ON CONFLICT (queue, job_id) WHERE dead_at IS NULL DO NOTHING
)
INSERT INTO conversation_events (org_id, conversation_id, run_id, seq, type, idem_key, payload)
SELECT f.org_id, f.conversation_id, f.run_id,
  p.base + row_number() OVER (PARTITION BY f.conversation_id ORDER BY f.priority, f.idem_key),
  f.type, f.idem_key, f.payload
FROM fresh f JOIN positions p ON p.id = f.conversation_id;

-- capybara:allow-destructive signature requests have no decision path after the protocol cutover
DELETE FROM approvals WHERE kind = 'signature';
ALTER TABLE approvals ADD CONSTRAINT approvals_kind_check
  CHECK (kind IN ('tool', 'network', 'git', 'command', 'secure_input'));

-- capybara:allow-destructive undelivered signing jobs cannot run on protocol 9
DELETE FROM outbox WHERE queue = 'cap-kernel-maintenance' AND job_name IN (
  'device-host-consent-retry', 'device-project-epoch-renewal',
  'device-project-signature-reoffer', 'device-signed-ops'
);

-- The prior boot is a snapshot. A reconnect must not overwrite the settlement baseline.
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS legacy_settlement_fence uuid;
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS legacy_settlement_boot_id text;
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS legacy_settlement_attempt uuid;
CREATE INDEX IF NOT EXISTS device_machines_unsettled_idx ON device_machines (org_id, device_id)
  WHERE legacy_settlement_fence IS NOT NULL;

-- A repeat must never revoke new decisions or drop the replacement table.
-- capybara:allow-destructive only discard legacy authority when the signed schema is present
DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema = current_schema()
             AND table_name = 'device_delegations' AND column_name = 'signature') THEN
    -- Stop debt remains until the authenticated machine proves settlement. Serialize the
    -- snapshot with legacy writers, including commands still being handed to the provider.
    LOCK TABLE device_machines, sandbox_operation_intents, background_tasks, device_private_hosts,
      device_host_services IN SHARE ROW EXCLUSIVE MODE;
    UPDATE device_host_services SET stop_owed_at = now() WHERE stop_owed_at IS NULL;

    UPDATE sandbox_operation_intents i
      SET state = 'revoked', outcome_unknown = true, revoke_acknowledged = false, updated_at = now()
      WHERE (i.state IN ('pending','admitted','dispatching','started-or-unknown','background-running')
             OR (i.state = 'revoked' AND NOT i.revoke_acknowledged AND NOT i.outcome_unknown))
        AND EXISTS (SELECT FROM device_machines m WHERE m.org_id = i.org_id AND m.device_id = i.device_id);

    UPDATE background_tasks t
      SET launch_state = 'cancel-pending', cancel_requested_at = coalesce(t.cancel_requested_at, now())
      FROM sandbox_operation_intents i
      WHERE i.org_id = t.org_id AND i.device_id = t.device_id AND i.operation_id = t.operation_id
        AND t.launch_state IN ('dispatched','acknowledged')
        AND i.state = 'revoked' AND NOT i.revoke_acknowledged
        AND EXISTS (SELECT FROM device_machines m WHERE m.org_id = i.org_id AND m.device_id = i.device_id);

    -- Legacy execution tags were operation ids. Preserve previously captured kill lists
    -- even when their intent rows have since been pruned. File operations have no tag.
    UPDATE device_private_hosts h
      SET revoked_at = now(), kill_acked_at = NULL, kill_tags = ARRAY(
        SELECT i.operation_id FROM sandbox_operation_intents i
        WHERE i.org_id = h.org_id AND i.device_id = h.device_id
          AND i.method IN ('exec','backgroundStart') AND i.state = 'revoked' AND NOT i.revoke_acknowledged
        ORDER BY i.operation_id
      )
      WHERE h.revoked_at IS NULL;

    -- One fence for owner retirement even when logged out or replaced. Only a sole
    -- original enrollment can supply the boot baseline for automatic settlement.
    -- An older obligation also rules out the remaining enrollment, even if
    -- the prior account and its revoked credential have already been erased.
    WITH debts AS (
      SELECT org_id, device_id, created_at FROM device_host_services
      UNION ALL SELECT org_id, device_id, created_at FROM device_private_hosts WHERE kill_acked_at IS NULL
      UNION ALL SELECT org_id, device_id, created_at FROM sandbox_operation_intents
        WHERE state = 'revoked' AND NOT revoke_acknowledged
    ), affected AS (
      SELECT org_id, device_id, min(created_at) AS oldest FROM debts GROUP BY org_id, device_id
    ), enrollment AS (
      SELECT DISTINCT ON (m.org_id, m.device_id) m.id, affected.oldest,
        count(*) OVER (PARTITION BY m.org_id, m.device_id) AS enrollments
      FROM device_machines m JOIN affected USING (org_id, device_id)
      ORDER BY m.org_id, m.device_id, (m.revoked_at IS NULL) DESC, m.created_at DESC, m.id DESC
    )
    UPDATE device_machines m SET legacy_settlement_fence = gen_random_uuid(),
      legacy_settlement_boot_id = CASE WHEN e.enrollments = 1 AND m.revoked_at IS NULL
        AND m.created_at <= e.oldest THEN m.boot_id END
      FROM enrollment e WHERE m.id = e.id AND m.legacy_settlement_fence IS NULL;

    -- Re-owe existing stops too. A pending job already carrying the same identity suffices.
    INSERT INTO outbox (queue, job_name, job_id, data, org_id)
    SELECT 'cap-kernel-maintenance', 'device-host-services-stop',
      'dhs-stop-' || org_id || '-any-' || device_id || '-' ||
        (extract(epoch FROM max(stop_owed_at)) * 1000000)::bigint::text,
      jsonb_build_object('orgId', org_id, 'deviceId', device_id), org_id
    FROM device_host_services GROUP BY org_id, device_id
    ON CONFLICT (queue, job_id) WHERE dead_at IS NULL DO NOTHING;

    INSERT INTO outbox (queue, job_name, job_id, data, org_id)
    SELECT 'cap-kernel-maintenance', 'device-private-host-revoke',
      'device-private-host-revoke-' || id,
      jsonb_build_object('orgId', org_id, 'deviceId', device_id, 'hostId', id), org_id
    FROM device_private_hosts WHERE kill_acked_at IS NULL
    ON CONFLICT (queue, job_id) WHERE dead_at IS NULL DO NOTHING;

    INSERT INTO outbox (queue, job_name, job_id, data, org_id)
    SELECT 'cap-kernel-maintenance', 'sandbox-operation-revoke',
      'sandbox-operation-revoke-' || i.operation_id,
      jsonb_build_object('orgId', i.org_id, 'operationId', i.operation_id), i.org_id
    FROM sandbox_operation_intents i WHERE i.state = 'revoked' AND NOT i.revoke_acknowledged
      AND EXISTS (SELECT FROM device_machines m WHERE m.org_id = i.org_id AND m.device_id = i.device_id)
    ON CONFLICT (queue, job_id) WHERE dead_at IS NULL DO NOTHING;

    UPDATE device_machines SET consent = NULL, consent_revision = NULL
      WHERE consent IS NOT NULL OR consent_revision IS NOT NULL;
    UPDATE conversation_device_directories SET revoked_at = now() WHERE revoked_at IS NULL;
    DROP TABLE IF EXISTS device_delegations;
  END IF;
END
$$;

-- capybara:allow-destructive old keys have no use after the protocol cutover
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
