-- Display only. A machine's report never authorizes a launch or settles a stop.
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS host_containment text
  CHECK (host_containment IN ('cgroup', 'process-group'));
