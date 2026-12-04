-- Grant epoch (isolation capacity spec 2026-12-04, "Required change: grant epoch"; plan task
-- 1.1a). One deployment-wide counter that advances in the transaction of every committed change
-- to a table the isolated grant check reads (`readIsolatedGrant`, `enabledExtensionsQuery`).
-- The triggered tables are exactly the tables that check reads; a test compiles the check and
-- fails when it reads a table without this trigger (grant-epoch-writers.test.ts).
-- Every replica reads it once per second; a changed epoch makes every cached isolated grant
-- stale, so a revocation reaches a replica that missed the bus hint within the 5 s bound.
--
-- The row has no org_id: it is deployment state, so no RLS policy applies.
--
-- Creating the triggers takes a SHARE ROW EXCLUSIVE lock on each of the 12 tables (orgs among
-- them) for a moment. The lock wait is bounded so a busy table fails the migration instead of
-- queueing writers behind it.
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS extension_grant_epoch (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  epoch bigint NOT NULL DEFAULT 0,
  changed_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO extension_grant_epoch (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Bumps at most once per transaction, at commit time. The trigger is a deferred constraint
-- trigger, so the row lock on the single epoch row is taken only while the transaction commits:
-- concurrent writers queue for a moment at commit instead of holding the lock across their
-- statements, and a writer never waits on the epoch row while holding locks another writer at
-- commit needs (no deadlock). A future deferred foreign key or other deferred trigger on these
-- tables would run at commit too and could change that lock order: review it against this one.
-- The transaction-local setting holds the current transaction id, so repeated bumps of a bulk
-- write are skipped and a stale value left on a pooled session can never suppress a bump; a
-- rolled-back savepoint undoes the setting together with its queued trigger events.
-- A REPEATABLE READ or SERIALIZABLE writer to these tables now also updates the epoch row at
-- commit, so it fails with 40001 when another writer committed a bump after its snapshot and must
-- retry (no current writer is exposed; see the writing-kernel-api skill).
-- The trigger arguments name audit columns the grant check never reads (a test asserts that): an
-- update that changes only those, such as the `ON DELETE SET NULL` cascade of an account erasure,
-- does not bump, so it neither revalidates grants nor conflicts with a serializable writer.
-- Over-fencing (a change that grants rather than revokes) only costs a revalidation.
CREATE OR REPLACE FUNCTION bump_extension_grant_epoch() RETURNS trigger
LANGUAGE plpgsql
SET search_path = capybara, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - TG_ARGV) = (to_jsonb(OLD) - TG_ARGV) THEN
    RETURN NULL;
  END IF;
  IF current_setting('capybara.grant_epoch_bumped', true) IS DISTINCT FROM txid_current()::text THEN
    PERFORM set_config('capybara.grant_epoch_bumped', txid_current()::text, true);
    UPDATE extension_grant_epoch SET epoch = epoch + 1, changed_at = now() WHERE id = 1;
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS grant_epoch ON extension_installs;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON extension_installs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch('installed_at', 'installed_by', 'updated_at', 'updated_by');

DROP TRIGGER IF EXISTS grant_epoch ON extension_permission_snapshots;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON extension_permission_snapshots
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch('approved_at', 'approved_by');

DROP TRIGGER IF EXISTS grant_epoch ON extension_catalog_sources;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON extension_catalog_sources
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch('created_at');

DROP TRIGGER IF EXISTS grant_epoch ON catalog_items;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON catalog_items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch('created_at', 'created_by', 'updated_at');

DROP TRIGGER IF EXISTS grant_epoch ON catalog_item_versions;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON catalog_item_versions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch('imported_at', 'imported_by');

DROP TRIGGER IF EXISTS grant_epoch ON catalog_item_scope_orgs;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON catalog_item_scope_orgs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch();

DROP TRIGGER IF EXISTS grant_epoch ON catalog_item_org_switches;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON catalog_item_org_switches
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch('updated_at', 'updated_by');

DROP TRIGGER IF EXISTS grant_epoch ON catalog_dependency_edges;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON catalog_dependency_edges
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch();

DROP TRIGGER IF EXISTS grant_epoch ON component_org_switches;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON component_org_switches
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch('updated_at', 'updated_by');

DROP TRIGGER IF EXISTS grant_epoch ON component_scope_orgs;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON component_scope_orgs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch();

DROP TRIGGER IF EXISTS grant_epoch ON platform_connector_templates;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON platform_connector_templates
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch('created_at', 'updated_at');

-- The check reads only `orgs.id` and `orgs.deleted_at`: org deletion bumps, a rename does not.
DROP TRIGGER IF EXISTS grant_epoch ON orgs;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER UPDATE OF deleted_at OR DELETE ON orgs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch();

-- TRUNCATE fires no row triggers: a statement trigger bumps right away (no runtime code truncates
-- these tables; it covers operators and tests).
DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_installs;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_installs
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_permission_snapshots;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_permission_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_catalog_sources;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_catalog_sources
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON catalog_items;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON catalog_items
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON catalog_item_versions;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON catalog_item_versions
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON catalog_item_scope_orgs;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON catalog_item_scope_orgs
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON catalog_item_org_switches;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON catalog_item_org_switches
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON catalog_dependency_edges;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON catalog_dependency_edges
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON component_org_switches;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON component_org_switches
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON component_scope_orgs;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON component_scope_orgs
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON platform_connector_templates;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON platform_connector_templates
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON orgs;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON orgs
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
