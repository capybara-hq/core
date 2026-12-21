-- Keep retry timing separate from frozen evidence. The schedule disappears with its intent.
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS device_e2b_backstop (
  org_id text NOT NULL,
  allocation_id uuid NOT NULL,
  retry_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, allocation_id),
  FOREIGN KEY (org_id, allocation_id)
    REFERENCES device_create_intents(org_id, allocation_id) ON DELETE CASCADE
);
DROP POLICY IF EXISTS org_scope ON device_e2b_backstop;
CREATE POLICY org_scope ON device_e2b_backstop
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_e2b_backstop ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- Retain the nesting check as defense against a direct UPDATE with a caller-set GUC.
CREATE OR REPLACE FUNCTION apply_e2b_create_receipt() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF capybara.device_cleanup_platform_scope() IS NOT TRUE OR pg_trigger_depth() <> 1 THEN
    RAISE EXCEPTION 'Expected a platform E2B receipt' USING ERRCODE = '23514';
  END IF;
  -- A retired or mismatched pin, disappeared source or concurrent settlement
  -- makes the receipt stale. Lock the credential against retirement for the write.
  PERFORM 1 FROM capybara.device_cleanup_credentials c
    WHERE c.version_id = NEW.platform_version AND c.retired_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM set_config('capybara.e2b_receipt', NEW.allocation_id::text, true);
  UPDATE capybara.device_create_intents i
     SET phase = CASE WHEN NEW.proof = 'empty' THEN 'no_effect' ELSE 'deleted' END,
         engine_resource_id = NEW.sandbox_id
    FROM capybara.device_provider_allocations a
   WHERE i.allocation_id = NEW.allocation_id AND i.platform_version = NEW.platform_version
     AND i.request_digest = NEW.request_digest AND i.provider = 'device-e2b'
     AND i.credential_origin = 'platform' AND i.resource_role = 'instance'
     AND i.phase IN ('abandoned_unresolved','transferred')
     AND i.dispatch_until + interval '120 seconds' <= clock_timestamp()
     AND a.org_id = i.org_id AND a.allocation_id = i.source_id AND a.state = 'retired'
     AND a.provider = i.provider AND a.resource_role = i.resource_role
     AND a.engine_id = i.engine_id::text AND a.deployment_id = i.deployment_id::text
     AND a.instance_generation = i.instance_generation AND a.fence = i.fence
     AND a.cleanup_credential_ref = i.platform_version
     AND a.engine_resource_id IS NOT DISTINCT FROM i.engine_resource_id
     AND (
       (NEW.proof = 'empty' AND NEW.sandbox_id IS NULL AND i.engine_resource_id IS NULL)
       OR (NEW.proof = 'missing' AND i.phase = 'transferred' AND NEW.sandbox_id = i.engine_resource_id)
       OR (NEW.proof = 'removed' AND NEW.sandbox_id ~ '^[a-z0-9]{1,56}$'
           AND (i.engine_resource_id IS NULL OR NEW.sandbox_id = i.engine_resource_id))
     );
  PERFORM set_config('capybara.e2b_receipt', '', true);
  RETURN NULL;
