-- A secret-only save also writes the parent row, even when the JSON stays unchanged.
-- Rotate on insert and update for all writers. The constant initial value avoids a table
-- rewrite and is compared only within one (org, plugin). Recreated rows get a fresh UUID.
SET LOCAL lock_timeout = '5s';

ALTER TABLE extension_org_overrides ADD COLUMN IF NOT EXISTS cache_revision uuid
  NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000';

CREATE OR REPLACE FUNCTION rotate_org_override_cache_revision() RETURNS trigger
LANGUAGE plpgsql
SET search_path = capybara, pg_temp
AS $$
BEGIN
  NEW.cache_revision := gen_random_uuid();
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS rotate_cache_revision ON extension_org_overrides;
CREATE TRIGGER rotate_cache_revision BEFORE INSERT OR UPDATE ON extension_org_overrides
  FOR EACH ROW EXECUTE FUNCTION rotate_org_override_cache_revision();
