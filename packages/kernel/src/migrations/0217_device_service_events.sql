-- Device service events (local agents spec, Part 1): an event a host service on a personal
-- machine emitted, stored when its provider reports it (`ctx.devices.serviceEvent`) and delivered
-- to the extension's `ctx.deviceAccess.onServiceEvent` handler by an outbox-owed queue job, at
-- least once, in seq order per (device, extension, service). The seq is the device's numbering
-- (from 1, per device and service); a second report of the same seq is the same row. delivered_at is set once the handler resolved
-- (or the event was dropped); delivered rows are deleted after 7 days by a sweep. stalled_at notes
-- that the sweep found the event first in line and undelivered for too long and owed its delivery
-- again (logged once per stall).
CREATE TABLE IF NOT EXISTS device_service_events (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  extension text NOT NULL,
  service text NOT NULL,
  seq bigint NOT NULL,
  body bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  stalled_at timestamptz,
  PRIMARY KEY (device_id, extension, service, seq)
);

-- the deliveries' read: a service's undelivered events in seq order
CREATE INDEX IF NOT EXISTS device_service_events_undelivered_idx
  ON device_service_events (device_id, extension, service, seq)
  WHERE delivered_at IS NULL;

-- the stall scan: undelivered events by age
CREATE INDEX IF NOT EXISTS device_service_events_stall_idx
  ON device_service_events (created_at)
  WHERE delivered_at IS NULL;

-- the sweep: delivered events by age
CREATE INDEX IF NOT EXISTS device_service_events_delivered_idx
  ON device_service_events (delivered_at)
  WHERE delivered_at IS NOT NULL;

DROP POLICY IF EXISTS org_scope ON device_service_events;
CREATE POLICY org_scope ON device_service_events USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

-- The delivery cursor of each (device, extension, service): the last seq delivered (seqs start at 1
-- and rise by 1, numbered by the device), moved with GREATEST in the transaction that marks an
-- event delivered. Never swept: one row per service on a device, so a quiet service keeps its place.
CREATE TABLE IF NOT EXISTS device_service_event_cursors (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  extension text NOT NULL,
  service text NOT NULL,
  delivered_seq bigint NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, extension, service)
);

DROP POLICY IF EXISTS org_scope ON device_service_event_cursors;
CREATE POLICY org_scope ON device_service_event_cursors USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
