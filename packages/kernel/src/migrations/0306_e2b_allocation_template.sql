-- The 0302 guard compares all columns except its explicit mutable fields.
-- Legacy allocations stay unpinned and cannot inherit a later deployment template.
ALTER TABLE device_provider_allocations
  ADD COLUMN IF NOT EXISTS e2b_template_alias text,
  ADD COLUMN IF NOT EXISTS e2b_template_id text;
