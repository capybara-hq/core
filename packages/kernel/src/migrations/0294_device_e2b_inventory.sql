-- E2B marker secret check value and inventory sightings (E2B transport spec §5.3, §5.5; #2312 PR 2).

-- The check value of the kernel config's devices.e2b.markerSecret: HMAC-SHA256(secret, "check").
-- A platform table with a single row (the singleton primary key), no org_id (so no RLS policy) and
-- no grant to any extension login. Written once, by the first E2B create, when no device-e2b route,
-- allocation or intent exists; never updated, so a different secret can never be accepted.
CREATE TABLE IF NOT EXISTS device_e2b_marker_check (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  check_value bytea NOT NULL CHECK (octet_length(check_value) = 32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE OR REPLACE FUNCTION guard_device_e2b_marker_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'The E2B marker check value is immutable' USING ERRCODE = '23514';
END
$$;
CREATE OR REPLACE TRIGGER guard_device_e2b_marker_check BEFORE UPDATE ON device_e2b_marker_check
  FOR EACH ROW EXECUTE FUNCTION guard_device_e2b_marker_check();
REVOKE ALL ON FUNCTION guard_device_e2b_marker_check() FROM PUBLIC;

-- A listed E2B sandbox whose marker maps to a dead allocation (a late-create orphan), as the
-- inventory sweep saw it. Deletion needs a second sighting at least 10 minutes after the first,
-- measured in database time. phase:
-- - seen: listed, not yet acted on;
-- - staged: handed to cloud erasure recovery on the allocation's pinned version;
-- - deleting: the single head-key DELETE is about to be sent (written and committed first);
-- - outcome_unknown: that DELETE timed out or got an unclear reply; never replayed blindly, the
--   next run re-lists and treats E2B's 404 as deleted. Retries back off by attempts (10 min
--   doubling, at most about 21 h) and take at most a quarter of the org's per-run budget.
-- The row goes with its allocation (and so with its org) and holds no account reference.
CREATE TABLE IF NOT EXISTS device_e2b_inventory_sightings (
  org_id text NOT NULL,
  allocation_id uuid NOT NULL,
  route_version uuid NOT NULL REFERENCES device_cleanup_routes(route_version) ON DELETE CASCADE,
  sandbox_id text NOT NULL CHECK (sandbox_id ~ '^[a-z0-9]{1,56}$'),
  phase text NOT NULL DEFAULT 'seen'
    CHECK (phase IN ('seen', 'staged', 'deleting', 'outcome_unknown')),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  attempted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  PRIMARY KEY (org_id, allocation_id, sandbox_id),
  UNIQUE (route_version, sandbox_id),
  FOREIGN KEY (org_id, allocation_id)
    REFERENCES device_provider_allocations(org_id, allocation_id) ON DELETE CASCADE,
  CHECK ((phase IN ('deleting', 'outcome_unknown')) = (attempted_at IS NOT NULL))
);

DROP POLICY IF EXISTS org_scope ON device_e2b_inventory_sightings;
CREATE POLICY org_scope ON device_e2b_inventory_sightings
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_e2b_inventory_sightings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
