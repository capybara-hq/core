-- Keep the old duration limits for timed writers until the contract migration.
ALTER TABLE device_delegations ALTER COLUMN expires_at DROP NOT NULL;
ALTER TABLE conversation_device_directories ALTER COLUMN expires_at DROP NOT NULL;

-- capybara:allow-destructive ADD CONSTRAINT has no IF NOT EXISTS, guard the independent start check
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'device_delegations'::regclass
                 AND conname = 'device_delegations_finite_start') THEN
    ALTER TABLE device_delegations ADD CONSTRAINT device_delegations_finite_start
      CHECK (isfinite(starts_at));
  END IF;
END
$$;

-- Each disable gets its own generation so stale page jobs cannot advance a later withdrawal.
CREATE TABLE IF NOT EXISTS device_withdrawals (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  provider text NOT NULL,
  cursor text,
  UNIQUE (org_id, provider)
);

DROP POLICY IF EXISTS org_scope ON device_withdrawals;
CREATE POLICY org_scope ON device_withdrawals USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_withdrawals ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
