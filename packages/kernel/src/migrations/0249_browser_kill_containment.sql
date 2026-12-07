-- A report is deployment-wide incident metadata. Its org projection uses the affected orgs
-- and scope-filtered identifiers from the report. The report retains the killed revision's identity.
CREATE TABLE IF NOT EXISTS extension_kill_exposures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plugin text NOT NULL,
  version text NOT NULL,
  sha512 text NOT NULL CHECK (sha512 ~ '^[0-9a-f]{128}$'),
  generation integer NOT NULL CHECK (generation > 0),
  builds text[] NOT NULL,
  suspected_compromise boolean NOT NULL DEFAULT false,
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now(),
  report jsonb NOT NULL,
  UNIQUE (plugin, version, sha512, generation),
  CHECK (window_start <= window_end)
);

-- Account-scoped embed tokens issued before this timestamp no longer verify.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS credentials_not_before timestamptz;
