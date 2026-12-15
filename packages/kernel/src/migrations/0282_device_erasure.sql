-- Storage only. No existing reservation is evidence of a recoverable request.
-- Only the host may assign these opaque route versions. Resolve the pinned alias
-- outside SQL and compare its authenticated endpoint and policy to the digest.
CREATE TABLE IF NOT EXISTS device_cleanup_routes (
  route_version uuid PRIMARY KEY,
  provider text NOT NULL CHECK (provider IN ('device-docker','device-e2b')),
  engine_id uuid NOT NULL,
  deployment_id uuid NOT NULL,
  endpoint_digest bytea NOT NULL CHECK (octet_length(endpoint_digest) = 32),
  credential_origin text NOT NULL CHECK (credential_origin IN ('org','platform','keyless')),
  CHECK (credential_origin <> 'keyless' OR provider = 'device-docker'),
  UNIQUE (route_version, credential_origin),
  UNIQUE (route_version, provider, engine_id, deployment_id, credential_origin)
);

-- Independent cleanup copies, never plugin secrets or mutable config aliases.
CREATE TABLE IF NOT EXISTS device_cleanup_credentials (
  version_id uuid PRIMARY KEY,
  route_version uuid NOT NULL,
  credential_origin text NOT NULL DEFAULT 'platform' CHECK (credential_origin = 'platform'),
  master_key_id text NOT NULL CHECK (master_key_id <> ''),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) > 0),
  FOREIGN KEY (route_version, credential_origin) REFERENCES device_cleanup_routes(route_version, credential_origin),
  UNIQUE (route_version, version_id)
);

-- One account-free snapshot per request from the start. A one-way detachment
-- under the original org preserves this row when the device and 0279 row go.
CREATE TABLE IF NOT EXISTS device_create_intents (
  org_id text NOT NULL REFERENCES orgs(id),
  allocation_id uuid NOT NULL UNIQUE,
  source_id uuid CHECK (source_id = allocation_id),
  provider text NOT NULL,
  deployment_id uuid NOT NULL,
  engine_id uuid NOT NULL,
  instance_generation uuid NOT NULL,
  resource_role text NOT NULL CHECK (resource_role IN ('instance','workspace','skills','services','network')),
  CHECK (provider = 'device-docker' OR resource_role = 'instance'),
  created_at timestamptz NOT NULL,
  parent_fs_allocation_id uuid,
  fence bigint NOT NULL CHECK (fence BETWEEN 0 AND 9007199254740991),
  route_version uuid NOT NULL,
  credential_origin text NOT NULL,
  org_key_owner text REFERENCES org_data_keys(org_id),
  org_version uuid,
  org_ciphertext bytea,
  platform_version uuid,
  request_digest bytea NOT NULL CHECK (octet_length(request_digest) = 32),
  dispatch_lease uuid NOT NULL,
  dispatch_until timestamptz NOT NULL CHECK (isfinite(dispatch_until)),
  dispatched_at timestamptz,
  engine_resource_id text CHECK (engine_resource_id <> ''),
  phase text NOT NULL DEFAULT 'pending' CHECK (phase IN ('pending','identified','no_effect','transferred','deleted','abandoned_unresolved')),
  claim_generation bigint NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  claim_until timestamptz,
  retry_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, allocation_id),
  FOREIGN KEY (org_id, source_id) REFERENCES device_provider_allocations(org_id, allocation_id),
  FOREIGN KEY (route_version, provider, engine_id, deployment_id, credential_origin)
    REFERENCES device_cleanup_routes(route_version, provider, engine_id, deployment_id, credential_origin),
  FOREIGN KEY (route_version, platform_version) REFERENCES device_cleanup_credentials(route_version, version_id),
  CHECK (org_key_owner IS NOT DISTINCT FROM
         CASE WHEN credential_origin = 'org' THEN org_id END),
  CHECK ((credential_origin = 'org') = (org_version IS NOT NULL)),
  CHECK ((credential_origin = 'org') = (org_ciphertext IS NOT NULL) AND octet_length(org_ciphertext) > 0),
  CHECK ((credential_origin = 'platform') = (platform_version IS NOT NULL)),
  CHECK (phase = 'transferred' OR (phase IN ('identified','deleted')) = (engine_resource_id IS NOT NULL)),
  CHECK (phase <> 'abandoned_unresolved' OR credential_origin = 'org')
);
ALTER TABLE device_create_intents ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_scope ON device_create_intents;
CREATE POLICY org_scope ON device_create_intents USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
CREATE INDEX IF NOT EXISTS device_create_intents_due_idx ON device_create_intents(org_id, retry_at, allocation_id)
  WHERE phase IN ('pending','identified');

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
  IF NEW.phase IN ('transferred','abandoned_unresolved') AND NEW.phase <> OLD.phase THEN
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
CREATE OR REPLACE TRIGGER guard_device_create_intent BEFORE INSERT OR UPDATE OR DELETE ON device_create_intents
  FOR EACH ROW EXECUTE FUNCTION guard_device_create_intent();

