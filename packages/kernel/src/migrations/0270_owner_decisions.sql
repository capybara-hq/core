-- Reductions are an ordered queue. A report alone never confirms delivery.
ALTER TABLE device_machines
  ADD COLUMN IF NOT EXISTS pending_ceiling_reductions jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(pending_ceiling_reductions) = 'array'
           AND jsonb_array_length(pending_ceiling_reductions) <= 2),
  ADD COLUMN IF NOT EXISTS legacy_retirement jsonb
    CHECK (legacy_retirement IS NULL OR (revoked_at IS NOT NULL AND
           legacy_settlement_fence IS NULL AND
           legacy_retirement->>'outcome' IS NOT DISTINCT FROM 'owner_acknowledged_uncertain'));

-- Stable across scheduled ticks, pause and resume. A task edit invalidates the prior grant.
ALTER TABLE automations ADD COLUMN IF NOT EXISTS device_grant_revision integer NOT NULL DEFAULT 1;
