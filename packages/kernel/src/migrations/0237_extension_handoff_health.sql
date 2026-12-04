-- Retain provisioned handoffs after unload and record a missing-table transition once.
CREATE TABLE IF NOT EXISTS extension_handoff_tables (
  schema_name text PRIMARY KEY,
  missing boolean NOT NULL DEFAULT false
);

INSERT INTO extension_handoff_tables (schema_name)
SELECT n.nspname FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relname = '_capybara_effect_handoff' AND c.relkind = 'r'
  AND n.nspname ~ '^plugin_[a-z][a-z0-9_]{1,40}$'
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS extension_admission_refusals (
  plugin text NOT NULL,
  sha256 text NOT NULL,
  PRIMARY KEY (plugin, sha256)
);
