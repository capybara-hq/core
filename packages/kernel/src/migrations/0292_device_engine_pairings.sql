-- The device Engine pairing record (spec 2026-12-19-docker-production-transport-design.md §2.3):
-- the one Engine this deployment's Docker devices run on, enrolled once. A platform table with a
-- single row (the singleton primary key), no org_id (so no RLS policy) and no grant to any
-- extension login.
-- - deployment_id: the kernel's deployment.id (CAPYBARA_DEPLOYMENT_ID) at enrollment.
-- - engine_id: a random UUID minted at the first enrollment and never changed. Every allocation,
--   stop evidence and cleanup row of a Docker device carries it, never the measured tag.
-- - engine_tag: the guard's keyed tag of the enrolled Engine (64 lower-case hex digits), compared
--   on every attest; it never leaves the kernel's attest check.
-- - mode: paired (an isolation Engine is checked distinct on every attest) or device-only.
-- - generation: raised by every human re-enrollment (`capybara device-engine enroll`).
-- - enrolled_by: system (the automatic first enrollment) or operator (the CLI); no account.
CREATE TABLE IF NOT EXISTS device_engine_pairings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  deployment_id uuid NOT NULL,
  engine_id uuid NOT NULL,
  engine_tag text NOT NULL CHECK (engine_tag ~ '^[0-9a-f]{64}$'),
  mode text NOT NULL CHECK (mode IN ('paired', 'device-only')),
  generation integer NOT NULL DEFAULT 1 CHECK (generation >= 1),
  enrolled_by text NOT NULL CHECK (enrolled_by IN ('system', 'operator')),
  enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