-- One database deadline for the entire irreversible pass, including queue time.
CREATE TABLE IF NOT EXISTS device_erasure_passes (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  phase text NOT NULL DEFAULT 'lookup' CHECK (phase IN ('lookup','staging','cleanup','complete')),
  owner_generation bigint NOT NULL DEFAULT 0 CHECK (owner_generation >= 0)
);
ALTER TABLE device_erasure_passes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_scope ON device_erasure_passes;
CREATE POLICY org_scope ON device_erasure_passes USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

CREATE OR REPLACE FUNCTION guard_device_erasure_pass() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE phases text[] := ARRAY['lookup','staging','cleanup','complete'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.phase <> 'complete' OR EXISTS (SELECT FROM capybara.orgs WHERE id = OLD.org_id) THEN
      RAISE EXCEPTION 'Incomplete device pass' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.phase <> 'lookup' OR NOT EXISTS (
      SELECT FROM capybara.orgs WHERE id = NEW.org_id AND deleted_at IS NOT NULL FOR UPDATE
    ) THEN
      RAISE EXCEPTION 'Missing org tombstone' USING ERRCODE = '23514';
    END IF;
    NEW.started_at := clock_timestamp();
    NEW.deadline_at := NEW.started_at + interval '30 seconds';
  ELSIF (OLD.org_id, OLD.started_at, OLD.deadline_at) IS DISTINCT FROM
        (NEW.org_id, NEW.started_at, NEW.deadline_at)
      OR NEW.owner_generation < OLD.owner_generation
      OR array_position(phases,NEW.phase) < array_position(phases,OLD.phase) THEN
    RAISE EXCEPTION 'Cannot restart device pass' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER guard_device_erasure_pass BEFORE INSERT OR UPDATE OR DELETE ON device_erasure_passes
  FOR EACH ROW EXECUTE FUNCTION guard_device_erasure_pass();

-- Independent deployment key versions survive master rotation. The insert-only
-- registry burns each domain-separated digest at first use, also for live rows.
-- No original identity or link survives here when recovery ends.
CREATE TABLE IF NOT EXISTS device_cleanup_digest_keys (
  version_id uuid PRIMARY KEY,
  master_key_id text NOT NULL CHECK (master_key_id <> ''),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) > 0)
);
CREATE TABLE IF NOT EXISTS device_cleanup_digests (
  key_version uuid NOT NULL REFERENCES device_cleanup_digest_keys(version_id),
  digest bytea NOT NULL CHECK (octet_length(digest) = 32),
  PRIMARY KEY (key_version, digest)
);

-- Four identity fields plus their opaque index. No operation, marker or key reference
-- beyond the digest version. No provisional resource identifiers.
CREATE TABLE IF NOT EXISTS device_cleanup_resources (
  key_version uuid NOT NULL REFERENCES device_cleanup_digest_keys(version_id),
  digest bytea NOT NULL CHECK (octet_length(digest) = 32),
  provider text NOT NULL CHECK (provider IN ('device-docker','device-e2b')),
  engine_id uuid NOT NULL,
  deployment_id uuid NOT NULL,
  engine_resource_id text NOT NULL CHECK (engine_resource_id ~ '^[A-Za-z0-9_-]{1,255}$'),
  PRIMARY KEY (key_version, digest),
  UNIQUE (provider, engine_id, deployment_id, engine_resource_id)
);

