SET LOCAL lock_timeout = '5s';

-- One generation per plugin and organization. The outbox uses the generation in each job ID.
CREATE TABLE IF NOT EXISTS plugin_effect_work (
  item_id uuid NOT NULL REFERENCES catalog_items(id) ON DELETE RESTRICT,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  generation bigint NOT NULL CHECK (generation > 0),
  state text NOT NULL CHECK (state IN ('pending', 'settled')),
  generation_started_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (item_id, org_id)
);

CREATE INDEX IF NOT EXISTS plugin_effect_work_org_idx ON plugin_effect_work (org_id, item_id);
CREATE INDEX IF NOT EXISTS plugin_effect_work_pending_idx
  ON plugin_effect_work (updated_at, item_id, org_id) WHERE state = 'pending';

DROP POLICY IF EXISTS org_scope ON plugin_effect_work;
CREATE POLICY org_scope ON plugin_effect_work
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE plugin_effect_work ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- Keep applied ownership when old attempts left multiple records for the same pair.
CREATE TEMP TABLE IF NOT EXISTS effect_install_survivors ON COMMIT DROP AS
SELECT id, first_value(id) OVER (
  PARTITION BY org_id, item_id
  ORDER BY (status IN ('installed', 'on')) DESC, (status = 'uninstalling') DESC, installed_at DESC, id
) AS keep_id
FROM plugin_installs;

CREATE TEMP TABLE IF NOT EXISTS legacy_effect_attempts ON COMMIT DROP AS
SELECT item_id, org_id, op AS operation, code, failed_at AS attempted_at
FROM plugin_scope_sync_failures
UNION ALL
SELECT item_id, org_id,
       CASE WHEN status = 'uninstalling' THEN 'uninstall' ELSE 'install' END,
       COALESCE(error->>'code', 'plugin.interrupted'), installed_at
FROM plugin_installs WHERE status IN ('installing', 'uninstalling', 'failed');

-- capybara:allow-destructive Bundle effects follow intent; extension ownership entries are retired and extension choices already live in component_org_switches.
DELETE FROM plugin_install_components WHERE kind = 'extension';

INSERT INTO plugin_install_components
  (install_id, kind, ref, created, skill_version, template_id, dropped)
SELECT owner.keep_id, component.kind,
       COALESCE(dependency.keep_id::text, component.ref),
       bool_or(component.created), max(component.skill_version), min(component.template_id),
       bool_and(component.dropped)
FROM plugin_install_components AS component
JOIN effect_install_survivors AS owner ON owner.id = component.install_id
LEFT JOIN effect_install_survivors AS dependency
  ON component.kind = 'plugin' AND dependency.id::text = component.ref
WHERE owner.keep_id <> owner.id OR dependency.keep_id <> dependency.id
GROUP BY owner.keep_id, component.kind, COALESCE(dependency.keep_id::text, component.ref)
ON CONFLICT (install_id, kind, ref) DO UPDATE
SET created = plugin_install_components.created OR excluded.created,
    skill_version = COALESCE(plugin_install_components.skill_version, excluded.skill_version),
    template_id = COALESCE(plugin_install_components.template_id, excluded.template_id),
    dropped = plugin_install_components.dropped AND excluded.dropped;

-- capybara:allow-destructive Duplicate dependency references were re-pointed to their surviving install above.
DELETE FROM plugin_install_components AS c USING effect_install_survivors AS m
WHERE c.kind = 'plugin' AND c.ref = m.id::text AND m.keep_id <> m.id;

-- capybara:allow-destructive Resource ownership was merged into the surviving install; the duplicate attempt rows are superseded.
DELETE FROM plugin_installs AS p USING effect_install_survivors AS m
WHERE p.id = m.id AND m.keep_id <> m.id;

-- capybara:allow-destructive Replace the legacy status check with the effect-ledger invariant below.
ALTER TABLE plugin_installs DROP CONSTRAINT IF EXISTS plugin_installs_status_check;
ALTER TABLE plugin_installs ALTER COLUMN version DROP NOT NULL;

