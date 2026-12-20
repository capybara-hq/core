-- E2B create finality (#2312 PR 4, spec §5.2): the lost-create reconcile counts its failed
-- lookups on the intent, and a platform-origin intent may end abandoned_unresolved from pending
-- under the reconcile's live claim at the failure cap (20), the time cap (168 h) or after a
-- multi-match settle wrote its create_multiple orphan record. The 401 retire path (0293) and the
-- org-origin erasure path are unchanged. Expand only.
SET LOCAL lock_timeout = '5s';

ALTER TABLE device_create_intents
  ADD COLUMN IF NOT EXISTS reconcile_failures integer NOT NULL DEFAULT 0
    CHECK (reconcile_failures >= 0);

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
     OR (OLD.phase NOT IN ('pending','identified') AND NEW IS DISTINCT FROM OLD)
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