-- The erasure worker must authenticate the tuple in the escrow AAD. Master
-- rewrap affects only the wrapping columns, never the index or tuple.
CREATE TABLE IF NOT EXISTS device_cleanup_recovery (
  key_version uuid NOT NULL,
  digest bytea NOT NULL,
  route_version uuid NOT NULL,
  credential_origin text NOT NULL,
  platform_version uuid,
  master_key_id text CHECK (master_key_id <> ''),
  ciphertext bytea CHECK (octet_length(ciphertext) > 0),
  fence bigint NOT NULL CHECK (fence BETWEEN 0 AND 9007199254740991),
  phase text NOT NULL DEFAULT 'stop' CHECK (phase IN ('stop','stopped_verified','deleting')),
  staged_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(staged_at)),
  failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 20),
  retry_at timestamptz NOT NULL DEFAULT now(),
  claim_generation bigint NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  claim_until timestamptz,
  PRIMARY KEY (key_version, digest),
  FOREIGN KEY (key_version, digest) REFERENCES device_cleanup_resources(key_version, digest) ON DELETE CASCADE,
  FOREIGN KEY (route_version, credential_origin) REFERENCES device_cleanup_routes(route_version, credential_origin),
  FOREIGN KEY (route_version, platform_version) REFERENCES device_cleanup_credentials(route_version, version_id),
  CHECK ((credential_origin = 'platform') = (platform_version IS NOT NULL)),
  CHECK ((credential_origin = 'org') = (master_key_id IS NOT NULL)),
  CHECK ((credential_origin = 'org') = (ciphertext IS NOT NULL)),
  CHECK (retry_at <= staged_at + interval '168 hours'),
  CHECK (claim_until <= staged_at + interval '168 hours')
);
CREATE INDEX IF NOT EXISTS device_cleanup_recovery_due_idx ON device_cleanup_recovery(retry_at);
CREATE INDEX IF NOT EXISTS device_cleanup_recovery_age_idx ON device_cleanup_recovery(staged_at);

-- A separate lookup domain. No org credential, escrow or stop/delete phase.
CREATE TABLE IF NOT EXISTS device_cleanup_lookups (
  key_version uuid NOT NULL REFERENCES device_cleanup_digest_keys(version_id),
  digest bytea NOT NULL CHECK (octet_length(digest) = 32),
  allocation_id uuid NOT NULL UNIQUE,
  provider text NOT NULL,
  deployment_id uuid NOT NULL,
  engine_id uuid NOT NULL,
  instance_generation uuid NOT NULL,
  resource_role text NOT NULL CHECK (resource_role IN ('instance','workspace','skills','services','network')),
  CHECK (provider = 'device-docker' OR resource_role = 'instance'),
  created_at timestamptz NOT NULL CHECK (isfinite(created_at)),
  route_version uuid NOT NULL,
  credential_origin text NOT NULL CHECK (credential_origin IN ('platform','keyless')),
  platform_version uuid,
  fence bigint NOT NULL CHECK (fence BETWEEN 0 AND 9007199254740991),
  phase text NOT NULL DEFAULT 'lookup' CHECK (phase = 'lookup'),
  staged_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(staged_at)),
  failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 20),
  retry_at timestamptz NOT NULL DEFAULT now(),
  claim_generation bigint NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  claim_until timestamptz,
  PRIMARY KEY (key_version, digest),
  FOREIGN KEY (route_version, provider, engine_id, deployment_id, credential_origin)
    REFERENCES device_cleanup_routes(route_version, provider, engine_id, deployment_id, credential_origin),
  FOREIGN KEY (route_version, platform_version) REFERENCES device_cleanup_credentials(route_version, version_id),
  CHECK ((credential_origin = 'platform') = (platform_version IS NOT NULL)),
  CHECK (retry_at <= staged_at + interval '168 hours'),
  CHECK (claim_until <= staged_at + interval '168 hours')
);
CREATE INDEX IF NOT EXISTS device_cleanup_lookups_due_idx ON device_cleanup_lookups(retry_at);
CREATE INDEX IF NOT EXISTS device_cleanup_lookups_age_idx ON device_cleanup_lookups(staged_at);

CREATE OR REPLACE FUNCTION register_device_cleanup_digest() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO capybara.device_cleanup_digests(key_version, digest) VALUES (NEW.key_version, NEW.digest);
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER register_device_cleanup_digest AFTER INSERT ON device_cleanup_lookups
  FOR EACH ROW EXECUTE FUNCTION register_device_cleanup_digest();
CREATE OR REPLACE TRIGGER register_device_cleanup_digest AFTER INSERT ON device_cleanup_resources
  FOR EACH ROW EXECUTE FUNCTION register_device_cleanup_digest();

