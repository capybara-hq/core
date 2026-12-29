-- Complete the reversible inputs of readRestartEnrollment and readRestartWork.
-- All roles currently allow approvals.decide. Status changes to the global
-- account use the existing cross-org machine revocation transaction (0319).
-- Never try to fan out from accounts under a single org's RLS scope.
-- Membership removal in orgs/offboarding.ts soft-deletes every live
-- personal device in the same transaction (0319). Taking a cursor at
-- membership deletion would invert the conversation -> cursor lock order.

-- Match each side independently. A conversation can move off the device,
-- and its old binding (including its machine identity) still matters.
CREATE OR REPLACE FUNCTION restart_conversation_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  UPDATE capybara.device_restart_cursors c
     SET authority_generation=c.authority_generation+1
    FROM capybara.device_work_bindings b
   WHERE (b.org_id,b.device_id,b.machine_id,b.service)=(c.org_id,c.device_id,c.machine_id,c.service)
     AND b.status<>'stopped'
     AND (b.org_id,b.device_id,b.conversation_id) IN (
       (OLD.org_id,OLD.device_id,OLD.id),(NEW.org_id,NEW.device_id,NEW.id));
  RETURN NULL;
END
$$;
-- The matching launch has a cascading FK to this conversation. Its deletion
-- is covered by restart_launch_changed. No fresh insert can restore a launch.
-- Archive entry already invalidates a snapshot, and an archived conversation
-- cannot be captured. A pure unarchive must not wait for the cursor while
-- holding the conversation: offboarding can cancel a pending relogin (0319)
-- before locking conversations. Check identity changes in either direction.
CREATE OR REPLACE TRIGGER restart_conversation_change
  AFTER UPDATE OF org_id,id,account_id,device_id,kind,external,project_path,archived_at,deleted_at ON conversations
  FOR EACH ROW WHEN (
    (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL) OR
    (OLD.org_id,OLD.id,OLD.account_id,OLD.device_id,OLD.kind,OLD.external->>'extension',
     OLD.external->>'targetKey',OLD.project_path,OLD.deleted_at IS NULL)
    IS DISTINCT FROM
    (NEW.org_id,NEW.id,NEW.account_id,NEW.device_id,NEW.kind,NEW.external->>'extension',
     NEW.external->>'targetKey',NEW.project_path,NEW.deleted_at IS NULL)
  ) EXECUTE FUNCTION restart_conversation_changed();

-- A new instance or lost handle breaks the match. A status report, lease
-- renewal, refreshed handle metadata or reconnect with the same id does not.
CREATE OR REPLACE FUNCTION restart_instance_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF TG_OP='UPDATE' AND
    (OLD.org_id,OLD.device_id,OLD.provider,OLD.handle->>'id',OLD.abandoned_at IS NULL)
      IS NOT DISTINCT FROM
    (NEW.org_id,NEW.device_id,NEW.provider,NEW.handle->>'id',NEW.abandoned_at IS NULL)
  THEN RETURN NULL; END IF;
  UPDATE capybara.device_restart_cursors c
     SET authority_generation=c.authority_generation+1
    FROM capybara.device_work_bindings b
   WHERE (b.org_id,b.device_id,b.machine_id,b.service)=(c.org_id,c.device_id,c.machine_id,c.service)
     AND b.status<>'stopped'
     AND (b.org_id,b.device_id,b.instance_id) IN (
       (OLD.org_id,OLD.device_id,OLD.handle->>'id'),(NEW.org_id,NEW.device_id,NEW.handle->>'id'));
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_instance_change
  AFTER INSERT OR DELETE OR UPDATE OF org_id,device_id,provider,handle,abandoned_at ON device_instances
  FOR EACH ROW EXECUTE FUNCTION restart_instance_changed();

-- A settled tree suppresses a claim, even if it has no remaining binding.
-- Bound the reverse lookup to this enrollment's placement on direct insertion.
CREATE INDEX IF NOT EXISTS restart_message_placement ON device_host_decisions(org_id,device_id,placement_id)
  WHERE kind='message';

