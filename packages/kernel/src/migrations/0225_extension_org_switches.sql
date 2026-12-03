-- Apply with all old kernel roles stopped. This release reads and writes only these switches.
-- capybara:allow-destructive the wider check immediately replaces the previous kind constraint
ALTER TABLE component_org_switches DROP CONSTRAINT IF EXISTS component_org_switches_kind_check;
ALTER TABLE component_org_switches ADD CONSTRAINT component_org_switches_kind_check
  CHECK (kind IN ('skill', 'agent_template', 'connector_template', 'theme', 'extension'));

CREATE INDEX IF NOT EXISTS component_org_switches_extension_org_idx
  ON component_org_switches (org_id, component_id) WHERE kind = 'extension';

WITH sources AS (
  SELECT name AS plugin, catalog_item_id AS item_id
  FROM extension_installs
  WHERE catalog_item_id IS NOT NULL
  UNION
  SELECT plugin, item_id FROM extension_catalog_sources
)
INSERT INTO component_org_switches (kind, component_id, org_id, enabled, updated_by, updated_at)
SELECT 'extension', old.plugin, old.org_id, old.enabled, old.updated_by, old.updated_at
FROM extension_org_configs AS old
JOIN orgs AS org ON org.id = old.org_id AND org.deleted_at IS NULL
CROSS JOIN LATERAL (
  SELECT count(*) AS all_sources,
    count(*) FILTER (WHERE item.deleted_at IS NULL) AS live_sources,
    bool_or(item.builtin AND item.owner_org_id IS NULL) FILTER (WHERE item.deleted_at IS NULL) AS builtin,
    bool_or(install.id IS NOT NULL) FILTER (WHERE item.deleted_at IS NULL) AS installed,
    bool_and(
      NOT item.disabled
      AND (
        item.owner_org_id IS NULL OR item.owner_org_id = old.org_id OR (
          item.shareable AND EXISTS (
            SELECT 1 FROM catalog_item_versions AS published
            WHERE published.item_id = item.id AND published.version = item.latest_version
              AND published.applied_at IS NOT NULL
          )
        )
      )
      AND (item.scope <> 'named' OR listed.item_id IS NOT NULL)
    ) FILTER (WHERE item.deleted_at IS NULL) AS authorized
  FROM sources AS source
  JOIN catalog_items AS item ON item.id = source.item_id
  LEFT JOIN catalog_item_scope_orgs AS listed
    ON listed.item_id = item.id AND listed.org_id = old.org_id
  LEFT JOIN plugin_installs AS install
    ON install.item_id = item.id AND install.org_id = old.org_id AND install.status = 'installed'
  WHERE source.plugin = old.plugin
) AS scope
WHERE NOT EXISTS (
  SELECT 1 FROM extension_installs AS install WHERE install.name = old.plugin AND install.required
)
AND NOT coalesce(scope.builtin, false)
AND (
  (scope.live_sources = 1 AND scope.installed AND NOT old.enabled)
  OR (scope.all_sources = 0 AND old.enabled)
  OR (scope.live_sources > 1 AND scope.authorized AND old.enabled)
)
ON CONFLICT (kind, component_id, org_id) DO NOTHING;
