-- During a rolling upgrade an older API can overwrite next_spec on approval and
-- an older worker can replace an archived placement. Neither knows the proof format.
CREATE OR REPLACE FUNCTION guard_local_install_recovery() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
DECLARE
  legacy boolean := current_setting('capybara.recovery_placement', true) IS DISTINCT FROM OLD.placement_id;
  replacing boolean := NEW.placement_id IS DISTINCT FROM OLD.placement_id OR NEW.status = 'ready';
BEGIN
  -- The transaction marker never substitutes for evidence. A NULL dispatch
  -- marker is the existing exact first-attempt rollback (0276).
  IF replacing AND OLD.install_dispatched_at IS NOT NULL
     AND OLD.next_spec #>> '{recovery,stoppedPlacement}' IS DISTINCT FROM OLD.placement_id THEN
    RAISE EXCEPTION 'Local recovery requires a verified stop';
  END IF;

  -- Detaching an enrollment clears next_spec on older replicas. Preserve the
  -- fence while allowing the stop, debt transfer and credential revocation.
  IF legacy AND NOT replacing AND NEW.status = 'stopped' AND NEW.next_spec IS NULL THEN
    NEW.next_spec := OLD.next_spec;
  END IF;
  IF legacy AND (replacing OR NEW.next_spec IS DISTINCT FROM OLD.next_spec) THEN
    RAISE EXCEPTION 'Local recovery requires a compatible writer';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER guard_local_install_recovery
BEFORE UPDATE ON device_service_placements
FOR EACH ROW WHEN (OLD.extension = 'local-agents' AND OLD.service = 'agents'
                   AND OLD.next_spec ? 'recovery')
EXECUTE FUNCTION guard_local_install_recovery();