END
$$;
REVOKE EXECUTE ON FUNCTION capybara.apply_e2b_create_receipt() FROM PUBLIC;
CREATE OR REPLACE FUNCTION guard_device_create_intent() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.phase IN ('pending','identified') OR OLD.source_id IS NOT NULL AND EXISTS (
      SELECT FROM capybara.device_provider_allocations WHERE org_id = OLD.org_id
        AND allocation_id = OLD.source_id AND state <> 'retired'
    ) THEN
      RAISE EXCEPTION 'Outstanding device request' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.dispatched_at IS NOT NULL OR NEW.phase <> 'pending' OR NEW.reconcile_failures <> 0 OR NOT EXISTS (
      SELECT FROM capybara.device_provider_allocations a WHERE a.org_id = NEW.org_id
        AND a.allocation_id = NEW.source_id AND a.state = 'reserved'
        AND a.provider = NEW.provider AND a.deployment_id = NEW.deployment_id::text
        AND a.engine_id = NEW.engine_id::text AND a.resource_role = NEW.resource_role
        AND a.instance_generation = NEW.instance_generation AND a.fence = NEW.fence
        AND a.parent_fs_allocation_id IS NOT DISTINCT FROM NEW.parent_fs_allocation_id
        AND a.created_at = NEW.created_at
        AND a.credential_origin = NEW.credential_origin
        AND a.cleanup_credential_ref IS NOT DISTINCT FROM coalesce(NEW.org_version, NEW.platform_version)
      FOR UPDATE
    ) THEN
      RAISE EXCEPTION 'Invalid device reservation' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['source_id','dispatched_at','engine_resource_id','phase','claim_generation','claim_until','retry_at','reconcile_failures'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['source_id','dispatched_at','engine_resource_id','phase','claim_generation','claim_until','retry_at','reconcile_failures'])
     OR (OLD.source_id IS NULL AND NEW.source_id IS NOT NULL)
     OR (OLD.engine_resource_id IS NOT NULL AND NEW.engine_resource_id IS DISTINCT FROM OLD.engine_resource_id)
     OR (OLD.phase NOT IN ('pending','identified') AND NEW IS DISTINCT FROM OLD AND NOT (
          -- Only the nested transition from apply_e2b_create_receipt. The existing
          -- id, when present, remains immutable under the check above.
          coalesce(current_setting('capybara.e2b_receipt', true), '') = OLD.allocation_id::text
          AND pg_trigger_depth() = 2 AND capybara.device_cleanup_platform_scope() IS TRUE
          AND OLD.provider = 'device-e2b' AND OLD.credential_origin = 'platform'
          AND OLD.phase IN ('abandoned_unresolved','transferred')
          AND NEW.phase IN ('no_effect','deleted')
          AND (to_jsonb(NEW) - ARRAY['phase','engine_resource_id']) =
              (to_jsonb(OLD) - ARRAY['phase','engine_resource_id'])
     ))
     OR NEW.claim_generation < OLD.claim_generation
     OR NEW.reconcile_failures < OLD.reconcile_failures
     -- Charging one failure consumes the live claim. Reopening it requires a new generation.
     OR (OLD.claim_until IS NULL AND NEW.claim_until IS NOT NULL AND NEW.claim_generation = OLD.claim_generation)
     OR (NEW.reconcile_failures > OLD.reconcile_failures AND (
         NEW.reconcile_failures <> OLD.reconcile_failures + 1
         OR OLD.phase <> 'pending' OR OLD.claim_generation = 0
         OR NEW.claim_generation <> OLD.claim_generation
         OR OLD.claim_until IS NULL OR OLD.claim_until <= clock_timestamp()
         OR NEW.claim_until IS NOT NULL
     ))
  THEN
    RAISE EXCEPTION 'Cannot rewrite device request' USING ERRCODE = '23514';
  END IF;
  IF NEW.phase = 'abandoned_unresolved' AND OLD.phase <> NEW.phase AND NEW.credential_origin = 'platform' THEN
    IF OLD.phase <> 'pending' OR NOT (
         -- The 401 retire (0293): the pinned version is retired.
         EXISTS (
           SELECT FROM capybara.device_cleanup_credentials c
           WHERE c.route_version = NEW.route_version AND c.version_id = NEW.platform_version
             AND c.retired_at IS NOT NULL
         )
         -- The lost-create reconcile, only under its live claim: at the failure or time cap, or
         -- after it recorded several matching sandboxes (create_multiple).
         OR (OLD.claim_generation > 0 AND NEW.claim_generation = OLD.claim_generation
             AND OLD.claim_until IS NOT NULL AND OLD.claim_until > clock_timestamp()
             AND (NEW.reconcile_failures >= 20
                  OR NEW.created_at <= clock_timestamp() - interval '168 hours'
                  OR EXISTS (
                    SELECT FROM capybara.device_orphan_records r
                    WHERE r.allocation_id::text = NEW.allocation_id::text AND r.reason = 'create_multiple'
                  )))
       ) THEN
      RAISE EXCEPTION 'Missing terminal erasure authority' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.phase IN ('transferred','abandoned_unresolved') AND NEW.phase <> OLD.phase THEN
    IF (NEW.phase = 'transferred' AND NEW.engine_resource_id IS NULL AND NEW.credential_origin = 'org')
       OR NOT EXISTS (
         SELECT FROM capybara.orgs o JOIN capybara.device_erasure_passes p ON p.org_id=o.id
         WHERE o.id=NEW.org_id AND o.deleted_at IS NOT NULL AND p.phase='staging'
         FOR UPDATE OF o,p
       ) THEN
      RAISE EXCEPTION 'Missing terminal erasure authority' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF OLD.source_id IS NOT NULL AND NEW.source_id IS NULL AND NOT EXISTS (
    SELECT FROM capybara.device_provider_allocations WHERE org_id = OLD.org_id
      AND allocation_id = OLD.source_id AND state = 'retired' FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'Unfenced allocation' USING ERRCODE = '23514';
  END IF;
  IF NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at THEN
    IF OLD.dispatched_at IS NOT NULL OR NEW.dispatched_at IS NULL OR NEW.source_id IS NULL
       OR NEW.phase <> 'pending' OR OLD.phase <> 'pending' OR NOT EXISTS (
         SELECT FROM capybara.device_provider_allocations WHERE org_id = NEW.org_id
           AND allocation_id = NEW.source_id AND state = 'reserved' AND fence = NEW.fence FOR UPDATE
       ) THEN
      RAISE EXCEPTION 'Device dispatch unavailable' USING ERRCODE = '23514';
    END IF;
    -- Take the time only after acquiring the reservation lock.
    NEW.dispatched_at := clock_timestamp();
    IF NEW.dispatched_at >= OLD.dispatch_until THEN
      RAISE EXCEPTION 'Device dispatch expired' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
