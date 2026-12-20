-- A workspace's volume quota survives instance destruction. The allocation guard
-- already makes new columns immutable. Existing rows deliberately have no fallback.
ALTER TABLE device_provider_allocations ADD COLUMN IF NOT EXISTS docker_disk_mb integer
  CHECK (docker_disk_mb IS NULL OR
    (provider = 'device-docker' AND resource_role = 'workspace' AND docker_disk_mb > 0));
