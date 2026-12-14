-- capybara:allow-destructive Provider v2 replaces runtime probes after old workers drain.
ALTER TABLE device_instances DROP COLUMN IF EXISTS permission_runtime_identity;
