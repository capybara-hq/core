CREATE TABLE IF NOT EXISTS device_kubernetes_engines (
  engine_id uuid PRIMARY KEY,
  deployment_id uuid NOT NULL,
  cluster_uid text NOT NULL CHECK (cluster_uid <> ''),
  namespace text NOT NULL CHECK (namespace <> ''),
  enrolled_by text NOT NULL CHECK (enrolled_by IN ('system','operator')),
  enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retired_at timestamptz,
  retired_reason text CHECK (retired_reason IN ('reenrolled','cluster_lost')),
  CHECK ((retired_at IS NULL) = (retired_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS device_kubernetes_current ON device_kubernetes_engines ((true))
  WHERE retired_at IS NULL;

CREATE TABLE IF NOT EXISTS device_kubernetes_probe (
  deployment_id text PRIMARY KEY,
  cluster_uid text NOT NULL,
  namespace text NOT NULL,
  policy_digest text NOT NULL,
  ok boolean NOT NULL,
  checked_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS device_kubernetes_inventory_sightings (
  org_id text NOT NULL,
  allocation_id uuid NOT NULL,
  engine_id uuid NOT NULL REFERENCES device_kubernetes_engines(engine_id),
  object_kind text NOT NULL CHECK (object_kind IN ('pod','networkpolicy','pvc')),
  object_uid uuid NOT NULL,
  phase text NOT NULL DEFAULT 'seen' CHECK (phase IN ('seen','deleting','outcome_unknown')),
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  PRIMARY KEY (org_id,allocation_id,object_kind,object_uid),
  FOREIGN KEY (org_id,allocation_id) REFERENCES device_provider_allocations(org_id,allocation_id) ON DELETE CASCADE,
  CHECK ((phase='seen') = (attempted_at IS NULL))
);
DROP POLICY IF EXISTS org_scope ON device_kubernetes_inventory_sightings;
CREATE POLICY org_scope ON device_kubernetes_inventory_sightings
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_kubernetes_inventory_sightings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- Locate the unnamed checks by relation and exact column set, independent of creation order.
-- capybara:allow-destructive replace only the provider and orphan checks below, preserving existing rows
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conrelid::regclass AS rel, conname FROM pg_constraint
    WHERE contype='c' AND (conrelid, ARRAY(
      SELECT attname::text FROM pg_attribute WHERE attrelid=conrelid AND attnum=ANY(conkey) ORDER BY attname
    )) IN (
      ('device_cleanup_routes'::regclass, ARRAY['provider']),
      ('device_cleanup_routes'::regclass, ARRAY['credential_origin','provider']),
      ('device_cleanup_resources'::regclass, ARRAY['provider']),
      ('device_create_intents'::regclass, ARRAY['provider','resource_role']),
      ('device_cleanup_lookups'::regclass, ARRAY['provider','resource_role']),
      ('device_orphan_records'::regclass, ARRAY['provider']),
      ('device_orphan_records'::regclass, ARRAY['reason']),
      ('device_orphan_records'::regclass, ARRAY['provider','resource_role']),
      ('device_orphan_records'::regclass, ARRAY['allocation_id','reason'])
    )
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', c.rel, c.conname);
  END LOOP;
END
$$;

ALTER TABLE device_cleanup_routes
  ADD CONSTRAINT cleanup_route_provider CHECK (provider IN ('device-docker','device-e2b','device-kubernetes')),
  ADD CONSTRAINT cleanup_route_keyless CHECK (
    (credential_origin <> 'keyless' OR provider IN ('device-docker','device-kubernetes'))
    AND (provider <> 'device-kubernetes' OR credential_origin='keyless'));
ALTER TABLE device_cleanup_resources ADD CONSTRAINT cleanup_resource_provider
  CHECK (provider IN ('device-docker','device-e2b','device-kubernetes'));
ALTER TABLE device_create_intents ADD CONSTRAINT create_intent_role
  CHECK (provider='device-docker' OR resource_role='instance' OR (provider='device-kubernetes' AND resource_role='workspace'));
ALTER TABLE device_cleanup_lookups ADD CONSTRAINT cleanup_lookup_role
  CHECK (provider='device-docker' OR resource_role='instance' OR (provider='device-kubernetes' AND resource_role='workspace'));
ALTER TABLE device_orphan_records
  ADD CONSTRAINT orphan_provider CHECK (provider IN ('device-docker','device-e2b','device-kubernetes')),
  ADD CONSTRAINT orphan_role CHECK (provider='device-docker' OR resource_role IS NULL OR resource_role='instance'
    OR (provider='device-kubernetes' AND resource_role='workspace')),
  ADD CONSTRAINT orphan_reason CHECK (reason IN ('erasure_unresolved','erasure_abandoned','key_revoked','create_multiple','create_unresolved','cluster_lost')),
  ADD CONSTRAINT orphan_reason_by_kind CHECK (CASE WHEN allocation_id IS NULL THEN reason IN ('erasure_abandoned','key_revoked','cluster_lost')
    ELSE reason IN ('erasure_unresolved','key_revoked','create_multiple','create_unresolved','cluster_lost') END);

ALTER TABLE device_provider_allocations DROP CONSTRAINT IF EXISTS device_provider_allocations_credential_check;
ALTER TABLE device_provider_allocations ADD CONSTRAINT device_provider_allocations_credential_check CHECK (
  credential_origin IN ('org','platform','keyless')
  AND (credential_origin <> 'keyless' OR (cleanup_credential_ref IS NULL AND provider IN ('device-docker','device-kubernetes')))
  AND (cleanup_credential_ref IS NOT NULL OR credential_origin = 'keyless' OR state = 'retired')
  AND (provider <> 'device-e2b' OR credential_origin = 'platform')
  AND (provider <> 'device-kubernetes' OR (credential_origin='keyless' AND resource_role IN ('instance','workspace'))));

-- The immutable recovery tuple must survive org erasure without a foreign key to the org.
ALTER TABLE device_cleanup_recovery ADD COLUMN IF NOT EXISTS kubernetes_allocation_id uuid;
CREATE OR REPLACE FUNCTION check_kubernetes_recovery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM capybara.device_cleanup_resources r
    WHERE r.key_version=NEW.key_version AND r.digest=NEW.digest
    AND (r.provider='device-kubernetes')=(NEW.kubernetes_allocation_id IS NOT NULL)
    AND (r.provider<>'device-kubernetes' OR (NEW.credential_origin='keyless'
      AND NEW.e2b_allocation_id IS NULL AND NEW.e2b_dispatch_until IS NULL)))
  THEN RAISE EXCEPTION 'Invalid recovery provider' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER check_kubernetes_recovery BEFORE INSERT ON device_cleanup_recovery
  FOR EACH ROW EXECUTE FUNCTION check_kubernetes_recovery();

ALTER TABLE device_provider_allocations ADD COLUMN IF NOT EXISTS kubernetes_incarnation text
  CHECK (kubernetes_incarnation IS NULL OR
         (provider='device-kubernetes' AND resource_role='instance' AND kubernetes_incarnation <> ''));
ALTER TABLE device_work_bindings ADD COLUMN IF NOT EXISTS kubernetes_allocation_id uuid;
ALTER TABLE device_work_bindings DROP CONSTRAINT IF EXISTS device_work_origin;
ALTER TABLE device_work_bindings ADD CONSTRAINT device_work_origin CHECK (
  (kubernetes_allocation_id IS NULL AND docker_allocation_id IS NULL AND e2b_allocation_id IS NULL AND (status='stopped' OR
     (machine_id IS NOT NULL AND epoch IS NOT NULL AND epoch<>'')))
  OR (num_nonnulls(e2b_allocation_id,docker_allocation_id,kubernetes_allocation_id)=1 AND
      machine_id IS NULL AND epoch IS NULL AND (tree_id IS NOT NULL OR (kubernetes_allocation_id IS NOT NULL AND tag IS NOT NULL)))
);

-- The allocation's engine identity remains immutable. Only a bound Docker or Kubernetes instance
-- may advance its settle pin after restart. The cleanup config stays immutable.
CREATE OR REPLACE FUNCTION guard_device_provider_allocation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pin text[] := ARRAY['cleanup_credential_ref','platform_credential_ref'];
BEGIN
  IF (to_jsonb(NEW) - 'state' - 'engine_resource_id' - 'docker_incarnation' - 'kubernetes_incarnation' - 'docker_config' - pin) IS DISTINCT FROM
     (to_jsonb(OLD) - 'state' - 'engine_resource_id' - 'docker_incarnation' - 'kubernetes_incarnation' - 'docker_config' - pin)
     OR (NEW.docker_config IS DISTINCT FROM OLD.docker_config AND
         (OLD.docker_config IS NOT NULL OR NEW.docker_incarnation IS NULL OR OLD.docker_incarnation IS NOT NULL))
     OR (NEW.docker_incarnation IS DISTINCT FROM OLD.docker_incarnation AND
         (NEW.docker_incarnation IS NULL OR OLD.state <> 'bound' OR NEW.state <> 'bound'))
     OR (NEW.kubernetes_incarnation IS DISTINCT FROM OLD.kubernetes_incarnation AND
         (NEW.kubernetes_incarnation IS NULL OR OLD.state <> 'bound' OR NEW.state <> 'bound'))
     OR (OLD.engine_resource_id IS NOT NULL AND NEW.engine_resource_id IS DISTINCT FROM OLD.engine_resource_id)
     OR (NEW.cleanup_credential_ref IS DISTINCT FROM OLD.cleanup_credential_ref
         AND (NEW.cleanup_credential_ref IS NOT NULL OR OLD.state <> 'retired'))
     OR (OLD.state = 'retired' AND (to_jsonb(NEW) - pin) IS DISTINCT FROM (to_jsonb(OLD) - pin))
     OR (OLD.state = 'retiring' AND NEW.state NOT IN ('retiring','retired'))
  THEN
    RAISE EXCEPTION 'Cannot rebind a device allocation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

ALTER TABLE device_create_intents DROP CONSTRAINT IF EXISTS device_create_intents_unresolved_check;
ALTER TABLE device_create_intents ADD CONSTRAINT device_create_intents_unresolved_check
  CHECK (phase <> 'abandoned_unresolved' OR credential_origin IN ('org','platform')
    OR (provider='device-kubernetes' AND credential_origin='keyless'));

-- Preserve the frozen E2B receipt path in 0304. Only the retired engine authorizes keyless loss.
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
  IF NEW.provider='device-kubernetes' AND NEW.phase='abandoned_unresolved' AND OLD.phase<>NEW.phase THEN
    IF OLD.phase<>'pending' OR OLD.engine_resource_id IS NOT NULL OR NEW.credential_origin<>'keyless'
       OR capybara.device_cleanup_platform_scope() IS NOT TRUE OR NOT EXISTS (
         SELECT FROM capybara.device_kubernetes_engines k WHERE k.engine_id=OLD.engine_id
           AND k.deployment_id=OLD.deployment_id AND k.retired_at IS NOT NULL AND k.retired_reason='cluster_lost'
       ) THEN
      RAISE EXCEPTION 'Missing cluster loss authority' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.phase = 'abandoned_unresolved' AND OLD.phase <> NEW.phase AND NEW.credential_origin = 'platform' THEN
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

-- Retain the exact loss anchor until explicit reset or org handoff. No FK: org erasure
-- deletes allocations before devices and preserves the handoff on the private request.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS kubernetes_lost_allocation_id uuid
  CHECK (kubernetes_lost_allocation_id IS NULL OR
    (provider IS NOT DISTINCT FROM 'device-kubernetes' AND engine_unauthorized_at IS NOT NULL));

CREATE TABLE IF NOT EXISTS device_kubernetes_probe_cleanup (
  deployment_id text NOT NULL,
  cluster_uid text NOT NULL,
  namespace text NOT NULL,
  run_id uuid PRIMARY KEY,
  objects jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
