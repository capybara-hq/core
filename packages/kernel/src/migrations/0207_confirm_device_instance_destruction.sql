-- Older receipts include best-effort dial-in destroys. Only the fenced lifecycle can confirm
-- that a non-dial-in provider destroyed this exact instance generation.
ALTER TABLE device_instance_destructions
  ADD COLUMN IF NOT EXISTS confirmed boolean NOT NULL DEFAULT false;

-- Managed revocation has an independent retry budget from launch reconciliation.
ALTER TABLE sandbox_operation_intents
  ADD COLUMN IF NOT EXISTS revoke_attempt integer NOT NULL DEFAULT 0 CHECK (revoke_attempt >= 0);
