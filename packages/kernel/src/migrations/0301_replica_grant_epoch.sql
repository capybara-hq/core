-- Replica status has participated in the epoch since 0244, despite the comment in 0290.
-- A second healthy copy of the same serving revision leaves org reach unchanged. A stale
-- replica returning via heartbeat can change it. Expiry by time alone has no writer.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION bump_replica_grant_epoch() RETURNS trigger
LANGUAGE plpgsql
SET search_path = capybara, pg_temp
AS $$
DECLARE
  xid_number bigint := txid_current();
  checked_at timestamptz;
  stale_seconds integer;
  old_live boolean := false;
  new_live boolean;
BEGIN
  IF current_setting('capybara.grant_epoch_bumped', true) = xid_number::text THEN
    RETURN NULL;
  END IF;

  -- A stronger isolation level may still be reading an old snapshot. Keep every departure.
  IF TG_OP <> 'DELETE' AND current_setting('transaction_isolation') = 'read committed' THEN
    checked_at := clock_timestamp();
    stale_seconds := coalesce(nullif(current_setting('capybara.replica_stale_seconds', true), '')::int, 180);
    new_live := NEW.state <> 'unloaded'
      AND NEW.heartbeat_at > checked_at - make_interval(secs => stale_seconds);
    IF TG_OP = 'UPDATE' THEN
      old_live := OLD.state <> 'unloaded'
        AND OLD.heartbeat_at > checked_at - make_interval(secs => stale_seconds);
      IF NOT old_live AND NOT new_live THEN
        RETURN NULL;
      END IF;
      IF old_live AND new_live AND (to_jsonb(NEW) - TG_ARGV) = (to_jsonb(OLD) - TG_ARGV) THEN
        RETURN NULL;
      END IF;
    END IF;

    IF NOT old_live AND new_live AND NEW.state = 'loaded' AND NEW.serving_sha512 IS NOT NULL THEN
      -- Hold a witness through commit. A writer changing it wins the race or skips our
      -- witness, without waiting for another status writer while holding the epoch row.
      PERFORM 1 FROM extension_replica_status AS r
      WHERE r.plugin = NEW.plugin AND r.replica_id <> NEW.replica_id
        AND r.source = NEW.source AND r.state = 'loaded'
        AND r.serving_sha512 = NEW.serving_sha512
        AND r.serving_sha256 IS NOT DISTINCT FROM NEW.serving_sha256
        AND r.heartbeat_at < now()
        AND r.heartbeat_at > checked_at - make_interval(secs => stale_seconds * (2.0 / 3))
        -- Require an xmin older than our top-level xid in PostgreSQL's circular 32-bit
        -- order. Our own backdated rows have distance zero, or a later xid for a savepoint.
        -- Exclude the ambiguous half-range and newer transactions conservatively.
        AND ((xid_number - r.xmin::text::bigint) & 4294967295) BETWEEN 1 AND 2147483647
      LIMIT 1 FOR SHARE SKIP LOCKED;
      IF FOUND THEN
        RETURN NULL;
      END IF;
    END IF;
  END IF;

  -- Share 0234's transaction marker only when actually advancing the counter.
  PERFORM set_config('capybara.grant_epoch_bumped', xid_number::text, true);
  UPDATE extension_grant_epoch SET epoch = epoch + 1, changed_at = now() WHERE id = 1;
  RETURN NULL;
END
$$;

-- Keep 0244's statement-level TRUNCATE trigger on the generic function.
DROP TRIGGER IF EXISTS grant_epoch ON extension_replica_status;
CREATE CONSTRAINT TRIGGER grant_epoch
  AFTER INSERT OR UPDATE OF plugin, source, state, serving_sha256, serving_sha512, heartbeat_at OR DELETE
  ON extension_replica_status
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_replica_grant_epoch(
    'replica_id', 'version', 'sha256', 'reason', 'detail', 'serving_version', 'http_replica_id',
    'heartbeat_at'
  );