CREATE OR REPLACE FUNCTION guard_device_cleanup_work() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['claim_generation','claim_until','failures','retry_at','phase','master_key_id','ciphertext'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT FROM capybara.device_cleanup_resources
        WHERE key_version = OLD.key_version AND digest = OLD.digest) THEN
      RAISE EXCEPTION 'Cannot reset device recovery' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.staged_at > clock_timestamp() OR NEW.phase NOT IN ('lookup','stop') OR
        (TG_TABLE_NAME = 'device_cleanup_recovery' AND NOT EXISTS (
          SELECT FROM capybara.device_cleanup_resources r JOIN capybara.device_cleanup_routes t
            USING (provider,engine_id,deployment_id)
          WHERE r.key_version = NEW.key_version AND r.digest = NEW.digest AND t.route_version = NEW.route_version
        )) THEN
      RAISE EXCEPTION 'Invalid recovery binding' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(OLD) - mutable) IS DISTINCT FROM (to_jsonb(NEW) - mutable)
     OR NEW.claim_generation < OLD.claim_generation
     OR (NEW.failures < OLD.failures AND NEW.phase = OLD.phase)
     OR (NEW.phase <> OLD.phase AND NOT (
         (OLD.phase = 'stop' AND NEW.phase = 'stopped_verified') OR
         (OLD.phase = 'stopped_verified' AND NEW.phase = 'deleting')))
     OR ((NEW.claim_generation > OLD.claim_generation OR NEW.phase <> OLD.phase
         OR NEW.claim_until > coalesce(OLD.claim_until, '-infinity'::timestamptz))
        AND (OLD.failures >= 20 OR clock_timestamp() >= OLD.staged_at + interval '168 hours'))
  THEN
    RAISE EXCEPTION 'Invalid device recovery transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER guard_device_cleanup_work BEFORE INSERT OR UPDATE OR DELETE ON device_cleanup_recovery
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_work();
CREATE OR REPLACE TRIGGER guard_device_cleanup_work BEFORE INSERT OR UPDATE ON device_cleanup_lookups
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_work();

-- Only the seven approved fields. Expiry belongs to a separate lifecycle row
-- and remains an absolute elapsed-time bound across time zones and DST.
-- The worker must page without reading expired identifiers. A ticket exposes
-- only a random UUID and the UTC hour at which physical removal is due.
CREATE TABLE IF NOT EXISTS device_orphan_tickets (
  ticket uuid PRIMARY KEY,
  bucket timestamptz NOT NULL CHECK (isfinite(bucket) AND bucket = date_trunc('hour',bucket,'UTC'))
);
CREATE INDEX IF NOT EXISTS device_orphan_tickets_due_idx ON device_orphan_tickets(bucket,ticket);
CREATE TABLE IF NOT EXISTS device_orphan_expiry (
  allocation_id uuid PRIMARY KEY,
  abandoned_at timestamptz NOT NULL DEFAULT clock_timestamp()
    CHECK (isfinite(abandoned_at) AND abandoned_at <= clock_timestamp()),
  ticket uuid NOT NULL UNIQUE REFERENCES device_orphan_tickets(ticket) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);
CREATE OR REPLACE FUNCTION issue_device_orphan_ticket() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE due timestamptz := NEW.abandoned_at + interval '720 hours';
BEGIN
  IF TG_WHEN = 'BEFORE' THEN
    NEW.ticket := gen_random_uuid();
    RETURN NEW;
  END IF;
  -- Only successful inserts enqueue a ticket. Defer the FK until after
  -- this trigger so an ON CONFLICT DO NOTHING replay leaves no extra work.
  INSERT INTO capybara.device_orphan_tickets(ticket,bucket)
    VALUES (NEW.ticket, date_trunc('hour', due + interval '1 hour' - interval '1 microsecond', 'UTC'));
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER issue_device_orphan_ticket BEFORE INSERT ON device_orphan_expiry
  FOR EACH ROW EXECUTE FUNCTION issue_device_orphan_ticket();
CREATE OR REPLACE TRIGGER enqueue_device_orphan_ticket AFTER INSERT ON device_orphan_expiry
  FOR EACH ROW EXECUTE FUNCTION issue_device_orphan_ticket();
CREATE TABLE IF NOT EXISTS device_orphan_records (
  allocation_id uuid PRIMARY KEY REFERENCES device_orphan_expiry(allocation_id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('device-docker','device-e2b')),
  deployment_id uuid NOT NULL,
  engine_id uuid NOT NULL,
  instance_generation uuid NOT NULL,
  resource_role text NOT NULL CHECK (resource_role IN ('instance','workspace','skills','services','network')),
  CHECK (provider = 'device-docker' OR resource_role = 'instance'),
  created_at timestamptz NOT NULL CHECK (isfinite(created_at) AND created_at <= clock_timestamp())
);
-- The off dialect sends no settings. Once a dialect supplies settings,
-- require explicit platform scope even in the measurement-only scoped mode.
CREATE OR REPLACE FUNCTION device_cleanup_platform_scope() RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT pg_catalog.current_setting('capybara.scope', true) = 'platform'
    OR (coalesce(pg_catalog.current_setting('capybara.scope', true), '') = ''
        AND coalesce(pg_catalog.current_setting('capybara.rls', true), '') = '')
