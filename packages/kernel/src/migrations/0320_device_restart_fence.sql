-- The structural guards run first and lock the parent attempt. Its enrollment,
-- sequence and authority generation are immutable. Hold the matching cursor
-- through commit and recheck its generation after any concurrent writer.
-- The caller still checks the exact work, authority, session and database clock
-- under the device locks before acting on the evidence.
CREATE OR REPLACE FUNCTION require_restart_authority() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  PERFORM 1
    FROM capybara.device_restart_attempts a
    JOIN capybara.device_restart_cursors c
      ON c.org_id=a.org_id AND c.machine_id=a.machine_id AND c.service=a.service
    WHERE a.org_id=NEW.org_id AND a.snapshot_id=NEW.snapshot_id
      AND c.high_water=a.sequence AND c.authority_generation=a.authority_generation
    FOR UPDATE OF c;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stale restart authority' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;

-- Allocation already advances the cursor conditionally. Invalidation must
-- still allow abandoning an attempt, expiring it or cancelling a review.
CREATE OR REPLACE TRIGGER restart_attempt_validate_authority BEFORE UPDATE ON device_restart_attempts
  FOR EACH ROW WHEN (OLD.decision_id IS NULL AND NEW.phase NOT IN ('expired','abandoned'))
  EXECUTE FUNCTION require_restart_authority();
CREATE OR REPLACE TRIGGER restart_work_validate_authority BEFORE INSERT ON device_restart_work
  FOR EACH ROW EXECUTE FUNCTION require_restart_authority();
CREATE OR REPLACE TRIGGER restart_reviews_validate_authority BEFORE INSERT OR UPDATE ON device_restart_reviews
  FOR EACH ROW WHEN (NEW.invalidated_at IS NULL) EXECUTE FUNCTION require_restart_authority();

-- Every fresh lease, including a delivery or finish, requires live authority.
-- A closed lease without proof adds no authority. A committed delivery remains
-- owed and its already issued, verified acknowledgments can still be recorded.
CREATE OR REPLACE TRIGGER restart_challenges_validate_authority BEFORE INSERT OR UPDATE ON device_restart_challenges
  FOR EACH ROW WHEN (NEW.closed_at IS NULL OR NEW.verified_outcome='proof')
  EXECUTE FUNCTION require_restart_authority();
