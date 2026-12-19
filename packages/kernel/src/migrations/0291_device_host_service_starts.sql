-- The latest start outcome of a host service on a person's personal machine, per (device,
-- extension, service): waiting (the machine was asked to start it, possibly asking its owner),
-- denied (the owner refused that start on the machine) or running, each with the time it was
-- recorded. The next start replaces it; a confirmed stop deletes it with the service's row, and it
-- goes with the device or the org. Shown only to that person, for the calling extension's own
-- services (ctx.deviceAccess.personalDevices).
CREATE TABLE IF NOT EXISTS device_host_service_starts (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  extension text NOT NULL,
  service text NOT NULL,
  placement_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('waiting', 'denied', 'running')),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (device_id, extension, service)
);

DROP POLICY IF EXISTS org_scope ON device_host_service_starts;
CREATE POLICY org_scope ON device_host_service_starts USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_host_service_starts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
