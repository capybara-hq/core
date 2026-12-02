-- Contract the storage left behind by the pre-release reader and writer removals.
-- 0208 already converted permission settings and 0210 verified any history export receipt.

-- These are the two tables whose metadata is about to be contracted.
LOCK TABLE attachments, file_shares IN ACCESS EXCLUSIVE MODE;

-- capybara:allow-destructive Block the contract if the earlier copy did not carry forward still-live file or share metadata.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM attachments a
    WHERE a.purpose = 'chat' AND a.status IN ('ready', 'pending')
      AND (a.expires_at IS NULL OR a.expires_at > now() OR a.conversation_id IS NOT NULL)
      AND NOT EXISTS (
        SELECT FROM files f
        WHERE f.id = a.id AND f.org_id = a.org_id AND f.account_id = a.account_id
          AND (f.status = 'deleted' OR (a.status = 'pending' AND f.staging_key = a.object_key)
            OR (f.blob_id IS NOT NULL AND (a.conversation_id IS NULL OR EXISTS (
              SELECT FROM conversation_files cf
              WHERE cf.conversation_id = a.conversation_id AND cf.file_id = f.id
                AND cf.org_id = a.org_id
            ))))
      )
  ) THEN
    RAISE EXCEPTION '0211 has live chat attachments without migrated library metadata. Follow the pre-release cleanup release notes.';
  END IF;

  IF EXISTS (
    SELECT FROM file_shares
    WHERE object_key IS NOT NULL AND blob_id IS NULL AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > now())
  ) THEN
    RAISE EXCEPTION '0211 has live shares without a migrated blob. Follow the pre-release cleanup release notes.';
  END IF;
END
$$;

-- capybara:allow-destructive Only the retired SID launcher wrote these tasks. Managed reservations keep their exact execution state.
DELETE FROM background_tasks WHERE launch_state = 'legacy';

-- capybara:allow-destructive Remove SID-only fields and checks whose writers were removed before the contract.
ALTER TABLE background_tasks
  DROP COLUMN IF EXISTS sid,
  DROP COLUMN IF EXISTS kill_pending,
  DROP COLUMN IF EXISTS legacy_dispatch,
  DROP COLUMN IF EXISTS legacy_dispatch_provider,
  DROP COLUMN IF EXISTS legacy_dispatch_generation,
  ALTER COLUMN launch_state DROP DEFAULT,
  DROP CONSTRAINT IF EXISTS background_tasks_launch_state_check,
  DROP CONSTRAINT IF EXISTS background_tasks_managed_reservation_check,
  DROP CONSTRAINT IF EXISTS background_tasks_managed_dispatch_check;

ALTER TABLE background_tasks
  ADD CONSTRAINT background_tasks_launch_state_check
    CHECK (launch_state IN ('pending', 'dispatched', 'acknowledged', 'cancel-pending', 'terminal')),
  ADD CONSTRAINT background_tasks_managed_reservation_check
    CHECK (operation_id IS NOT NULL AND working_root IS NOT NULL AND retain_until IS NOT NULL
      AND left(output_path, 1) = '/'),
  ADD CONSTRAINT background_tasks_managed_dispatch_check
    CHECK (launch_state IN ('pending', 'terminal')
      OR (input_digest IS NOT NULL AND run_execution_id IS NOT NULL AND task_tag IS NOT NULL
        AND instance_id IS NOT NULL AND instance_provider IS NOT NULL
        AND instance_provider_version IS NOT NULL AND instance_generation IS NOT NULL
        AND profile_revision IS NOT NULL AND ceiling_revision IS NOT NULL));

-- capybara:allow-destructive Replace the managed-call partial index with the same uniqueness over all remaining tasks.
DROP INDEX IF EXISTS background_tasks_managed_call_idx;
CREATE UNIQUE INDEX IF NOT EXISTS background_tasks_managed_call_idx ON background_tasks (run_id, call_id);

-- capybara:allow-destructive 0208 carried forward the inherited network restrictions. The report-driven runtime has no snapshot readers.
ALTER TABLE devices
  DROP COLUMN IF EXISTS owner_full_access,
  DROP COLUMN IF EXISTS outer_network,
  DROP COLUMN IF EXISTS permission_migration,
  DROP COLUMN IF EXISTS permission_reconcile_required;

-- capybara:allow-destructive Obsolete per-conversation sandbox records. The device instances and their storage remain.
DROP TABLE IF EXISTS sandboxes;
-- capybara:allow-destructive The legacy launch freeze has no writers or readers after retirement removal.
DROP TABLE IF EXISTS legacy_launch_freeze;
-- capybara:allow-destructive Retire obsolete proof membership and its trigger before dropping the referenced obligations.
DROP TABLE IF EXISTS device_retirement_members;
-- capybara:allow-destructive The proof trigger belonged only to the removed retirement members.
DROP FUNCTION IF EXISTS reopen_local_retirement_proof();
-- capybara:allow-destructive The old retirement ledger no longer owns cleanup. Keep device_instance_destructions for live reconciliation.
DROP TABLE IF EXISTS device_retirement_obligations;
-- capybara:allow-destructive Remove exact identities used only by the retired local proof flow.
DROP TABLE IF EXISTS device_instance_retirement_identities;
-- capybara:allow-destructive This generation scan index served the removed retirement enumerator only.
DROP INDEX IF EXISTS sandbox_operation_intents_owed_background_revoke_idx;

