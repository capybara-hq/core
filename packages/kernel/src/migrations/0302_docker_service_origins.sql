-- Docker launches belong to a specific instance allocation and its verified agent.
-- Keep E2B and enrollment origins disjoint, including during rolling upgrades.
ALTER TABLE device_provider_allocations ADD COLUMN IF NOT EXISTS docker_incarnation text
  CHECK (docker_incarnation IS NULL OR
         (provider='device-docker' AND resource_role='instance' AND docker_incarnation <> ''));
ALTER TABLE device_provider_allocations ADD COLUMN IF NOT EXISTS docker_config jsonb;
ALTER TABLE device_work_bindings ADD COLUMN IF NOT EXISTS docker_allocation_id uuid;
ALTER TABLE device_work_bindings DROP CONSTRAINT IF EXISTS device_work_origin;
ALTER TABLE device_work_bindings DROP CONSTRAINT IF EXISTS device_work_origin_v2;
ALTER TABLE device_work_bindings ADD CONSTRAINT device_work_origin_v2 CHECK (
  (docker_allocation_id IS NULL AND e2b_allocation_id IS NULL AND (status='stopped' OR
     (machine_id IS NOT NULL AND epoch IS NOT NULL AND epoch<>'')))
  OR (num_nonnulls(e2b_allocation_id,docker_allocation_id)=1 AND
      machine_id IS NULL AND epoch IS NULL AND tree_id IS NOT NULL)
);

-- The allocation's engine identity remains immutable. Only a bound Docker instance
-- can publish its settle result, once. A replacement needs a new allocation.
CREATE OR REPLACE FUNCTION guard_device_provider_allocation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pin text[] := ARRAY['cleanup_credential_ref','platform_credential_ref'];
BEGIN
  IF (to_jsonb(NEW) - 'state' - 'engine_resource_id' - 'docker_incarnation' - 'docker_config' - pin) IS DISTINCT FROM
     (to_jsonb(OLD) - 'state' - 'engine_resource_id' - 'docker_incarnation' - 'docker_config' - pin)
     OR (NEW.docker_config IS DISTINCT FROM OLD.docker_config AND
         (OLD.docker_config IS NOT NULL OR NEW.docker_incarnation IS NULL OR OLD.docker_incarnation IS NOT NULL))
     OR (NEW.docker_incarnation IS DISTINCT FROM OLD.docker_incarnation AND
         (OLD.docker_incarnation IS NOT NULL OR OLD.state <> 'bound' OR NEW.state <> 'bound'))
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

CREATE TABLE IF NOT EXISTS device_docker_service_tags (
  org_id text NOT NULL,
  device_id text NOT NULL,
  binding_id text NOT NULL,
  tag text NOT NULL CHECK (tag ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  PRIMARY KEY (org_id,device_id,tag),
  FOREIGN KEY (org_id,binding_id) REFERENCES device_work_bindings(org_id,id)
);
CREATE INDEX IF NOT EXISTS device_docker_tags_by_binding ON device_docker_service_tags(org_id,binding_id,tag);
DROP POLICY IF EXISTS org_scope ON device_docker_service_tags;
CREATE POLICY org_scope ON device_docker_service_tags USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_docker_service_tags ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- Lock the binding against a concurrent stop. Once stopping is visible the tag
-- set cannot grow. A replacement appends to the same tree without forgetting tags.
CREATE OR REPLACE FUNCTION guard_docker_service_tag() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND EXISTS (
    SELECT FROM capybara.device_work_bindings b
    JOIN capybara.device_provider_allocations a ON a.org_id=b.org_id
      AND a.device_id=b.device_id AND a.allocation_id=b.docker_allocation_id
    WHERE b.org_id=NEW.org_id AND b.id=NEW.binding_id AND b.device_id=NEW.device_id
      AND b.status='running' AND a.provider='device-docker' AND a.resource_role='instance'
      AND a.engine_resource_id=b.instance_id AND a.state='bound' AND a.docker_incarnation IS NOT NULL
    FOR SHARE OF b,a
  ) THEN RETURN NEW; END IF;
  IF TG_OP = 'DELETE' AND (
    EXISTS (SELECT FROM capybara.device_erasure_passes p JOIN capybara.orgs o ON o.id=p.org_id
      WHERE p.org_id=OLD.org_id AND o.deleted_at IS NOT NULL AND p.phase='complete')
    OR EXISTS (SELECT FROM capybara.devices d JOIN capybara.accounts a ON a.id=d.owner_account_id
      WHERE d.org_id=OLD.org_id AND d.id=OLD.device_id AND d.deleted_at IS NOT NULL
      AND d.files_destroyed_at IS NOT NULL AND a.status='disabled' AND a.erasure_requested)
  ) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Cannot change Docker launch evidence' USING ERRCODE = '23514';
END
$$;
CREATE OR REPLACE TRIGGER guard_docker_service_tag BEFORE INSERT OR UPDATE OR DELETE
  ON device_docker_service_tags FOR EACH ROW EXECUTE FUNCTION guard_docker_service_tag();
