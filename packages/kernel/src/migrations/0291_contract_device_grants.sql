-- Contract of the device grants without duration (#1556, expanded in 0280). Owner grants and
-- conversation directories last until withdrawn, and dependent work has no deadline, refresh
-- acknowledgement or reminder. The readers are removed in this release, and old replicas are
-- stopped before migrate (docs/deploy/release.md, no rolling upgrade). Dropping a column also
-- drops the checks on it (the 24 h / 720 h duration cap, the reminder and
-- acknowledgement revision bounds, the finite deadlines). `device_delegations_finite_start`
-- (0280) keeps starts_at finite. Revisions, revocations, host decisions and their own expiry,
-- stop debt and all transport leases stay.

-- A live timed grant or directory is owed a withdrawal by the previous release's repair sweep.
-- Refuse to drop its timing until it is withdrawn. Revoked rows keep their history.
-- device_work_bindings.deadline needs no guard: protocol 9 work that carried a deadline was
-- fenced and stopped at the protocol 10 cutover, and stop debt does not depend on it.
-- capybara:allow-destructive guard only, it raises while timed authority is still live and changes nothing
DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema = current_schema()
             AND table_name = 'device_delegations' AND column_name = 'expires_at') THEN
    IF EXISTS (SELECT FROM device_delegations WHERE revoked_at IS NULL AND expires_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Withdraw live timed device grants before migration (docs/deploy/device-grants-cutover.md)';
    END IF;
  END IF;
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema = current_schema()
             AND table_name = 'conversation_device_directories' AND column_name = 'expires_at') THEN
    IF EXISTS (SELECT FROM conversation_device_directories
               WHERE revoked_at IS NULL AND expires_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Withdraw live timed device directories before migration (docs/deploy/device-grants-cutover.md)';
    END IF;
  END IF;
END
$$;

DROP INDEX IF EXISTS device_delegations_expiry_idx;

-- capybara:allow-destructive readers removed in this release; old replicas are stopped before migrate (release.md)
ALTER TABLE device_delegations DROP COLUMN IF EXISTS expires_at, DROP COLUMN IF EXISTS reminded_revision;
-- capybara:allow-destructive directory expiry readers removed in this release; old replicas are stopped before migrate (release.md)
ALTER TABLE conversation_device_directories DROP COLUMN IF EXISTS expires_at;
-- capybara:allow-destructive deadline and ack readers removed in this release; old replicas are stopped before migrate (release.md)
ALTER TABLE device_work_bindings DROP COLUMN IF EXISTS deadline, DROP COLUMN IF EXISTS acked_revision;
-- capybara:allow-destructive dependency expiry readers removed in this release; old replicas are stopped before migrate (release.md)
ALTER TABLE device_work_dependencies DROP COLUMN IF EXISTS expires_at;
