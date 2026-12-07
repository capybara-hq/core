-- The first time each account loaded a client build's entry (browser kill containment design §5.1,
-- issue #1537): the kill's exposure report lists exactly who ran a killed build. The delivery route
-- writes a row the first time it serves a build's entry to an account; files are cached immutable,
-- so this is about one row per account and build. Deployment data keyed by account: no org_id, so
-- no row level security (the org view comes from the account's memberships). A row goes with its
-- account (erasure, and the cascade) and with its build (the build goes with its package).
CREATE TABLE IF NOT EXISTS client_build_loads (
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  build text NOT NULL REFERENCES extension_client_builds(package_sha256) ON DELETE CASCADE,
  first_loaded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, build)
);

-- the exposure report reads the loads of one build
CREATE INDEX IF NOT EXISTS client_build_loads_build_idx ON client_build_loads (build);