$$;

CREATE OR REPLACE VIEW device_orphan_candidates WITH (security_barrier=true, security_invoker=true) AS
  SELECT r.allocation_id, r.provider, r.deployment_id, r.engine_id, r.instance_generation, r.resource_role, r.created_at
  FROM device_orphan_records r JOIN device_orphan_expiry e USING (allocation_id)
  WHERE device_cleanup_platform_scope() AND e.abandoned_at > clock_timestamp() - interval '720 hours';

CREATE OR REPLACE FUNCTION guard_device_cleanup_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'device_orphan_expiry' THEN
    IF OLD.abandoned_at <= clock_timestamp() - interval '720 hours' THEN
      RETURN OLD;
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND TG_NARGS > 0 AND
     (to_jsonb(OLD) - TG_ARGV) = (to_jsonb(NEW) - TG_ARGV) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Immutable device cleanup identity' USING ERRCODE = '23514';
END
$$;
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE ON device_cleanup_routes
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity();
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE ON device_cleanup_credentials
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity('master_key_id','ciphertext');
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE ON device_cleanup_digest_keys
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity('master_key_id','ciphertext');
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE OR DELETE ON device_cleanup_digests
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity();
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE ON device_cleanup_resources
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity();
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE ON device_orphan_records
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity();
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE OR DELETE ON device_orphan_expiry
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity();

-- Also filter direct reads by non-bypass roles, including the forced owner.
ALTER TABLE device_orphan_records ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS candidate_write ON device_orphan_records;
CREATE POLICY candidate_write ON device_orphan_records FOR INSERT WITH CHECK (device_cleanup_platform_scope());
DROP POLICY IF EXISTS candidate_read ON device_orphan_records;
CREATE POLICY candidate_read ON device_orphan_records FOR SELECT USING (
  device_cleanup_platform_scope() AND EXISTS (SELECT FROM device_orphan_expiry e
    WHERE e.allocation_id = device_orphan_records.allocation_id AND e.abandoned_at > clock_timestamp() - interval '720 hours')
);
ALTER TABLE device_cleanup_routes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cleanup_platform ON device_cleanup_routes;
CREATE POLICY cleanup_platform ON device_cleanup_routes USING (device_cleanup_platform_scope()) WITH CHECK (device_cleanup_platform_scope());
ALTER TABLE device_cleanup_credentials ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cleanup_platform ON device_cleanup_credentials;
CREATE POLICY cleanup_platform ON device_cleanup_credentials USING (device_cleanup_platform_scope()) WITH CHECK (device_cleanup_platform_scope());
ALTER TABLE device_cleanup_digest_keys ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cleanup_platform ON device_cleanup_digest_keys;
CREATE POLICY cleanup_platform ON device_cleanup_digest_keys USING (device_cleanup_platform_scope()) WITH CHECK (device_cleanup_platform_scope());
ALTER TABLE device_cleanup_digests ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cleanup_platform ON device_cleanup_digests;
CREATE POLICY cleanup_platform ON device_cleanup_digests USING (device_cleanup_platform_scope()) WITH CHECK (device_cleanup_platform_scope());
ALTER TABLE device_cleanup_resources ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cleanup_platform ON device_cleanup_resources;
CREATE POLICY cleanup_platform ON device_cleanup_resources USING (device_cleanup_platform_scope()) WITH CHECK (device_cleanup_platform_scope());
ALTER TABLE device_cleanup_recovery ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cleanup_platform ON device_cleanup_recovery;
CREATE POLICY cleanup_platform ON device_cleanup_recovery USING (device_cleanup_platform_scope()) WITH CHECK (device_cleanup_platform_scope());
ALTER TABLE device_cleanup_lookups ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cleanup_platform ON device_cleanup_lookups;
CREATE POLICY cleanup_platform ON device_cleanup_lookups USING (device_cleanup_platform_scope()) WITH CHECK (device_cleanup_platform_scope());
ALTER TABLE device_orphan_tickets ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cleanup_platform ON device_orphan_tickets;
CREATE POLICY cleanup_platform ON device_orphan_tickets USING (device_cleanup_platform_scope()) WITH CHECK (device_cleanup_platform_scope());
CREATE OR REPLACE TRIGGER guard_device_cleanup_identity BEFORE UPDATE ON device_orphan_tickets
  FOR EACH ROW EXECUTE FUNCTION guard_device_cleanup_identity();
ALTER TABLE device_orphan_expiry ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cleanup_platform ON device_orphan_expiry;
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
