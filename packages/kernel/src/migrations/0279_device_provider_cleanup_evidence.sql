-- Reserve the host-generated identity before the first cloud effect. Keep retired
-- identities until terminal erasure. A credential reference names a sealed version.
CREATE TABLE IF NOT EXISTS device_provider_allocations (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  allocation_id uuid NOT NULL UNIQUE,
  device_id text NOT NULL,
  provider text NOT NULL CHECK (provider <> ''),
  deployment_id text NOT NULL CHECK (deployment_id <> ''),
  engine_id text NOT NULL CHECK (engine_id <> ''),
  profile_digest text NOT NULL CHECK (profile_digest ~ '^[0-9a-f]{64}$'),
  resource_role text NOT NULL CHECK (resource_role <> ''),
  instance_generation uuid NOT NULL,
  fence bigint NOT NULL CHECK (fence BETWEEN 0 AND 9007199254740991),
  parent_fs_allocation_id uuid,
  cleanup_credential_ref uuid,
  engine_resource_id text CHECK (engine_resource_id <> ''),
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','bound','retiring','retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, allocation_id),
  UNIQUE (org_id, device_id, allocation_id),
  UNIQUE (org_id, device_id, provider, instance_generation, resource_role),
  FOREIGN KEY (org_id, device_id, parent_fs_allocation_id)
    REFERENCES device_provider_allocations(org_id, device_id, allocation_id),
  CHECK (parent_fs_allocation_id IS DISTINCT FROM allocation_id),
  CHECK (cleanup_credential_ref IS NOT NULL OR provider = 'device-docker'),
  CHECK ((state <> 'bound' OR engine_resource_id IS NOT NULL)
     AND (state <> 'reserved' OR engine_resource_id IS NULL))
);
ALTER TABLE device_provider_allocations ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_scope ON device_provider_allocations;
CREATE POLICY org_scope ON device_provider_allocations USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

-- Index an existing obligation. This table neither authorizes stops nor outlives
-- terminal erasure. Retirement without proof never writes a verified receipt.
CREATE TABLE IF NOT EXISTS device_provider_stop_evidence (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  obligation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  device_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('operation','binding','host','retirement')),
  source_id text NOT NULL CHECK (source_id <> ''),
  target_kind text NOT NULL CHECK (target_kind IN ('tag','tree','service','instance')),
  target_id text NOT NULL CHECK (target_id <> ''),
  allocation_id uuid,
  machine_id uuid,
  epoch text CHECK (epoch <> ''),
  stop_owed_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  retired_at timestamptz,
  PRIMARY KEY (org_id, obligation_id),
  UNIQUE (org_id, source_kind, source_id, target_kind, target_id),
  FOREIGN KEY (org_id, device_id, allocation_id)
    REFERENCES device_provider_allocations(org_id, device_id, allocation_id),
  CHECK ((allocation_id IS NULL AND machine_id IS NOT NULL AND epoch IS NOT NULL)
      OR (allocation_id IS NOT NULL AND machine_id IS NULL AND epoch IS NULL)),
  CHECK (settled_at IS NULL OR retired_at IS NULL)
);
ALTER TABLE device_provider_stop_evidence ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_scope ON device_provider_stop_evidence;
CREATE POLICY org_scope ON device_provider_stop_evidence USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
CREATE INDEX IF NOT EXISTS device_provider_stops_due_idx
  ON device_provider_stop_evidence(org_id, stop_owed_at, obligation_id)
  WHERE settled_at IS NULL AND retired_at IS NULL;
CREATE INDEX IF NOT EXISTS device_provider_stops_device_idx
  ON device_provider_stop_evidence(org_id, device_id, obligation_id);

-- No retry can restart the clock, change the original target or convert
-- unverified retirement into proof. Terminal erasure can still delete rows.
CREATE OR REPLACE FUNCTION guard_device_stop_evidence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'settled_at' - 'retired_at') IS DISTINCT FROM
     (to_jsonb(OLD) - 'settled_at' - 'retired_at')
     OR ((OLD.settled_at IS NOT NULL OR OLD.retired_at IS NOT NULL) AND NEW IS DISTINCT FROM OLD)
  THEN
    RAISE EXCEPTION 'Cannot rewrite device stop evidence' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER guard_device_stop_evidence BEFORE UPDATE ON device_provider_stop_evidence
  FOR EACH ROW EXECUTE FUNCTION guard_device_stop_evidence();

CREATE OR REPLACE FUNCTION guard_device_provider_allocation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'state' - 'engine_resource_id') IS DISTINCT FROM
     (to_jsonb(OLD) - 'state' - 'engine_resource_id')
     OR (OLD.engine_resource_id IS NOT NULL AND NEW.engine_resource_id IS DISTINCT FROM OLD.engine_resource_id)
     OR (OLD.state = 'retired' AND NEW IS DISTINCT FROM OLD)
     OR (OLD.state = 'retiring' AND NEW.state NOT IN ('retiring','retired'))
  THEN
    RAISE EXCEPTION 'Cannot rebind a device allocation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER guard_device_provider_allocation BEFORE UPDATE ON device_provider_allocations
  FOR EACH ROW EXECUTE FUNCTION guard_device_provider_allocation();
