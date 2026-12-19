-- Retained platform credential versions (E2B transport spec §3, #2312 PR 1).
-- seq orders the versions of a route: the head is the highest seq. The fingerprint is a keyed
-- HMAC under a digest key, compared only with the head, never returned. A retired version never
-- opens for creates or work; only release deletes a version row.
CREATE SEQUENCE IF NOT EXISTS device_cleanup_credential_seq AS bigint;
ALTER TABLE device_cleanup_credentials
  ADD COLUMN IF NOT EXISTS seq bigint NOT NULL DEFAULT nextval('device_cleanup_credential_seq'),
  ADD COLUMN IF NOT EXISTS fingerprint bytea CHECK (octet_length(fingerprint) = 32),
  ADD COLUMN IF NOT EXISTS fingerprint_key_version uuid REFERENCES device_cleanup_digest_keys(version_id),
  ADD COLUMN IF NOT EXISTS retired_at timestamptz CHECK (isfinite(retired_at)),
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT clock_timestamp();
ALTER TABLE device_cleanup_credentials DROP CONSTRAINT IF EXISTS device_cleanup_credentials_fingerprint_pair;
ALTER TABLE device_cleanup_credentials ADD CONSTRAINT device_cleanup_credentials_fingerprint_pair
  CHECK ((fingerprint IS NULL) = (fingerprint_key_version IS NULL));
CREATE UNIQUE INDEX IF NOT EXISTS device_cleanup_credentials_head_idx
  ON device_cleanup_credentials(route_version, seq);

-- Rewrap may change the wrapping. Retirement is one-way and takes the database time.
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE ON device_cleanup_credentials
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity('master_key_id','ciphertext','retired_at');
CREATE OR REPLACE FUNCTION guard_device_cleanup_retirement() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    RAISE EXCEPTION 'Retired device cleanup credential' USING ERRCODE = '23514';
  END IF;
  IF OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL THEN
    NEW.retired_at := clock_timestamp();
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER guard_device_cleanup_retirement BEFORE UPDATE ON device_cleanup_credentials
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_retirement();

-- The fingerprint of every retired version, kept after release deletes the version: a snapshot
-- refuses a key matching any of its route's tombstones, so neither release nor a later key
-- (A -> B -> A) brings a retired key back as a live version. Written by the retirement itself and
-- never changed or deleted.
CREATE TABLE IF NOT EXISTS device_cleanup_retired_fingerprints (
  route_version uuid NOT NULL REFERENCES device_cleanup_routes(route_version),
  fingerprint_key_version uuid NOT NULL REFERENCES device_cleanup_digest_keys(version_id),
  fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
  retired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (route_version, fingerprint_key_version, fingerprint)
);
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE OR DELETE ON device_cleanup_retired_fingerprints
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity();
CREATE OR REPLACE FUNCTION record_device_cleanup_retirement() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL AND NEW.fingerprint IS NOT NULL THEN
    INSERT INTO capybara.device_cleanup_retired_fingerprints
      (route_version, fingerprint_key_version, fingerprint)
    VALUES (NEW.route_version, NEW.fingerprint_key_version, NEW.fingerprint)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER record_device_cleanup_retirement AFTER UPDATE ON device_cleanup_credentials
  FOR EACH ROW EXECUTE FUNCTION record_device_cleanup_retirement();
REVOKE ALL ON FUNCTION record_device_cleanup_retirement() FROM PUBLIC;

-- Every allocation records where its credential lives. A platform pin references its retained
-- version and blocks its deletion. The kernel refuses a missing or retired version at reservation,
-- holding the version row FOR SHARE in the same transaction. Only release clears the pin of a
-- retired allocation, so release never trips the reference.
ALTER TABLE device_provider_allocations ADD COLUMN IF NOT EXISTS credential_origin text;
ALTER TABLE device_provider_allocations DISABLE TRIGGER guard_device_provider_allocation;
-- E2B allocations are always platform-origin; a Docker allocation is keyless without a pin, else
-- platform when its version or only a platform route of its engine exists. A retired platform
-- allocation whose version an earlier release already deleted drops its pin.
UPDATE device_provider_allocations a SET credential_origin = CASE
    WHEN a.provider = 'device-e2b' THEN 'platform'
    WHEN a.cleanup_credential_ref IS NULL THEN 'keyless'
    WHEN EXISTS (SELECT FROM device_cleanup_credentials c WHERE c.version_id = a.cleanup_credential_ref)
      THEN 'platform'
    WHEN EXISTS (SELECT FROM device_cleanup_routes r WHERE r.provider = a.provider
        AND r.engine_id::text = a.engine_id AND r.deployment_id::text = a.deployment_id AND r.credential_origin = 'platform')
      AND NOT EXISTS (SELECT FROM device_cleanup_routes r WHERE r.provider = a.provider
        AND r.engine_id::text = a.engine_id AND r.deployment_id::text = a.deployment_id AND r.credential_origin = 'org')
      THEN 'platform'
    ELSE 'org' END
  WHERE a.credential_origin IS NULL;
ALTER TABLE device_provider_allocations ENABLE TRIGGER guard_device_provider_allocation;
ALTER TABLE device_provider_allocations ALTER COLUMN credential_origin SET NOT NULL;
ALTER TABLE device_provider_allocations DROP CONSTRAINT IF EXISTS device_provider_allocations_check1;
ALTER TABLE device_provider_allocations DISABLE TRIGGER guard_device_provider_allocation;
UPDATE device_provider_allocations a SET cleanup_credential_ref = NULL
  WHERE a.credential_origin = 'platform' AND a.state = 'retired' AND a.cleanup_credential_ref IS NOT NULL
    AND NOT EXISTS (SELECT FROM device_cleanup_credentials c WHERE c.version_id = a.cleanup_credential_ref);
ALTER TABLE device_provider_allocations ENABLE TRIGGER guard_device_provider_allocation;
ALTER TABLE device_provider_allocations ADD COLUMN IF NOT EXISTS platform_credential_ref uuid
  GENERATED ALWAYS AS (CASE WHEN credential_origin = 'platform' THEN cleanup_credential_ref END) STORED;
ALTER TABLE device_provider_allocations DROP CONSTRAINT IF EXISTS device_provider_allocations_platform_credential_fkey;
ALTER TABLE device_provider_allocations ADD CONSTRAINT device_provider_allocations_platform_credential_fkey
  FOREIGN KEY (platform_credential_ref) REFERENCES device_cleanup_credentials(version_id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS device_provider_allocations_platform_credential_idx
  ON device_provider_allocations(platform_credential_ref) WHERE platform_credential_ref IS NOT NULL;
ALTER TABLE device_provider_allocations DROP CONSTRAINT IF EXISTS device_provider_allocations_credential_check;
ALTER TABLE device_provider_allocations ADD CONSTRAINT device_provider_allocations_credential_check CHECK (
  credential_origin IN ('org','platform','keyless')
  AND (credential_origin <> 'keyless' OR (cleanup_credential_ref IS NULL AND provider = 'device-docker'))
  AND (cleanup_credential_ref IS NOT NULL OR credential_origin = 'keyless' OR state = 'retired')
  AND (provider <> 'device-e2b' OR credential_origin = 'platform'));

-- A retired allocation may drop its pin (release), nothing else changes it.
CREATE OR REPLACE FUNCTION guard_device_provider_allocation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pin text[] := ARRAY['cleanup_credential_ref','platform_credential_ref'];
BEGIN
  IF (to_jsonb(NEW) - 'state' - 'engine_resource_id' - pin) IS DISTINCT FROM
     (to_jsonb(OLD) - 'state' - 'engine_resource_id' - pin)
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

-- A platform intent may end "could not tell" when its pinned version was retired as dead (§3.4).
-- The reconcile cases arrive with the create producer (§5.2).
ALTER TABLE device_create_intents DROP CONSTRAINT IF EXISTS device_create_intents_check7;
ALTER TABLE device_create_intents DROP CONSTRAINT IF EXISTS device_create_intents_unresolved_check;
ALTER TABLE device_create_intents ADD CONSTRAINT device_create_intents_unresolved_check
  CHECK (phase <> 'abandoned_unresolved' OR credential_origin IN ('org','platform'));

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
    IF NEW.dispatched_at IS NOT NULL OR NEW.phase <> 'pending' OR NOT EXISTS (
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
  IF (to_jsonb(NEW) - ARRAY['source_id','dispatched_at','engine_resource_id','phase','claim_generation','claim_until','retry_at'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['source_id','dispatched_at','engine_resource_id','phase','claim_generation','claim_until','retry_at'])
     OR (OLD.source_id IS NULL AND NEW.source_id IS NOT NULL)
     OR (OLD.engine_resource_id IS NOT NULL AND NEW.engine_resource_id IS DISTINCT FROM OLD.engine_resource_id)
     OR (OLD.phase NOT IN ('pending','identified') AND NEW IS DISTINCT FROM OLD)
     OR NEW.claim_generation < OLD.claim_generation
  THEN
    RAISE EXCEPTION 'Cannot rewrite device request' USING ERRCODE = '23514';
  END IF;
  IF NEW.phase = 'abandoned_unresolved' AND OLD.phase <> NEW.phase AND NEW.credential_origin = 'platform' THEN
    IF OLD.phase <> 'pending' OR NOT EXISTS (
         SELECT FROM capybara.device_cleanup_credentials c
         WHERE c.route_version = NEW.route_version AND c.version_id = NEW.platform_version
           AND c.retired_at IS NOT NULL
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

-- One orphan model. A record names either an allocation (a lookup that never resolved, a
-- revoked key) or a cloud resource the kernel could not delete (abandoned recovery), never both.
-- Resource records carry the engine resource id the operator deletes in the vendor console.
-- capybara:allow-destructive pre-0.1.0 no-compat ruling: the 720 h investigation list is rebuilt with its new key model
DROP VIEW IF EXISTS device_orphan_candidates;
-- capybara:allow-destructive pre-0.1.0 no-compat ruling: the 720 h investigation list is rebuilt with its new key model
DROP TABLE IF EXISTS device_orphan_records;
-- capybara:allow-destructive pre-0.1.0 no-compat ruling: the 720 h investigation list is rebuilt with its new key model
DROP TABLE IF EXISTS device_orphan_expiry;
-- capybara:allow-destructive the tickets only schedule removal of the expiry rows dropped above
TRUNCATE device_orphan_tickets;
CREATE TABLE IF NOT EXISTS device_orphan_expiry (
  orphan_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  abandoned_at timestamptz NOT NULL DEFAULT clock_timestamp()
    CHECK (isfinite(abandoned_at) AND abandoned_at <= clock_timestamp()),
  ticket uuid NOT NULL UNIQUE REFERENCES device_orphan_tickets(ticket) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);
CREATE OR REPLACE TRIGGER issue_device_orphan_ticket BEFORE INSERT ON device_orphan_expiry
  FOR EACH ROW EXECUTE FUNCTION issue_device_orphan_ticket();
CREATE OR REPLACE TRIGGER enqueue_device_orphan_ticket AFTER INSERT ON device_orphan_expiry
  FOR EACH ROW EXECUTE FUNCTION issue_device_orphan_ticket();
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE OR DELETE ON device_orphan_expiry
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity();
-- The record is written first (ON CONFLICT DO NOTHING keeps a record already listed, even one
-- past the 720 h window that RLS hides), its expiry after it: the reference is checked at commit.
CREATE TABLE IF NOT EXISTS device_orphan_records (
  orphan_id uuid PRIMARY KEY REFERENCES device_orphan_expiry(orphan_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  allocation_id uuid UNIQUE,
  cleanup_resource_id text CHECK (cleanup_resource_id ~ '^[A-Za-z0-9_-]{1,255}$'),
  reason text NOT NULL CHECK (reason IN
    ('erasure_unresolved','erasure_abandoned','key_revoked','create_multiple','create_unresolved')),
  provider text NOT NULL CHECK (provider IN ('device-docker','device-e2b')),
  deployment_id uuid NOT NULL,
  engine_id uuid NOT NULL,
  instance_generation uuid,
  resource_role text CHECK (resource_role IN ('instance','workspace','skills','services','network')),
  created_at timestamptz CHECK (isfinite(created_at) AND created_at <= clock_timestamp()),
  UNIQUE (provider, engine_id, deployment_id, cleanup_resource_id),
  CHECK ((allocation_id IS NULL) <> (cleanup_resource_id IS NULL)),
  CHECK (allocation_id IS NULL
    OR (instance_generation IS NOT NULL AND resource_role IS NOT NULL AND created_at IS NOT NULL)),
  CHECK (provider = 'device-docker' OR resource_role IS NULL OR resource_role = 'instance'),
  -- An allocation record is an unresolved lookup or create, a resource record an undeleted
  -- resource; a revoked key strands either kind.
  CHECK (CASE WHEN allocation_id IS NULL THEN reason IN ('erasure_abandoned','key_revoked')
    ELSE reason IN ('erasure_unresolved','key_revoked','create_multiple','create_unresolved') END)
);
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE ON device_orphan_records
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity();
CREATE OR REPLACE VIEW device_orphan_candidates WITH (security_barrier=true, security_invoker=true) AS
  SELECT r.orphan_id, r.allocation_id, r.cleanup_resource_id, r.reason, r.provider, r.deployment_id,
    r.engine_id, r.instance_generation, r.resource_role, r.created_at, e.abandoned_at
  FROM device_orphan_records r JOIN device_orphan_expiry e USING (orphan_id)
  WHERE device_cleanup_platform_scope() AND e.abandoned_at > clock_timestamp() - interval '720 hours';

ALTER TABLE device_orphan_records ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS candidate_write ON device_orphan_records;
CREATE POLICY candidate_write ON device_orphan_records FOR INSERT WITH CHECK (device_cleanup_platform_scope());
DROP POLICY IF EXISTS candidate_read ON device_orphan_records;
CREATE POLICY candidate_read ON device_orphan_records FOR SELECT USING (
  device_cleanup_platform_scope() AND EXISTS (SELECT FROM device_orphan_expiry e
    WHERE e.orphan_id = device_orphan_records.orphan_id AND e.abandoned_at > clock_timestamp() - interval '720 hours')
);
ALTER TABLE device_orphan_expiry ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS expiry_read ON device_orphan_expiry;
CREATE POLICY expiry_read ON device_orphan_expiry FOR SELECT USING (
  device_cleanup_platform_scope() AND abandoned_at > clock_timestamp() - interval '720 hours'
);
DROP POLICY IF EXISTS expiry_insert ON device_orphan_expiry;
CREATE POLICY expiry_insert ON device_orphan_expiry FOR INSERT WITH CHECK (device_cleanup_platform_scope());
DROP POLICY IF EXISTS expiry_delete ON device_orphan_expiry;
CREATE POLICY expiry_delete ON device_orphan_expiry FOR DELETE USING (
  device_cleanup_platform_scope() AND abandoned_at <= statement_timestamp() - interval '720 hours'
);

REVOKE EXECUTE ON FUNCTION capybara.guard_device_cleanup_retirement() FROM PUBLIC;

-- A device whose pinned cloud key was retired as dead refuses work with
-- device.engine_unauthorized until it is deleted (§3.4).
ALTER TABLE devices ADD COLUMN IF NOT EXISTS engine_unauthorized_at timestamptz;
