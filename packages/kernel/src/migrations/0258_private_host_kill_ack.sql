-- A revoked private host owes the kill of the device's commands that may hold it (device model
-- simplification design, §6.2 "Remembered private hosts"): `kill_tags` are their exec tags at the
-- revoke, `kill_acked_at` is when the device's provider acknowledged the kill. A revoked row with
-- no acknowledgement stays owed: its delivery job is owed again by the sweep while the machine is
-- connected (`PrivateHostKills`).
ALTER TABLE device_private_hosts ADD COLUMN IF NOT EXISTS kill_tags text[];
ALTER TABLE device_private_hosts ADD COLUMN IF NOT EXISTS kill_acked_at timestamptz;

CREATE INDEX IF NOT EXISTS device_private_hosts_kill_owed_idx
  ON device_private_hosts (revoked_at)
  WHERE revoked_at IS NOT NULL AND kill_acked_at IS NULL;