-- capybara:allow-destructive Only the retired permission tier syntax used this prefix.
DELETE FROM automation_grants WHERE tool_key LIKE 'tier:%';

-- capybara:allow-destructive Effective extension config now uses scoped secret storage instead of the retired plugin-config credentials.
DELETE FROM secrets
WHERE namespace = 'kernel' AND org_id <> '_deployment' AND key LIKE 'plugin-config:%';

-- capybara:allow-destructive Delete obsolete markers and retired permission keys whose current restrictions were migrated by 0208.
DELETE FROM deployment_settings WHERE key IN (
  'fileLibraryCopySettled', 'templateConnectorsReconciled', 'devicesAutoMode', 'devicesFullAccess'
);

-- capybara:allow-destructive Remove retired permission keys already converted by 0208, leaving current and unrelated settings untouched.
UPDATE orgs SET settings = settings - ARRAY['autoMode', 'fullAccess', 'cloudNetwork']
WHERE jsonb_typeof(settings) = 'object' AND settings ?| ARRAY['autoMode', 'fullAccess', 'cloudNetwork'];

-- capybara:allow-destructive These jobs belonged to the removed backfill and share-object paths.
DELETE FROM outbox
WHERE queue = 'cap-kernel-maintenance' AND job_name IN ('file-library-backfill', 'share-object-delete');

CREATE TEMP TABLE IF NOT EXISTS retired_trigger_dispatches ON COMMIT DROP AS
SELECT id, data ->> 'eventId' AS event_id
FROM outbox
WHERE queue = 'cap-kernel-maintenance' AND job_name = 'trigger-dispatch'
  AND job_id ~ '^trigger-dispatch-[0-9a-f-]{36}-sweep-[0-9]+$'
  AND starts_with(job_id, 'trigger-dispatch-' || (data ->> 'eventId') || '-sweep-');

-- A sweep dispatch could be the only job owed for a still-pending event. Transfer it to the
-- current dispatcher with a deterministic fresh id, distinct from any old BullMQ job.
INSERT INTO outbox (queue, job_name, job_id, data, org_id)
SELECT 'cap-kernel-maintenance', 'trigger-dispatch', 'trigger-dispatch-' || e.id || '-0211',
  jsonb_build_object('eventId', e.id, 'orgId', e.org_id), e.org_id
FROM trigger_events e
WHERE e.state = 'pending' AND e.audience IS NOT NULL
  AND EXISTS (SELECT FROM retired_trigger_dispatches d WHERE d.event_id = e.id)
  AND NOT EXISTS (
    SELECT FROM outbox current_dispatch
    WHERE current_dispatch.queue = 'cap-kernel-maintenance'
      AND current_dispatch.job_name = 'trigger-dispatch' AND current_dispatch.dead_at IS NULL
      AND current_dispatch.job_id = 'trigger-dispatch-' || e.id
  )
ON CONFLICT (queue, job_id) WHERE dead_at IS NULL DO NOTHING;

-- capybara:allow-destructive Remove only the retired directed-trigger recovery jobs after preserving pending delivery.
DELETE FROM outbox WHERE id IN (SELECT id FROM retired_trigger_dispatches);

-- capybara:allow-destructive The earlier copy migrated chat attachment metadata to the file library. Leave blob and storage objects alone.
DELETE FROM attachments WHERE purpose = 'chat';

-- capybara:allow-destructive Replace the attachment default and check with the current explicit purposes.
ALTER TABLE attachments ALTER COLUMN purpose DROP DEFAULT,
  DROP CONSTRAINT IF EXISTS attachments_purpose_check;
ALTER TABLE attachments ADD CONSTRAINT attachments_purpose_check
  CHECK (purpose IN ('skill-package', 'agent-avatar', 'read'));

-- capybara:allow-destructive The one-off file library copy has run and its runtime callers are gone.
DROP FUNCTION IF EXISTS file_library_copy(timestamptz);
-- capybara:allow-destructive Shares resolve their snapshot through blob_id after the file library cutover.
ALTER TABLE file_shares DROP COLUMN IF EXISTS object_key;
-- capybara:allow-destructive The removed org config reader has been replaced by the current storage paths.
ALTER TABLE extension_org_configs DROP COLUMN IF EXISTS config;
-- capybara:allow-destructive 0210 has consumed the one-time export receipt. The verified manifests and transcripts stay outside PostgreSQL.
DROP TABLE IF EXISTS capybara._history_export_0210;