CREATE OR REPLACE FUNCTION restart_stop_matters(s device_provider_stop_evidence, removing boolean) RETURNS boolean
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF s.retired_at IS NOT NULL THEN RETURN false; END IF;
  IF s.settled_at IS NULL THEN RETURN true; END IF;
  IF s.source_kind<>'binding' OR s.target_kind<>'tree' THEN RETURN false; END IF;
  -- A concurrent claim can still see a deleted settlement and skip its
  -- own increment. Do not rely on seeing that claim here. Match only the
  -- canonical target prefix used by readRestartWork, never parse legacy text.
  IF removing THEN
    RETURN EXISTS (
      SELECT FROM capybara.device_service_placements p
      WHERE p.org_id=s.org_id AND p.device_id=s.device_id AND p.extension='local-agents'
        AND p.service='agents' AND p.machine_id=s.machine_id AND p.epoch=s.epoch
        AND p.status='sealed' AND starts_with(s.target_id,'['||to_json(p.placement_id)::text||',"')
    );
  END IF;
  RETURN EXISTS (
    SELECT FROM capybara.device_service_placements p
    JOIN capybara.device_host_decisions m
      ON m.org_id=p.org_id AND m.device_id=p.device_id AND m.placement_id=p.placement_id
     AND m.kind='message'
    WHERE p.org_id=s.org_id AND p.device_id=s.device_id AND p.extension='local-agents'
      AND p.service='agents' AND p.machine_id=s.machine_id AND p.epoch=s.epoch
      AND s.target_id='['||to_json(m.placement_id)::text||','||to_json(m.tree_id)::text||']'
  );
END
$$;

-- Count all outstanding launches at this placement, including a conflicting
-- service or a missing binding. An acknowledged display row is just history.
CREATE OR REPLACE FUNCTION restart_launch_matters(l device_local_launches) RETURNS boolean
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  RETURN NOT l.stop_acknowledged AND EXISTS (
    SELECT FROM capybara.device_work_bindings b
    WHERE b.org_id=l.org_id AND b.device_id=l.device_id AND b.status<>'stopped'
      AND (b.placement_id=l.placement_id OR
        (l.service='local-agents.agents' AND
          (b.id=l.binding_id OR b.conversation_id=l.conversation_id)))
  );
END
$$;

CREATE OR REPLACE FUNCTION restart_decision_matters(m device_host_decisions) RETURNS boolean
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  -- Preserve the 0318 start-review fence. Starts may precede placement.
  IF m.kind='start' AND m.scope->>'service'='local-agents.agents' AND
     (m.conversation_id IS NULL OR EXISTS (
       SELECT FROM capybara.device_work_bindings b WHERE b.org_id=m.org_id
         AND b.device_id=m.device_id AND b.status<>'stopped'
         AND (b.conversation_id=m.conversation_id OR
           (b.placement_id=m.placement_id AND b.tree_id=m.tree_id))
     )) THEN RETURN true; END IF;
  IF m.placement_id IS NULL THEN RETURN false; END IF;
  -- A superseded placement admits no extra pending decisions or ambiguous
  -- claims, even when neither tree nor conversation has a matching binding.
  IF NOT EXISTS (
    SELECT FROM capybara.device_service_placements p
    WHERE p.org_id=m.org_id AND p.device_id=m.device_id AND p.placement_id=m.placement_id
      AND p.extension='local-agents' AND p.service='agents' AND p.next_spec IS NOT NULL
  ) AND NOT EXISTS (
    SELECT FROM capybara.device_work_bindings b WHERE b.org_id=m.org_id AND b.device_id=m.device_id
      AND b.status<>'stopped' AND b.placement_id=m.placement_id
      AND (b.tree_id=m.tree_id OR b.conversation_id=m.conversation_id)
  ) THEN RETURN false; END IF;
  IF m.closed_at IS NULL THEN RETURN true; END IF;
  IF m.decision->>'treeEnded'='true' AND EXISTS (
    SELECT FROM capybara.device_work_bindings b WHERE b.org_id=m.org_id
      AND b.device_id=m.device_id AND b.status<>'stopped' AND b.tree_id=m.tree_id
  ) THEN RETURN true; END IF;
  IF m.kind<>'message' THEN RETURN false; END IF;
  -- Mirror the two exclusions in readRestartWork, including NULL dispatch.
  IF m.decision='{"outcome":"accepted"}'::jsonb AND m.dispatched_at IS NOT NULL AND EXISTS (
    SELECT FROM capybara.device_work_bindings b WHERE b.org_id=m.org_id AND b.device_id=m.device_id
      AND b.status<>'stopped' AND b.placement_id=m.placement_id AND b.account_id=m.account_id
      AND b.tree_id=m.tree_id AND b.conversation_id=m.conversation_id
  ) THEN RETURN false; END IF;
  RETURN NOT EXISTS (
    SELECT FROM capybara.device_service_placements p
    JOIN capybara.device_provider_stop_evidence s
      ON s.org_id=p.org_id AND s.device_id=p.device_id AND s.machine_id=p.machine_id AND s.epoch=p.epoch
    WHERE p.org_id=m.org_id AND p.device_id=m.device_id AND p.placement_id=m.placement_id
      AND s.source_kind='binding' AND s.target_kind='tree' AND s.settled_at IS NOT NULL
      AND s.target_id='['||to_json(m.placement_id)::text||','||to_json(m.tree_id)::text||']'
  );
