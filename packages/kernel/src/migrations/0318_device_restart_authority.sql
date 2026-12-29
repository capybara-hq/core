-- A matching final projection cannot distinguish A -> B -> A. Every material
-- row change advances the existing cursor in the writer's transaction, also
-- for older replicas, cascades and the launch replacement trigger in 0311.
-- Never allocate an enrollment or a snapshot from a data change.
CREATE OR REPLACE FUNCTION invalidate_restart_work() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
DECLARE
  before_relevant boolean;
  after_relevant boolean;
  prior_binding text;
  next_binding text;
  prior_service_review boolean := false;
  next_service_review boolean := false;
BEGIN
  IF TG_TABLE_NAME IN ('device_service_placements','device_host_services') THEN
    before_relevant := OLD.extension='local-agents' AND OLD.service='agents';
    after_relevant := NEW.extension='local-agents' AND NEW.service='agents';
  ELSIF TG_TABLE_NAME='device_work_bindings' THEN
    -- Any additional outstanding work on the personal device precludes
    -- preparation, including a command that starts and finishes between checks.
    -- Pruning a stopped binding is independent of the current work set.
    before_relevant := OLD.status<>'stopped';
    after_relevant := NEW.status<>'stopped';
  ELSIF TG_TABLE_NAME='device_local_launches' THEN
    before_relevant := OLD.service='local-agents.agents';
    after_relevant := NEW.service='local-agents.agents';
  ELSIF TG_TABLE_NAME='device_host_decisions' THEN
    -- A start review can precede reservation and has no placement. The
    -- dispatch and its launch receipt live on a local message claim.
    before_relevant := OLD.kind='message' OR
      (OLD.kind='start' AND OLD.scope->>'service'='local-agents.agents');
    after_relevant := NEW.kind='message' OR
      (NEW.kind='start' AND NEW.scope->>'service'='local-agents.agents');
  ELSE
    RAISE EXCEPTION 'unknown restart authority source';
  END IF;

  IF before_relevant IS NOT TRUE AND after_relevant IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  -- Repair workers periodically retouch stopping bindings and sealed
  -- placements. That timestamp is scheduling metadata, never evidence.
  -- Normalize only the AFTER trigger's local copy. Compare native rows to
  -- avoid serializing JSON payloads on every repair pass.
  IF TG_OP='UPDATE' THEN
    IF TG_TABLE_NAME IN ('device_service_placements','device_work_bindings') THEN
      NEW.updated_at := OLD.updated_at;
    END IF;
    IF OLD IS NOT DISTINCT FROM NEW THEN
      RETURN NULL;
    END IF;
  END IF;

  -- Ignore history pruning for a different, already stopped conversation.
  -- Check either identity so a conflicting launch or a substituted claim
  -- cannot evade invalidation by changing just one of the identifiers.
  IF TG_TABLE_NAME IN ('device_local_launches','device_host_decisions') THEN
    IF NOT EXISTS (
      SELECT FROM capybara.device_restart_cursors
      WHERE service='local-agents.agents' AND (
        (before_relevant AND org_id=OLD.org_id AND device_id=OLD.device_id)
        OR (after_relevant AND org_id=NEW.org_id AND device_id=NEW.device_id)
      )
    ) THEN
      RETURN NULL;
    END IF;
    IF TG_TABLE_NAME='device_local_launches' THEN
      prior_binding := OLD.binding_id;
      next_binding := NEW.binding_id;
    ELSE
      -- Device-level start reviews are independent of a conversation.
      prior_service_review := OLD.kind='start' AND OLD.conversation_id IS NULL;
      next_service_review := NEW.kind='start' AND NEW.conversation_id IS NULL;
    END IF;
    IF before_relevant AND NOT prior_service_review THEN
      before_relevant := EXISTS (
        SELECT FROM capybara.device_work_bindings b
        WHERE b.org_id=OLD.org_id AND b.device_id=OLD.device_id AND b.status<>'stopped'
          AND (b.id=prior_binding OR b.conversation_id=OLD.conversation_id
            OR (b.placement_id=OLD.placement_id AND b.tree_id=OLD.tree_id))
      );
    END IF;
    IF after_relevant AND NOT next_service_review THEN
      after_relevant := EXISTS (
        SELECT FROM capybara.device_work_bindings b
        WHERE b.org_id=NEW.org_id AND b.device_id=NEW.device_id AND b.status<>'stopped'
          AND (b.id=next_binding OR b.conversation_id=NEW.conversation_id
            OR (b.placement_id=NEW.placement_id AND b.tree_id=NEW.tree_id))
      );
    END IF;
  END IF;

  -- Host decisions do not have an enrollment column. A mismatched machine
  -- or account in the device's work set must also invalidate a snapshot.
  -- Use the device prefix of the cursor's unique index and lock both sides
  -- of a move in enrollment order. No security definer or RLS bypass.
  WITH affected AS (
    SELECT org_id,machine_id,service FROM capybara.device_restart_cursors
    WHERE service='local-agents.agents' AND (
      (before_relevant AND org_id=OLD.org_id AND device_id=OLD.device_id)
      OR (after_relevant AND org_id=NEW.org_id AND device_id=NEW.device_id)
    )
    ORDER BY org_id,machine_id FOR NO KEY UPDATE
  )
  UPDATE capybara.device_restart_cursors c
    SET authority_generation=c.authority_generation+1
    FROM affected a
    WHERE (c.org_id,c.machine_id,c.service)=(a.org_id,a.machine_id,a.service);
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER restart_placement_changed
  AFTER INSERT OR UPDATE OR DELETE ON device_service_placements
  FOR EACH ROW EXECUTE FUNCTION invalidate_restart_work();
CREATE OR REPLACE TRIGGER restart_host_changed
  AFTER INSERT OR UPDATE OR DELETE ON device_host_services
  FOR EACH ROW EXECUTE FUNCTION invalidate_restart_work();
CREATE OR REPLACE TRIGGER restart_binding_changed
  AFTER INSERT OR UPDATE OR DELETE ON device_work_bindings
  FOR EACH ROW EXECUTE FUNCTION invalidate_restart_work();
CREATE OR REPLACE TRIGGER restart_launch_changed
  AFTER INSERT OR UPDATE OR DELETE ON device_local_launches
  FOR EACH ROW EXECUTE FUNCTION invalidate_restart_work();
CREATE OR REPLACE TRIGGER restart_decision_changed
  AFTER INSERT OR UPDATE OR DELETE ON device_host_decisions
  FOR EACH ROW EXECUTE FUNCTION invalidate_restart_work();
