-- Older receipts include best-effort dial-in destroys. Only the fenced lifecycle can confirm
-- that a non-dial-in provider destroyed this exact instance generation.
ALTER TABLE device_instance_destructions
  ADD COLUMN IF NOT EXISTS confirmed boolean NOT NULL DEFAULT false;

-- Managed revocation has an independent retry budget from launch reconciliation.
ALTER TABLE sandbox_operation_intents
  ADD COLUMN IF NOT EXISTS revoke_attempt integer NOT NULL DEFAULT 0 CHECK (revoke_attempt >= 0);

-- Existing managed stops previously relied on the poller. Give each one its initial delivery.
INSERT INTO outbox (queue, job_name, job_id, data, org_id)
SELECT
  'cap-kernel-maintenance',
  'sandbox-operation-revoke',
  'sandbox-operation-revoke-' || intent.operation_id || '-stop',
  jsonb_build_object('operationId', intent.operation_id, 'orgId', intent.org_id, 'attempt', 0),
  intent.org_id
FROM sandbox_operation_intents AS intent
JOIN background_tasks AS task
  ON task.operation_id = intent.operation_id AND task.org_id = intent.org_id
WHERE intent.method = 'backgroundStart'
  AND intent.state = 'background-running'
  AND task.status = 'running'
  AND task.launch_state = 'cancel-pending'
ON CONFLICT (queue, job_id) WHERE dead_at IS NULL DO NOTHING;
