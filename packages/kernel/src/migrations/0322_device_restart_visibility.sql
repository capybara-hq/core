-- Provisioning a cursor cannot cover a source trigger which already ran
-- before that cursor committed. A later, independent transaction marks
-- the boundary. A null marker never permits a reservation.
ALTER TABLE device_restart_cursors ADD COLUMN IF NOT EXISTS writer_horizon bigint
  CHECK (writer_horizon > 0);

CREATE OR REPLACE FUNCTION guard_restart_horizon() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.writer_horizon IS NULL THEN RETURN NEW; END IF;
  ELSIF OLD.writer_horizon IS NOT DISTINCT FROM NEW.writer_horizon OR
        (OLD.writer_horizon IS NULL AND NEW.writer_horizon=pg_current_xact_id()::text::bigint) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid restart writer horizon' USING ERRCODE='23514';
END
$$;
CREATE OR REPLACE TRIGGER restart_horizon_guard
  BEFORE INSERT OR UPDATE OF writer_horizon ON device_restart_cursors
  FOR EACH ROW EXECUTE FUNCTION guard_restart_horizon();
