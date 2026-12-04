-- Runs with search_path "plugin_isolation_load_connector, public": table names carry no schema prefix.
-- One counter per org and looked-up key.
CREATE TABLE IF NOT EXISTS lookups (
  org_id text NOT NULL,
  key text NOT NULL,
  hits integer NOT NULL,
  PRIMARY KEY (org_id, key)
);
