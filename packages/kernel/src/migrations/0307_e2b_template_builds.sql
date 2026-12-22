-- Deployment build intents. No plugin grants, credentials, provider bodies or logs.
CREATE TABLE IF NOT EXISTS device_e2b_template_builds (
  id uuid PRIMARY KEY,
  alias text NOT NULL UNIQUE CHECK (alias ~ '^capybara-[0-9a-f]{12}-[1-9][0-9]*$'),
  recipe_digest text NOT NULL,
  recipe_release text NOT NULL,
  endpoint_digest text NOT NULL CHECK (endpoint_digest ~ '^[0-9a-f]{64}$'),
  config_version text NOT NULL,
  requested_by text REFERENCES accounts(id) ON DELETE SET NULL,
  phase text NOT NULL CHECK (phase IN ('requested','submitted','building','ready','applied','failed')),
  step text NOT NULL,
  attempt integer NOT NULL DEFAULT 0,
  inventory text[] NOT NULL DEFAULT '{}',
  cursor_token text,
  logs_offset integer NOT NULL DEFAULT 0,
  template_id text,
  build_id text,
  failure text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '20 minutes',
  CHECK ((phase = 'failed') = (failure IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS device_e2b_template_builds_active
  ON device_e2b_template_builds ((true)) WHERE phase IN ('requested','submitted','building');
CREATE INDEX IF NOT EXISTS device_e2b_template_builds_created ON device_e2b_template_builds (created_at DESC);
