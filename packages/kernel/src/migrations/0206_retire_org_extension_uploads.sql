-- Org uploads accept declarative packages. Retire the old approval state in the same transaction
-- as the scope changes. This pre-0.1.0 change drops the retired columns after the backfill.
-- capybara:allow-destructive archive first uploads and release their unused claims before dropping the old columns; skip the backfill on rerun
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'capybara' AND table_name = 'catalog_items'
      AND column_name = 'awaiting_confirmation'
  ) THEN
    WITH retired AS (
      UPDATE catalog_items
      SET deleted_at = now(), updated_at = now(), scope_version = scope_version + 1
      WHERE awaiting_confirmation AND deleted_at IS NULL
      RETURNING id, name, package_name
    )
    DELETE FROM extension_name_owners x
    USING retired r
    WHERE x.name = r.name AND x.package_name = r.package_name
      AND NOT EXISTS (SELECT 1 FROM extension_installs i WHERE i.name = x.name);

    UPDATE catalog_items SET pending_version = NULL, pending_by = NULL, pending_at = NULL
    WHERE pending_version IS NOT NULL OR pending_by IS NOT NULL OR pending_at IS NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'capybara' AND table_name = 'catalog_item_versions'
      AND column_name = 'rejected_at'
  ) THEN
    UPDATE catalog_item_versions SET applied_at = NULL WHERE rejected_at IS NOT NULL;
  END IF;
END
$$;

-- Stop orphaned installs before discarding the old cleanup jobs. A super admin may have
-- reimported the same package, keeping the install record and its former catalog item id.
UPDATE extension_installs x
SET desired_state = 'disabled', enabled_at = NULL, updated_at = now()
FROM catalog_items i
WHERE x.catalog_item_id = i.id AND x.desired_state = 'enabled'
  AND i.owner_org_id IS NOT NULL AND i.deleted_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM catalog_items live
    WHERE live.name = i.name AND live.package_name = i.package_name
      AND live.deleted_at IS NULL
  );

-- Keep approved deployments and their extension state. Narrow the plugin's listed orgs without
-- changing the former owner's switch. Components keep their independent scopes and origins.
-- Preserve the share gate's effect on their visibility when their ownership changes.
-- capybara:allow-destructive remove former scope associations outside the owning org as the plugin transfers to the platform
WITH candidates AS (
  SELECT i.id, i.owner_org_id, o.name AS org_name,
         NOT i.disabled AND o.deleted_at IS NULL AND COALESCE(s.enabled, true) AS used
  FROM catalog_items i
  JOIN orgs o ON o.id = i.owner_org_id
  LEFT JOIN catalog_item_org_switches s ON s.item_id = i.id AND s.org_id = i.owner_org_id
  WHERE i.deleted_at IS NULL
    AND (
      EXISTS (
        SELECT 1 FROM catalog_item_versions v
        WHERE v.item_id = i.id AND v.version = COALESCE(i.platform_synced_version, i.latest_version)
          AND v.applied_at IS NOT NULL
          AND (v.extension_sha256 IS NOT NULL OR jsonb_typeof(v.manifest -> 'extension') = 'object')
      )
      OR EXISTS (SELECT 1 FROM extension_installs x WHERE x.catalog_item_id = i.id)
    )
), transferred AS (
  UPDATE catalog_items i
  SET owner_org_id = NULL, scope = 'named', shown_to_others = false,
      scope_version = i.scope_version + 1, updated_at = now()
  FROM candidates c WHERE i.id = c.id
  RETURNING i.id, i.name, c.owner_org_id, c.org_name, c.used
), remove_other_orgs AS (
  DELETE FROM catalog_item_scope_orgs s
  USING transferred t WHERE s.item_id = t.id AND s.org_id <> t.owner_org_id
), list_former_owner AS (
  INSERT INTO catalog_item_scope_orgs (item_id, org_id)
  SELECT id, owner_org_id FROM transferred ON CONFLICT DO NOTHING
), transfer_skills AS (
  UPDATE platform_skills p SET owner_org_id = NULL, shown_to_others = p.shown_to_others AND p.shareable
  FROM transferred t WHERE p.catalog_item_id = t.id
), transfer_agents AS (
  UPDATE platform_agent_templates p SET owner_org_id = NULL, shown_to_others = p.shown_to_others AND p.shareable
  FROM transferred t WHERE p.catalog_item_id = t.id
), transfer_connectors AS (
  UPDATE platform_connector_templates p SET owner_org_id = NULL, shown_to_others = p.shown_to_others AND p.shareable
  FROM transferred t WHERE p.catalog_item_id = t.id
), transfer_themes AS (
  UPDATE platform_themes p SET owner_org_id = NULL, shown_to_others = p.shown_to_others AND p.shareable
  FROM transferred t WHERE p.catalog_item_id = t.id
), notify AS (
  INSERT INTO platform_notices (id, kind, detail)
  SELECT gen_random_uuid(), 'ownership_transferred',
         jsonb_build_object(
           'ref', jsonb_build_object('kind', 'plugin', 'id', id), 'name', name,
           'fromOrg', jsonb_build_object('id', owner_org_id, 'name', org_name),
           'reason', 'extension_upload_retired', 'usedBy', CASE WHEN used THEN 1 ELSE 0 END)
  FROM transferred
)
INSERT INTO outbox (queue, job_name, job_id, data)
SELECT 'cap-kernel-plugin-scope', 'scope-item', 'scope-item-' || id || '-x' || pg_current_xact_id(),
       jsonb_build_object('kind', 'item', 'itemId', id)
FROM transferred
ON CONFLICT (queue, job_id) WHERE dead_at IS NULL DO NOTHING;

-- capybara:allow-destructive the organization inbox no longer reads the two upload decision kinds
DELETE FROM org_notices WHERE kind IN ('upload_confirmed', 'upload_rejected');
-- capybara:allow-destructive replace the notice constraint after deleting the retired kinds
ALTER TABLE org_notices DROP CONSTRAINT IF EXISTS org_notices_kind_check;
ALTER TABLE org_notices ADD CONSTRAINT org_notices_kind_check
  CHECK (kind IN ('item_shared', 'shared_item_updated'));

-- capybara:allow-destructive workers no longer consume this retired job
DELETE FROM outbox WHERE queue = 'cap-kernel-maintenance' AND job_name = 'owned-plugin-cleanup';

-- capybara:allow-destructive the backfill consumed these pre-0.1.0 upload fields and no reader or writer remains
ALTER TABLE catalog_items
  DROP COLUMN IF EXISTS awaiting_confirmation,
  DROP COLUMN IF EXISTS pending_version,
  DROP COLUMN IF EXISTS pending_by,
  DROP COLUMN IF EXISTS pending_at;
-- capybara:allow-destructive rejected versions were marked unapplied and no reader or writer remains
ALTER TABLE catalog_item_versions DROP COLUMN IF EXISTS rejected_at;