END
$$;

-- Replace the two 0318 evidence triggers rather than count a single write
-- twice. The existing binding, service and placement triggers remain intact.
CREATE OR REPLACE FUNCTION restart_evidence_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
DECLARE
  prior boolean;
  following boolean;
BEGIN
  IF TG_TABLE_NAME='sandbox_operation_intents' THEN
    -- Existence only, never compare command payloads or results.
    prior := OLD.state<>'completed' AND (OLD.state<>'revoked' OR NOT OLD.revoke_acknowledged);
    following := NEW.state<>'completed' AND (NEW.state<>'revoked' OR NOT NEW.revoke_acknowledged);
    IF TG_OP='UPDATE' AND (OLD.org_id,OLD.device_id,prior)=(NEW.org_id,NEW.device_id,following)
      THEN RETURN NULL; END IF;
  ELSE
    IF TG_OP='UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
    IF NOT EXISTS (
      SELECT FROM capybara.device_restart_cursors c
      WHERE (c.org_id,c.device_id) IN ((OLD.org_id,OLD.device_id),(NEW.org_id,NEW.device_id))
    ) THEN RETURN NULL; END IF;
    IF TG_TABLE_NAME='device_provider_stop_evidence' THEN
      -- 0279 makes all columns except settlement and retirement immutable.
      prior := TG_OP<>'INSERT' AND capybara.restart_stop_matters(OLD,true);
      following := TG_OP='INSERT' AND capybara.restart_stop_matters(NEW,false);
    ELSIF TG_TABLE_NAME='device_local_launches' THEN
      prior := TG_OP<>'INSERT' AND capybara.restart_launch_matters(OLD);
      following := TG_OP<>'DELETE' AND capybara.restart_launch_matters(NEW);
    ELSIF TG_TABLE_NAME='device_host_decisions' THEN
      prior := TG_OP<>'INSERT' AND capybara.restart_decision_matters(OLD);
      following := TG_OP<>'DELETE' AND capybara.restart_decision_matters(NEW);
    ELSE
      RAISE EXCEPTION 'unknown restart evidence source';
    END IF;
  END IF;
  IF prior IS NOT TRUE AND following IS NOT TRUE THEN RETURN NULL; END IF;
  WITH affected AS (
    SELECT org_id,machine_id,service FROM capybara.device_restart_cursors
    WHERE (prior AND org_id=OLD.org_id AND device_id=OLD.device_id)
       OR (following AND org_id=NEW.org_id AND device_id=NEW.device_id)
    ORDER BY org_id,machine_id FOR NO KEY UPDATE
  )
  UPDATE capybara.device_restart_cursors c
     SET authority_generation=c.authority_generation+1
    FROM affected a
   WHERE (c.org_id,c.machine_id,c.service)=(a.org_id,a.machine_id,a.service);
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER restart_command_changed
  AFTER INSERT OR DELETE OR UPDATE OF org_id,device_id,state,revoke_acknowledged ON sandbox_operation_intents
  FOR EACH ROW EXECUTE FUNCTION restart_evidence_changed();
CREATE OR REPLACE TRIGGER restart_stop_changed
  AFTER INSERT OR DELETE OR UPDATE ON device_provider_stop_evidence
  FOR EACH ROW EXECUTE FUNCTION restart_evidence_changed();
CREATE OR REPLACE TRIGGER restart_launch_changed
  AFTER INSERT OR DELETE OR UPDATE ON device_local_launches
  FOR EACH ROW EXECUTE FUNCTION restart_evidence_changed();
CREATE OR REPLACE TRIGGER restart_decision_changed
  AFTER INSERT OR DELETE OR UPDATE ON device_host_decisions
  FOR EACH ROW EXECUTE FUNCTION restart_evidence_changed();
