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
