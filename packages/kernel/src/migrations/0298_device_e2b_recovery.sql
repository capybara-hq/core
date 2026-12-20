-- A route carries the exact alias decision at allocation time. The existing
-- platform policy and immutable route trigger also cover this column.
ALTER TABLE device_cleanup_routes ADD COLUMN IF NOT EXISTS e2b_private_policy text
  CHECK (e2b_private_policy IS NULL OR (provider='device-e2b' AND e2b_private_policy ~ '^[a-f0-9]{64}$'));

-- The org and its intent may be gone before an attempt. Preserve only the opaque
-- allocation UUID and dispatch deadline on platform work, never the marker or org.
-- The existing guard_device_cleanup_work makes these fields immutable.
ALTER TABLE device_cleanup_recovery
  ADD COLUMN IF NOT EXISTS e2b_allocation_id uuid,
  ADD COLUMN IF NOT EXISTS e2b_dispatch_until timestamptz;
ALTER TABLE device_cleanup_lookups
  ADD COLUMN IF NOT EXISTS e2b_dispatch_until timestamptz,
  ADD COLUMN IF NOT EXISTS e2b_request_digest bytea;

-- A cloud tree is bound to its original allocation instead of a machine
-- enrollment. A tag's tree is assigned at admission and never inferred from
-- the conversation, service name or the current device owner.
ALTER TABLE device_work_bindings ADD COLUMN IF NOT EXISTS e2b_allocation_id uuid;
ALTER TABLE device_work_bindings DROP CONSTRAINT IF EXISTS device_work_origin;
ALTER TABLE device_work_bindings ADD CONSTRAINT device_work_origin CHECK (
  (e2b_allocation_id IS NULL AND (status='stopped' OR
     (machine_id IS NOT NULL AND epoch IS NOT NULL AND epoch<>'')))
  OR (e2b_allocation_id IS NOT NULL AND machine_id IS NULL AND epoch IS NULL AND tree_id IS NOT NULL)
);
ALTER TABLE device_e2b_tags ADD COLUMN IF NOT EXISTS tree_binding_id text;
CREATE INDEX IF NOT EXISTS device_e2b_tree_tags ON device_e2b_tags(org_id,device_id,tree_binding_id)
 WHERE tree_binding_id IS NOT NULL;

-- Every host stop writer updates the same row in the outbox transaction.
-- Capture the allocation at placement creation, never by current device on retry.
ALTER TABLE device_host_services ADD COLUMN IF NOT EXISTS e2b_allocation_id uuid;
CREATE OR REPLACE FUNCTION record_e2b_host_stop() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' OR (OLD.stop_owed_at IS NULL AND NEW.stop_owed_at IS NULL) THEN
    NEW.e2b_allocation_id := (SELECT a.allocation_id FROM capybara.device_provider_allocations a
      JOIN capybara.devices d ON d.org_id=a.org_id AND d.id=a.device_id AND d.provider=a.provider
      WHERE a.org_id=NEW.org_id AND a.device_id=NEW.device_id AND a.provider='device-e2b'
        AND a.resource_role='instance' AND a.state='bound');
  ELSE
    NEW.e2b_allocation_id := OLD.e2b_allocation_id;
  END IF;
  IF NEW.stop_owed_at IS NOT NULL AND NEW.e2b_allocation_id IS NOT NULL AND NEW.placement_id IS NOT NULL THEN
    -- A repeated placement gets a new clock and obligation only after proof.
    -- Owed or terminally retired evidence cannot be replaced by a retry.
    DELETE FROM capybara.device_provider_stop_evidence
      WHERE org_id=NEW.org_id AND device_id=NEW.device_id AND source_kind='host'
        AND source_id=NEW.placement_id AND target_kind='service'
        AND target_id=jsonb_build_array(NEW.extension,NEW.service)::text
        AND settled_at IS NOT NULL;
    INSERT INTO capybara.device_provider_stop_evidence
      (org_id,device_id,source_kind,source_id,target_kind,target_id,allocation_id,stop_owed_at)
      VALUES (NEW.org_id,NEW.device_id,'host',NEW.placement_id,'service',
        jsonb_build_array(NEW.extension,NEW.service)::text,NEW.e2b_allocation_id,NEW.stop_owed_at)
      ON CONFLICT (org_id,source_kind,source_id,target_kind,target_id) DO NOTHING;
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER record_e2b_host_stop BEFORE INSERT OR UPDATE ON device_host_services
  FOR EACH ROW EXECUTE FUNCTION record_e2b_host_stop();
