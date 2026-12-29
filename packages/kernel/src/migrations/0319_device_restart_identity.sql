-- Increment the existing cursor in the writer's transaction and org scope.
-- This preserves a change away and back, even within one transaction. A
-- cursor is never created by a trigger. Initial collection must hold the
-- authority locks, and later transitions must compare the generation again
-- under lock. Never rewrite an attempt or its committed delivery here.

-- The enrollment owns the cursor by FK. The underlying personal device
-- cannot be deleted while that enrollment is referenced.
CREATE OR REPLACE FUNCTION restart_device_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  UPDATE capybara.device_restart_cursors c
     SET authority_generation = c.authority_generation + 1
   WHERE (c.org_id, c.device_id) IN ((OLD.org_id, OLD.id), (NEW.org_id, NEW.id));
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_device_change AFTER UPDATE ON devices
  FOR EACH ROW WHEN (
    (OLD.org_id, OLD.id, OLD.owner_kind, OLD.owner_account_id, OLD.provider, OLD.mode,
     OLD.deleted_at, OLD.logged_out_at, OLD.files_destroyed_at, OLD.engine_unauthorized_at)
    IS DISTINCT FROM
    (NEW.org_id, NEW.id, NEW.owner_kind, NEW.owner_account_id, NEW.provider, NEW.mode,
     NEW.deleted_at, NEW.logged_out_at, NEW.files_destroyed_at, NEW.engine_unauthorized_at)
  ) EXECUTE FUNCTION restart_device_changed();

-- The OS boot, program run, version and last-seen report are expected to
-- change. They must be independently verified at each authenticated step.
-- An unresolved legacy fence on any enrollment blocks the entire device.
CREATE OR REPLACE FUNCTION restart_enrollment_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  UPDATE capybara.device_restart_cursors c
     SET authority_generation = c.authority_generation + 1
   WHERE (c.org_id, c.device_id) IN ((OLD.org_id, OLD.device_id), (NEW.org_id, NEW.device_id))
     AND (c.machine_id IN (OLD.id, NEW.id)
       OR OLD.legacy_settlement_fence IS NOT NULL OR NEW.legacy_settlement_fence IS NOT NULL
       OR (OLD.id IS NOT NULL AND OLD.revoked_at IS NULL)
       OR (NEW.id IS NOT NULL AND NEW.revoked_at IS NULL));
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_enrollment_lifecycle AFTER INSERT OR DELETE ON device_machines
  FOR EACH ROW EXECUTE FUNCTION restart_enrollment_changed();
CREATE OR REPLACE TRIGGER restart_enrollment_change AFTER UPDATE ON device_machines
  FOR EACH ROW WHEN (
    (OLD.org_id, OLD.device_id, OLD.id, OLD.account_id, OLD.credential_hash, OLD.os, OLD.arch,
     OLD.consent, OLD.consent_revision, OLD.pending_ceiling_reductions, OLD.revoked_at,
     OLD.debt_commitment, OLD.debt_key_unavailable, OLD.legacy_settlement_fence)
    IS DISTINCT FROM
    (NEW.org_id, NEW.device_id, NEW.id, NEW.account_id, NEW.credential_hash, NEW.os, NEW.arch,
     NEW.consent, NEW.consent_revision, NEW.pending_ceiling_reductions, NEW.revoked_at,
     NEW.debt_commitment, NEW.debt_key_unavailable, NEW.legacy_settlement_fence)
  ) EXECUTE FUNCTION restart_enrollment_changed();

CREATE OR REPLACE FUNCTION restart_consent_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
  UPDATE capybara.device_restart_cursors c
     SET authority_generation = c.authority_generation + 1
   WHERE (c.org_id = OLD.org_id AND c.machine_id = OLD.machine_id
          AND (OLD.kind = 'hostServices' OR OLD.service = c.service))
      OR (c.org_id = NEW.org_id AND c.machine_id = NEW.machine_id
          AND (NEW.kind = 'hostServices' OR NEW.service = c.service));
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_consent_change AFTER INSERT OR UPDATE OR DELETE ON device_owner_consents
  FOR EACH ROW EXECUTE FUNCTION restart_consent_changed();

