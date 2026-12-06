-- The revision each replica serves, for the approval seam (extension permission model plan task
-- 1.5a). `serving_sha512` is the sha512 of the revision this replica actually serves for the plugin
-- (its revision grant's identity): an install's package digest, or a config-declared archive's (a
-- repository fixture's derived digest); null when none runs. A replica running an older package
-- never borrows the grant of a newer one with the same version.
--
-- The seam reads which revision a replica serves (state, source, serving_sha256, serving_sha512):
-- those changes bump the grant epoch (the deferred bump from 0234); heartbeats, load details and the
-- row's own pending version do not.
SET LOCAL lock_timeout = '5s';

ALTER TABLE extension_replica_status ADD COLUMN IF NOT EXISTS serving_sha512 text NULL;
ALTER TABLE extension_replica_status
  DROP CONSTRAINT IF EXISTS extension_replica_status_serving_sha512_check;
ALTER TABLE extension_replica_status ADD CONSTRAINT extension_replica_status_serving_sha512_check
  CHECK (serving_sha512 IS NULL OR serving_sha512 ~ '^[0-9a-f]{128}$');

DROP TRIGGER IF EXISTS grant_epoch ON extension_replica_status;
CREATE CONSTRAINT TRIGGER grant_epoch
  AFTER INSERT OR UPDATE OF plugin, source, state, serving_sha256, serving_sha512 OR DELETE
  ON extension_replica_status
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch(
    'replica_id', 'version', 'sha256', 'reason', 'detail', 'serving_version', 'http_replica_id',
    'heartbeat_at'
  );

DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_replica_status;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_replica_status
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
