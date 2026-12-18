-- Device listing change history (isolated device access routes design, 2026-12-19, "Change
-- history in PG"; #1519 5.1e PR 3a). One counter per (org, kind, key) that the triggers below
-- advance in the transaction of every committed change to a row the listing's binding reads, and
-- never rewind, so a replacement followed by a restoration still moves it. The listing host
-- compares the counters it captured with the current ones (`ListingHistoryReader`):
--   conversation  conversation id               conversations: account, device, parent, deletion,
--                                               automation (the tree's attended state)
--   device        device id                     devices: owner, provider, deletion; and its
--                                               device_instances row: insert, provider, delete
--   provider      provider (extension) name     the org's own switch and config copy of it
--   grant-rows    <root conv>/<device>/<svc>    device_loopback_grants: insert, update, delete
--
-- The `provider` kind covers only the org's own rows of the provider selection
-- (`DeviceProviderSelection.isOnInOrg`): its extension switch (`component_org_switches`, kind
-- `extension`) and its config copy (`extension_org_overrides`). The deployment-level rest of that
-- check (catalog items, installs, grants, scope and org plugin switches) advances the deployment
-- grant epoch (0234), which the listing reads as its permission counter. The deployment config
-- of a provider (`extension_deployment_configs`) joins that epoch below. The replica status
-- (`extension_replica_status`) never does: its heartbeat is written by every replica on every
-- reconcile, so an epoch over it would refuse every listing in flight, and its freshness depends on
-- time, which no trigger sees. It, the loaded registry and the extension's own state are rechecked
-- in process, by every lookup and synchronously before a listing publishes.
-- An automation run starting in the tree is rechecked live only (`runs` changes on every step).
--
-- Writes run under the writer's own RLS scope: a trigger upserts only the firing row's org, which
-- that scope already admits (an org write in its org; a platform write, such as a sweep or a
-- cascade under `asPlatform`, admits every org), so the function needs no SECURITY DEFINER.
-- The triggers are plain AFTER ROW triggers, not deferred: at commit the connection may carry
-- another scope than the writer's, which the policy check would then refuse.
-- A row whose org is gone (an org deletion's cascade) is skipped: its counters cascade away with
-- the org, and an insert would fail the org foreign key.
--
-- Creating the triggers takes a SHARE ROW EXCLUSIVE lock on each table for a moment. The lock wait
-- is bounded so a busy table fails the migration instead of queueing writers behind it.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS device_listing_changes (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('conversation', 'device', 'provider', 'grant-rows')),
  key text NOT NULL,
  seq bigint NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, kind, key)
);

ALTER TABLE device_listing_changes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_scope ON device_listing_changes;
CREATE POLICY org_scope ON device_listing_changes USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

-- The retention sweep's scan of rows whose entity may be gone (`provider` rows stay).
CREATE INDEX IF NOT EXISTS device_listing_changes_sweep_idx
  ON device_listing_changes (changed_at) WHERE kind <> 'provider';

-- TG_ARGV[0] is the kind; the remaining arguments are the watched columns of an update. An update
-- that changes none of them (or, with none named, changes no column) does not advance. The key is
-- derived from the firing table's row; an update that changes the key advances the old key and the
-- new one.
CREATE OR REPLACE FUNCTION bump_device_listing_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = capybara, pg_temp
AS $$
DECLARE
  change_kind text := TG_ARGV[0];
  watched text[] := TG_ARGV[1:TG_NARGS - 1];
  old_row jsonb;
  new_row jsonb;
  r jsonb;
  row_org text;
  row_key text;
  done_org text;
  done_key text;
BEGIN
  IF TG_OP <> 'INSERT' THEN old_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN new_row := to_jsonb(NEW); END IF;
  IF TG_OP = 'UPDATE' THEN
    IF cardinality(watched) = 0 THEN
      IF new_row = old_row THEN RETURN NULL; END IF;
    ELSIF NOT EXISTS (
      SELECT FROM unnest(watched) AS c(name) WHERE new_row -> c.name IS DISTINCT FROM old_row -> c.name
    ) THEN
      RETURN NULL;
    END IF;
  END IF;
  FOREACH r IN ARRAY array_remove(ARRAY[old_row, new_row], NULL) LOOP
    row_org := r ->> 'org_id';
    row_key := CASE TG_TABLE_NAME
      WHEN 'conversations' THEN r ->> 'id'
      WHEN 'devices' THEN r ->> 'id'
      WHEN 'device_instances' THEN r ->> 'device_id'
      WHEN 'device_loopback_grants' THEN
        (r ->> 'conversation_id') || '/' || (r ->> 'device_id') || '/' || (r ->> 'service_id')
      WHEN 'component_org_switches' THEN
        CASE WHEN r ->> 'kind' = 'extension' THEN r ->> 'component_id' END
      WHEN 'extension_org_overrides' THEN r ->> 'plugin'
    END;
    CONTINUE WHEN row_org IS NULL OR row_key IS NULL;
    CONTINUE WHEN row_org = done_org AND row_key = done_key;
    done_org := row_org;
    done_key := row_key;
    CONTINUE WHEN NOT EXISTS (SELECT FROM orgs WHERE id = row_org);
    INSERT INTO device_listing_changes AS l (org_id, kind, key, seq)
    VALUES (row_org, change_kind, row_key, 1)
    ON CONFLICT (org_id, kind, key) DO UPDATE SET seq = l.seq + 1, changed_at = now();
  END LOOP;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS device_listing_change ON conversations;
CREATE TRIGGER device_listing_change
  AFTER UPDATE OF account_id, device_id, parent_conversation_id, deleted_at, automation_id OR DELETE ON conversations
  FOR EACH ROW EXECUTE FUNCTION bump_device_listing_change('conversation', 'account_id', 'device_id', 'parent_conversation_id', 'deleted_at', 'automation_id');

DROP TRIGGER IF EXISTS device_listing_change ON devices;
CREATE TRIGGER device_listing_change
  AFTER UPDATE OF owner_kind, owner_account_id, provider, deleted_at OR DELETE ON devices
  FOR EACH ROW EXECUTE FUNCTION bump_device_listing_change('device', 'owner_kind', 'owner_account_id', 'provider', 'deleted_at');

DROP TRIGGER IF EXISTS device_listing_change ON device_instances;
CREATE TRIGGER device_listing_change
  AFTER INSERT OR UPDATE OF provider OR DELETE ON device_instances
  FOR EACH ROW EXECUTE FUNCTION bump_device_listing_change('device', 'provider');

DROP TRIGGER IF EXISTS device_listing_change ON device_loopback_grants;
CREATE TRIGGER device_listing_change
  AFTER INSERT OR UPDATE OR DELETE ON device_loopback_grants
  FOR EACH ROW EXECUTE FUNCTION bump_device_listing_change('grant-rows');

DROP TRIGGER IF EXISTS device_listing_change ON component_org_switches;
CREATE TRIGGER device_listing_change
  AFTER INSERT OR UPDATE OF enabled OR DELETE ON component_org_switches
  FOR EACH ROW EXECUTE FUNCTION bump_device_listing_change('provider', 'enabled');

-- Every write of a copy rotates its cache_revision (0265), so any update advances.
DROP TRIGGER IF EXISTS device_listing_change ON extension_org_overrides;
CREATE TRIGGER device_listing_change
  AFTER INSERT OR UPDATE OR DELETE ON extension_org_overrides
  FOR EACH ROW EXECUTE FUNCTION bump_device_listing_change('provider');

-- A provider's deployment config: every save, secret-only saves included, advances the deployment
-- grant epoch (0234's deferred bump; super admin saves are rare, so no column is ignored).
DROP TRIGGER IF EXISTS grant_epoch ON extension_deployment_configs;
CREATE CONSTRAINT TRIGGER grant_epoch
  AFTER INSERT OR UPDATE OR DELETE ON extension_deployment_configs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch();

DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_deployment_configs;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_deployment_configs
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
