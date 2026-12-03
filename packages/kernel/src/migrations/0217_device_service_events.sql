-- Device service events (local agents spec, Part 1): an event a host service on a personal
-- machine emitted, stored when its provider reports it (`ctx.devices.serviceEvent`) and delivered
-- to the extension's `ctx.deviceAccess.onServiceEvent` handler by an outbox-owed queue job, at
-- least once, in seq order per (device, extension, service). The seq is the service's own; a
-- second report of the same seq is the same row. delivered_at is set once the handler resolved
-- (or the event was dropped); delivered rows are deleted after 7 days by a sweep.
CREATE TABLE IF NOT EXISTS device_service_events (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  extension text NOT NULL,
  service text NOT NULL,
  seq bigint NOT NULL,
  body bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  PRIMARY KEY (device_id, extension, service, seq)
);

-- the deliveries' read: a service's undelivered events in seq order
CREATE INDEX IF NOT EXISTS device_service_events_undelivered_idx
  ON device_service_events (device_id, extension, service, seq)
  WHERE delivered_at IS NULL;

-- the sweep: delivered events by age
CREATE INDEX IF NOT EXISTS device_service_events_delivered_idx
  ON device_service_events (delivered_at)
  WHERE delivered_at IS NOT NULL;

DROP POLICY IF EXISTS org_scope ON device_service_events;
CREATE POLICY org_scope ON device_service_events USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
