-- Live bindings pin their enrollment. Never infer it from a replacement credential.
ALTER TABLE device_work_bindings ADD COLUMN IF NOT EXISTS machine_id uuid,
  ADD COLUMN IF NOT EXISTS epoch text;

UPDATE device_work_bindings b SET machine_id=p.machine_id, epoch=p.epoch
FROM device_service_placements p WHERE b.machine_id IS NULL AND b.org_id=p.org_id
  AND b.device_id=p.device_id AND b.account_id=p.account_id AND b.placement_id=p.placement_id
  AND b.service=p.extension||'.'||p.service;
UPDATE device_work_bindings b SET machine_id=m.id, epoch=coalesce(nullif(m.consent->>'epoch',''),'unknown-at-cutover')
FROM sandbox_operation_intents i JOIN device_machines m ON m.id=i.instance_machine_id
  AND m.org_id=i.org_id AND m.device_id=i.device_id
WHERE b.machine_id IS NULL AND b.org_id=i.org_id AND b.device_id=i.device_id
  AND b.account_id=m.account_id AND b.instance_id=i.instance_id AND b.tag=i.tag;

-- A cleared command consent has no recoverable epoch. Preserve its exact machine
-- and journal tag, but never infer a usable epoch from a different enrollment.
-- Only the settlement verifier is retained. Attempts are single use across replicas.
ALTER TABLE device_machines
  ADD COLUMN IF NOT EXISTS debt_key_unavailable boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS debt_commitment text CHECK (debt_commitment ~ '^[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS debt_attempt uuid,
  ADD COLUMN IF NOT EXISTS debt_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS debt_snapshot text,
  ADD COLUMN IF NOT EXISTS debt_cursor text;

-- Detached obligations have no live delivery target. Keep exact identities until proof,
-- explicit owner retirement or final device erasure, independent of the placement slot.
CREATE TABLE IF NOT EXISTS device_enrollment_debts (
  org_id text NOT NULL, device_id text NOT NULL, account_id text NOT NULL,
  machine_id uuid NOT NULL, epoch text NOT NULL CHECK (epoch<>''), id text NOT NULL,
  boot_id text,
  placement_id text, service text, tree_id text, tag text, instance_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, machine_id, id),
  FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE,
  -- Terminal device erasure must audit and discard debt before deleting the device.
  FOREIGN KEY (org_id, device_id, account_id) REFERENCES devices(org_id, id, owner_account_id) ON DELETE NO ACTION,
  CHECK ((tag IS NOT NULL AND instance_id IS NOT NULL AND placement_id IS NULL AND service IS NULL AND tree_id IS NULL)
    OR (tag IS NULL AND placement_id IS NOT NULL AND service IS NOT NULL))
);
ALTER TABLE device_enrollment_debts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_scope ON device_enrollment_debts;
CREATE POLICY org_scope ON device_enrollment_debts USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

-- Pre-release bindings can outlive the placement or command journal needed to
-- identify the original enrollment. The nil UUID is a reserved unknown origin,
-- never a device credential. Preserve exact work as uncertain, with no boot or
-- verifier. Only explicit owner retirement or terminal erasure may discard it.
-- Moving the binding also removes its obsolete authority dependencies by FK.
WITH unmatched AS (
  DELETE FROM device_work_bindings
  WHERE status<>'stopped' AND (machine_id IS NULL OR epoch IS NULL OR epoch='')
  RETURNING org_id,device_id,account_id,id,placement_id,service,tree_id,tag,instance_id,created_at
)
INSERT INTO device_enrollment_debts
  (org_id,device_id,account_id,machine_id,epoch,id,placement_id,service,tree_id,tag,instance_id,created_at)
SELECT org_id,device_id,account_id,'00000000-0000-0000-0000-000000000000','unattributed-at-cutover',
  id,placement_id,service,tree_id,tag,instance_id,created_at
FROM unmatched;

ALTER TABLE device_work_bindings DROP CONSTRAINT IF EXISTS device_work_origin;
ALTER TABLE device_work_bindings ADD CONSTRAINT device_work_origin CHECK (
  status='stopped' OR (machine_id IS NOT NULL AND epoch IS NOT NULL AND epoch<>'')
);

CREATE INDEX IF NOT EXISTS device_enrollment_debts_target_idx ON device_enrollment_debts(org_id,device_id,machine_id,placement_id);
CREATE INDEX IF NOT EXISTS device_work_bindings_prune_idx ON device_work_bindings(org_id,stopped_at,id) WHERE status='stopped';
CREATE INDEX IF NOT EXISTS device_work_bindings_enrollment_idx ON device_work_bindings(org_id,device_id,machine_id,id) WHERE status<>'stopped';
CREATE INDEX IF NOT EXISTS device_work_bindings_placement_idx ON device_work_bindings(org_id,device_id,placement_id,id) WHERE status<>'stopped';
