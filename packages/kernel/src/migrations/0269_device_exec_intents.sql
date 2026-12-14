-- Preserve every operation id (including outbox references, payload chunks and call fences).
-- The old protocol used the operation id as its command tag. New commands use independent
-- UUIDv7 tags. A legacy read has no new method, and can never be dispatched.
ALTER TABLE sandbox_operation_intents
  ADD COLUMN IF NOT EXISTS tag text,
  ADD COLUMN IF NOT EXISTS rules jsonb,
  ADD COLUMN IF NOT EXISTS legacy boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS legacy_method text,
  ADD COLUMN IF NOT EXISTS owner_acknowledged_uncertain boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS instance_created_at timestamptz,
  ADD COLUMN IF NOT EXISTS instance_id text,
  ADD COLUMN IF NOT EXISTS instance_machine_id uuid,
  ADD COLUMN IF NOT EXISTS instance_handle jsonb,
  ALTER COLUMN method DROP NOT NULL,
  ALTER COLUMN input SET DEFAULT 'null'::jsonb,
  DROP CONSTRAINT IF EXISTS sandbox_operation_intents_execution_ref_check,
  DROP CONSTRAINT IF EXISTS sandbox_operation_intents_method_check,
  DROP CONSTRAINT IF EXISTS sandbox_operation_intents_execution_grants_check;

-- capybara:allow-destructive only the fenced old schema needs conversion, never touch current work on repeat
DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema = current_schema()
             AND table_name = 'sandbox_operation_intents' AND column_name = 'instance_generation') THEN
    UPDATE sandbox_operation_intents i SET
      tag = operation_id, legacy = true, legacy_method = method,
      method = CASE WHEN method='backgroundStart' THEN 'background'
                    WHEN method IN ('exec','writeFile') THEN method END,
      rules = '{}',
      instance_created_at = CASE WHEN instance_generation ~ '^[0-9]{1,16}$'
        THEN CASE WHEN instance_generation::bigint <= 8640000000000000
          THEN timestamptz 'epoch' + (instance_generation::bigint / 1000) * interval '1 second'
             + (instance_generation::bigint % 1000) * interval '1 millisecond' END END;

    -- Never assign an old command to a replacement. Missing evidence keeps the debt unresolved.
    UPDATE sandbox_operation_intents i SET instance_id = d.handle->>'id', instance_handle = d.handle
    FROM device_instances d WHERE d.org_id=i.org_id AND d.device_id=i.device_id
      AND d.provider=i.provider AND date_trunc('milliseconds',d.created_at)=i.instance_created_at
      AND d.handle->>'id' IS NOT NULL;

    UPDATE sandbox_operation_intents SET state='revoked', outcome_unknown=true,
      revoke_acknowledged=false, updated_at=now()
    WHERE state IN ('pending','admitted','dispatching','started-or-unknown','background-running')
       OR (state='revoked' AND NOT revoke_acknowledged);

    UPDATE background_tasks t SET launch_state='cancel-pending',
      cancel_requested_at=coalesce(t.cancel_requested_at,now())
    FROM sandbox_operation_intents i WHERE i.org_id=t.org_id AND i.device_id=t.device_id
      AND i.operation_id=t.operation_id AND i.state='revoked' AND NOT i.revoke_acknowledged
      AND t.launch_state IN ('dispatched','acknowledged');

    INSERT INTO outbox (queue,job_name,job_id,data,org_id)
    SELECT 'cap-kernel-maintenance','sandbox-operation-revoke','sandbox-operation-revoke-'||operation_id,
      jsonb_build_object('operationId',operation_id,'orgId',org_id),org_id
    FROM sandbox_operation_intents WHERE state='revoked' AND NOT revoke_acknowledged
    ON CONFLICT (queue,job_id) WHERE dead_at IS NULL DO NOTHING;
  END IF;
END
$$;

-- capybara:allow-destructive protocol 9 fences old writers and the old identities and debts have been transferred
ALTER TABLE sandbox_operation_intents
  DROP COLUMN IF EXISTS scope,
  DROP COLUMN IF EXISTS execution_grants,
  DROP COLUMN IF EXISTS instance_generation,
  DROP COLUMN IF EXISTS admission_hash,
  DROP COLUMN IF EXISTS permission_grant_id,
  ALTER COLUMN tag SET NOT NULL,
  ALTER COLUMN rules SET NOT NULL,
  ADD CONSTRAINT sandbox_operation_intents_method_check CHECK (
    (legacy AND legacy_method IS NOT NULL AND state IN ('completed','revoked'))
    OR (NOT legacy AND method IS NOT NULL AND method IN ('exec','background','writeFile')
        AND instance_created_at IS NOT NULL AND instance_id IS NOT NULL AND instance_id <> ''
        AND tag ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
  ),
  ADD CONSTRAINT sandbox_operation_intents_execution_ref_check CHECK (
    (execution_ref IS NULL OR (method='background' AND jsonb_typeof(execution_ref)='object'))
    AND (state <> 'background-running' OR (method='background' AND execution_ref IS NOT NULL))
    AND (NOT owner_acknowledged_uncertain OR
         (legacy AND state='revoked' AND outcome_unknown AND NOT revoke_acknowledged))
  );
CREATE UNIQUE INDEX IF NOT EXISTS sandbox_operation_device_tag_uidx
  ON sandbox_operation_intents(device_id,tag);
