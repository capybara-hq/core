-- Record a boot change even if the first new boot has not yet been
-- verified, or cancellation or expiry precedes the next hello. A later
-- allocation must check this boundary against same-placement history.
ALTER TABLE device_restart_cursors ADD COLUMN IF NOT EXISTS boot_changed_through bigint
  NOT NULL DEFAULT 0 CHECK (boot_changed_through BETWEEN 0 AND high_water);

CREATE OR REPLACE FUNCTION guard_restart_boot_boundary() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF NEW.boot_changed_through < OLD.boot_changed_through THEN
    RAISE EXCEPTION 'restart boot boundary cannot move backwards' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER restart_boot_boundary_guard
  BEFORE UPDATE OF boot_changed_through ON device_restart_cursors
  FOR EACH ROW EXECUTE FUNCTION guard_restart_boot_boundary();

-- Boot reports are mutable text on the enrollment. A prepared snapshot
-- permits one change from its original boot to a canonical v4 UUID. The
-- authenticated observation must still be checked separately. Any further
-- change, even a return to a previous value, invalidates this attempt.
CREATE OR REPLACE FUNCTION restart_boot_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  -- The machine is already locked. Serialize with authority changes and
  -- read the phase in a fresh statement after waiting for the cursor.
  -- Do not take an attempt lock in reverse order to a receipt writer.
  PERFORM 1 FROM capybara.device_restart_cursors c
   WHERE c.org_id=OLD.org_id AND c.machine_id=OLD.id AND c.service='local-agents.agents'
   FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  UPDATE capybara.device_restart_cursors c
     SET boot_changed_through=c.high_water,
         authority_generation=c.authority_generation + CASE WHEN EXISTS (
       SELECT FROM capybara.device_restart_attempts a
        WHERE (a.org_id,a.machine_id,a.service)=(c.org_id,c.machine_id,c.service)
          AND a.phase NOT IN ('finished','expired','abandoned')
          AND (a.phase='prepared' AND a.observed_boot_id IS NULL
               AND OLD.boot_id=a.boot_id::text
               AND NEW.boot_id COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          ) IS NOT TRUE
     ) THEN 1 ELSE 0 END
   WHERE c.org_id=OLD.org_id AND c.machine_id=OLD.id AND c.service='local-agents.agents'
     AND c.high_water>0;
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_boot_change AFTER UPDATE ON device_machines
  FOR EACH ROW WHEN (OLD.boot_id IS DISTINCT FROM NEW.boot_id)
  EXECUTE FUNCTION restart_boot_changed();
