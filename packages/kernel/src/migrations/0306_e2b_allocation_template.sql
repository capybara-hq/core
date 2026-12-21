-- The 0302 guard compares all columns except its explicit mutable fields.
-- Legacy allocations stay unpinned so they can be stopped but cannot run work.
ALTER TABLE device_provider_allocations
  ADD COLUMN IF NOT EXISTS e2b_template_alias text,
  ADD COLUMN IF NOT EXISTS e2b_template_id text,
  ADD COLUMN IF NOT EXISTS e2b_timeout_seconds integer;

ALTER TABLE device_provider_allocations
  DROP CONSTRAINT IF EXISTS device_provider_allocations_e2b_profile;
ALTER TABLE device_provider_allocations
  ADD CONSTRAINT device_provider_allocations_e2b_profile CHECK (
    (e2b_template_alias IS NULL AND e2b_template_id IS NULL AND e2b_timeout_seconds IS NULL)
    OR (
      provider = 'device-e2b'
      AND e2b_template_alias IS NOT NULL
      AND e2b_template_id IS NOT NULL
      AND e2b_timeout_seconds IS NOT NULL
      AND e2b_template_alias COLLATE "C" ~ '^[a-z0-9][a-z0-9_-]{0,127}$'
      AND e2b_template_id COLLATE "C" ~ '^[a-zA-Z0-9_-]{1,128}$'
      AND e2b_timeout_seconds BETWEEN 60 AND 86400
    )
  );