WITH failures AS (
  SELECT DISTINCT ON (item_id, org_id) item_id, org_id, operation, code, attempted_at
  FROM legacy_effect_attempts
  ORDER BY item_id, org_id, attempted_at DESC, operation, code
)
UPDATE plugin_installs AS p
SET status = 'install_failed',
    version = CASE WHEN p.status IN ('installed', 'on', 'uninstalling') THEN p.version ELSE NULL END,
    error = jsonb_build_object(
      'generation', '0', 'operation', f.operation, 'code', f.code,
      'message', 'Plugin setup was interrupted or failed before this upgrade.',
      'attemptedAt', to_char(f.attempted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
FROM failures AS f
WHERE p.item_id = f.item_id AND p.org_id = f.org_id
  AND p.status IN ('installed', 'installing', 'uninstalling', 'failed')
  AND (p.status <> 'installed' OR p.installed_at <= f.attempted_at);

UPDATE plugin_installs SET status = 'on', error = NULL WHERE status = 'installed';

INSERT INTO plugin_installs (org_id, item_id, id, version, status, installed_by, installed_at, error)
SELECT org_id, item_id, gen_random_uuid(), NULL, 'install_failed', NULL, failed_at,
       jsonb_build_object(
         'generation', '0', 'operation', op, 'code', code,
         'message', 'Plugin setup failed before this upgrade.',
         'attemptedAt', to_char(failed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       )
FROM plugin_scope_sync_failures AS f
WHERE NOT EXISTS (
  SELECT 1 FROM plugin_installs AS p WHERE p.org_id = f.org_id AND p.item_id = f.item_id
);

-- capybara:allow-destructive Replace the partial live-install index with uniqueness for every effect outcome.
DROP INDEX IF EXISTS app_installs_live_uq;
CREATE UNIQUE INDEX IF NOT EXISTS plugin_installs_pair_uq ON plugin_installs (org_id, item_id);
ALTER TABLE plugin_installs ADD CONSTRAINT plugin_installs_status_check CHECK (
  (status = 'on' AND version IS NOT NULL AND error IS NULL)
  OR (status = 'install_failed' AND error IS NOT NULL)
);

-- capybara:allow-destructive Pure content with no recorded or referenced org effects needs no applied install ledger; intent and catalog versions remain.
DELETE FROM plugin_installs AS p USING catalog_item_versions AS v
WHERE p.status = 'on' AND v.item_id = p.item_id AND v.version = p.version
  AND v.manifest->'extension' IS NULL
  AND CASE WHEN jsonb_typeof(v.manifest->'connectorTemplates') = 'array'
    THEN jsonb_array_length(v.manifest->'connectorTemplates') = 0 ELSE true END
  AND NOT EXISTS (
    SELECT FROM plugin_install_components AS c
    WHERE c.install_id = p.id OR (c.kind = 'plugin' AND c.ref = p.id::text)
  );

-- Re-owe from current intent and ownership. This includes jobs the outbox already handed to
-- the old Redis queue before the maintenance window. The new queue never consumes their payloads.
WITH candidates(item_id, org_id) AS (
  SELECT item.id, org.id
  FROM catalog_items AS item CROSS JOIN orgs AS org
  WHERE item.scope = 'all' AND item.deleted_at IS NULL AND NOT item.builtin
    AND (item.owner_org_id IS NULL OR item.owner_org_id = org.id OR item.shareable)
  UNION
  SELECT item_id, org_id FROM catalog_item_scope_orgs
  UNION
  SELECT item_id, org_id FROM catalog_item_org_switches
  UNION
  SELECT t.catalog_item_id, choice.org_id
  FROM platform_connector_templates AS t
  JOIN component_org_switches AS choice
    ON choice.kind = 'connector_template' AND choice.component_id = t.id
  UNION
  SELECT t.catalog_item_id, named.org_id
  FROM platform_connector_templates AS t
  JOIN component_scope_orgs AS named
    ON named.kind = 'connector_template' AND named.component_id = t.id
  UNION
  SELECT t.catalog_item_id, org.id
  FROM platform_connector_templates AS t CROSS JOIN orgs AS org
  WHERE t.scope_mode = 'own' AND t.scope = 'all' AND t.deleted_at IS NULL
    AND (t.owner_org_id IS NULL OR t.owner_org_id = org.id OR t.shareable)
  UNION
  SELECT item_id, org_id FROM plugin_installs
), owed AS (
  INSERT INTO plugin_effect_work (item_id, org_id, generation, state, generation_started_at, updated_at)
  SELECT candidate.item_id, candidate.org_id, 1, 'pending',
         statement_timestamp(), statement_timestamp()
  FROM candidates AS candidate
  JOIN orgs AS org ON org.id = candidate.org_id AND org.deleted_at IS NULL
  JOIN catalog_items AS item ON item.id = candidate.item_id AND NOT item.builtin
  ON CONFLICT (item_id, org_id) DO NOTHING
  RETURNING item_id, org_id, generation
)
INSERT INTO outbox (queue, job_name, job_id, data, org_id)
SELECT 'cap-kernel-plugin-effects', 'plugin-effect',
       item_id || '-' || org_id || '-' || generation,
       jsonb_build_object('kind', 'chunk', 'itemId', item_id, 'orgIds', jsonb_build_array(org_id)),
       org_id
FROM owed
ON CONFLICT (queue, job_id) WHERE dead_at IS NULL DO NOTHING;

-- capybara:allow-destructive Legacy jobs are superseded by current intent and ownership above; the new worker cannot consume the legacy payload.
DELETE FROM outbox WHERE queue = 'cap-kernel-plugin-scope';
