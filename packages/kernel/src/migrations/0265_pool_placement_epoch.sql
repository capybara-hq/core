-- A secret-only save writes the parent config row even when its plain JSON is unchanged.
-- Rotate on every write, including writes by older replicas. The initial constant avoids a
-- table rewrite. Tokens are compared only within one (table, plugin, scope), never ordered.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION rotate_extension_placement_generation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = capybara, pg_temp
AS $$
BEGIN
  NEW.placement_generation := gen_random_uuid();
  RETURN NEW;
END
$$;

ALTER TABLE extension_deployment_configs ADD COLUMN IF NOT EXISTS placement_generation uuid
  NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000';
DROP TRIGGER IF EXISTS placement_generation ON extension_deployment_configs;
CREATE TRIGGER placement_generation BEFORE INSERT OR UPDATE ON extension_deployment_configs
  FOR EACH ROW EXECUTE FUNCTION rotate_extension_placement_generation();

DROP TRIGGER IF EXISTS grant_epoch ON extension_deployment_configs;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON extension_deployment_configs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_deployment_configs;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_deployment_configs
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();

ALTER TABLE extension_org_overrides ADD COLUMN IF NOT EXISTS placement_generation uuid
  NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000';
DROP TRIGGER IF EXISTS placement_generation ON extension_org_overrides;
CREATE TRIGGER placement_generation BEFORE INSERT OR UPDATE ON extension_org_overrides
  FOR EACH ROW EXECUTE FUNCTION rotate_extension_placement_generation();

DROP TRIGGER IF EXISTS grant_epoch ON extension_org_overrides;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON extension_org_overrides
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_org_overrides;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_org_overrides
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();

ALTER TABLE extension_capacity_overrides ADD COLUMN IF NOT EXISTS placement_generation uuid
  NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000';
DROP TRIGGER IF EXISTS placement_generation ON extension_capacity_overrides;
CREATE TRIGGER placement_generation BEFORE INSERT OR UPDATE ON extension_capacity_overrides
  FOR EACH ROW EXECUTE FUNCTION rotate_extension_placement_generation();

DROP TRIGGER IF EXISTS grant_epoch ON extension_capacity_overrides;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON extension_capacity_overrides
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_capacity_overrides;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_capacity_overrides
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
