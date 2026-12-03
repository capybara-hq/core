-- Host device services running, or being started, on a person's personal machine (local agents
-- spec, Part 1): one row per (device, extension, service), written before the machine is asked to
-- start it (intent first) and deleted once a stop is confirmed. stop_owed_at marks a stop the
-- kernel owes (the extension was switched off, the host gate closed, or the device or its person
-- went): kept until the machine confirms the stop, so a machine offline at the time gets it when
-- it connects again.
CREATE TABLE IF NOT EXISTS device_host_services (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  extension text NOT NULL,
  service text NOT NULL,
  digest text,
  started_at timestamptz,
  stop_owed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, extension, service)
);

CREATE INDEX IF NOT EXISTS device_host_services_extension_idx
  ON device_host_services (extension, org_id);

CREATE INDEX IF NOT EXISTS device_host_services_owed_idx
  ON device_host_services (device_id)
  WHERE stop_owed_at IS NOT NULL;

DROP POLICY IF EXISTS org_scope ON device_host_services;
CREATE POLICY org_scope ON device_host_services USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