-- Person modes belong to conversations. Editing a mode on a different
-- conversation on the same device cannot authorize these trees.
CREATE OR REPLACE FUNCTION restart_mode_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
  UPDATE capybara.device_restart_cursors c
     SET authority_generation = c.authority_generation + 1
    FROM capybara.device_work_bindings b
   WHERE b.org_id = c.org_id AND b.machine_id = c.machine_id AND b.service = c.service
     AND b.status <> 'stopped'
     AND (b.org_id, b.device_id, b.conversation_id) IN (
       (OLD.org_id, OLD.device_id, OLD.conversation_id),
       (NEW.org_id, NEW.device_id, NEW.conversation_id));
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_mode_change AFTER INSERT OR UPDATE OR DELETE ON device_person_modes
  FOR EACH ROW EXECUTE FUNCTION restart_mode_changed();

-- Include every dependency kind. Introducing a delegation itself breaks
-- eligibility, even if the same person mode is subsequently restored.
-- A cascade from binding deletion is covered by the binding's own trigger.
CREATE OR REPLACE FUNCTION restart_dependency_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
  UPDATE capybara.device_restart_cursors c
     SET authority_generation = c.authority_generation + 1
    FROM capybara.device_work_bindings b
   WHERE b.org_id = c.org_id AND b.machine_id = c.machine_id AND b.service = c.service
     AND b.status <> 'stopped'
     AND (b.org_id, b.id) IN ((OLD.org_id, OLD.binding_id), (NEW.org_id, NEW.binding_id));
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_dependency_change AFTER INSERT OR UPDATE OR DELETE ON device_work_dependencies
  FOR EACH ROW EXECUTE FUNCTION restart_dependency_changed();

-- Detached stop obligations have no current machine target.
CREATE OR REPLACE FUNCTION restart_debt_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
  UPDATE capybara.device_restart_cursors c
     SET authority_generation = c.authority_generation + 1
   WHERE (c.org_id, c.device_id) IN ((OLD.org_id, OLD.device_id), (NEW.org_id, NEW.device_id));
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_debt_change AFTER INSERT OR UPDATE OR DELETE ON device_enrollment_debts
  FOR EACH ROW EXECUTE FUNCTION restart_debt_changed();

-- Match assertDeviceAvailable. A replacement generation is a new disable.
-- Worker pagination and pruning an already completed gate have no effect.
CREATE OR REPLACE FUNCTION restart_withdrawal_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND
    (OLD.org_id, OLD.scope, OLD.provider, OLD.generation, OLD.state = 'complete')
    IS NOT DISTINCT FROM
    (NEW.org_id, NEW.scope, NEW.provider, NEW.generation, NEW.state = 'complete')
  THEN RETURN NULL; END IF;
  UPDATE capybara.device_restart_cursors c
     SET authority_generation = c.authority_generation + 1
    FROM capybara.devices d
   WHERE d.org_id = c.org_id AND d.id = c.device_id
     AND ((OLD.state <> 'complete' AND OLD.org_id = c.org_id
           AND (OLD.scope = 'org' OR OLD.provider = d.provider))
       OR (NEW.state <> 'complete' AND NEW.org_id = c.org_id
           AND (NEW.scope = 'org' OR NEW.provider = d.provider)));
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_withdrawal_change AFTER INSERT OR UPDATE OR DELETE ON device_withdrawals
  FOR EACH ROW EXECUTE FUNCTION restart_withdrawal_changed();

-- Replacing an enrollment starts with a pending decision. A cancellation
-- can restore the same predecessor without changing its saved machine row.
CREATE OR REPLACE FUNCTION restart_relogin_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
  UPDATE capybara.device_restart_cursors c
     SET authority_generation = c.authority_generation + 1
   WHERE (OLD.outcome = 'pending' AND OLD.org_id = c.org_id
          AND (OLD.device_id = c.device_id OR OLD.predecessor_id = c.machine_id))
      OR (NEW.outcome = 'pending' AND NEW.org_id = c.org_id
          AND (NEW.device_id = c.device_id OR NEW.predecessor_id = c.machine_id));
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_relogin_change AFTER INSERT OR UPDATE OR DELETE ON device_relogin
  FOR EACH ROW EXECUTE FUNCTION restart_relogin_changed();
