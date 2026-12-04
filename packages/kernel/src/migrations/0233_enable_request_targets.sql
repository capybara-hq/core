-- Point-of-use enable requests (org-usable spec 2026-12-02, `catalog_requests` row): an `enable`
-- request names the switch it asks the org admins to turn on in `detail.target` (`{ kind, id }`,
-- kinds plugin, extension, skill, agent_template, connector_template, connector and model; a model
-- id is the JSON tuple `["<provider>","<model>"]`), plus the picker subject it was resolved from
-- in `detail.subject`. Only a plugin target carries `item_id`. One pending enable request per
-- (org, target); the other kinds keep their pending (org, kind, item) uniqueness.
--
-- Runs as the kernel owner (the migrator's session has no `capybara.rls = enforce`, so the
-- `org_scope` policy admits every row); the runtime role keeps its grants on the table and the
-- existing policy; no table is added. catalog_requests is small (requests people file by hand):
-- re-adding the check constraint takes an ACCESS EXCLUSIVE lock and scans the table, and the
-- plain CREATE INDEX statements hold a SHARE lock while they build; at this size each lasts a
-- moment, so no maintenance window is needed. The lock wait is bounded so a busy table fails the
-- migration instead of queueing writers behind it.
SET LOCAL lock_timeout = '5s';

-- Legacy enable rows (a member asking for a plugin) target that plugin. Idempotent: only rows
-- without a target are touched.
UPDATE catalog_requests
SET detail = coalesce(detail, '{}'::jsonb)
  || jsonb_build_object('target', jsonb_build_object('kind', 'plugin', 'id', item_id::text))
WHERE kind = 'enable'
  AND item_id IS NOT NULL
  AND (detail IS NULL OR jsonb_typeof(detail -> 'target') IS DISTINCT FROM 'object');

-- capybara:allow-destructive the check is added back in the next statement with the enable branch; every row satisfies it after the backfill above
ALTER TABLE catalog_requests DROP CONSTRAINT IF EXISTS catalog_requests_target_check;
ALTER TABLE catalog_requests ADD CONSTRAINT catalog_requests_target_check
  CHECK (
    kind = 'import' AND entry_name IS NOT NULL
    OR kind = 'connector_setup' AND agent_id IS NOT NULL
      AND item_id IS NULL AND entry_name IS NULL
    OR kind = 'network_allowlist' AND detail IS NOT NULL
      AND item_id IS NULL AND agent_id IS NULL AND entry_name IS NULL
    OR kind = 'enable' AND detail IS NOT NULL
      AND jsonb_typeof(detail -> 'target') = 'object'
      AND detail -> 'target' ->> 'kind' IN ('plugin', 'extension', 'skill', 'agent_template',
        'connector_template', 'connector', 'model')
      AND coalesce(detail -> 'target' ->> 'id', '') <> ''
      AND (detail -> 'target' ->> 'kind' <> 'plugin' OR item_id::text = detail -> 'target' ->> 'id')
      AND agent_id IS NULL AND entry_name IS NULL
    OR kind NOT IN ('import', 'connector_setup', 'network_allowlist', 'enable')
      AND item_id IS NOT NULL
  );

-- Pending item uniqueness for the kinds other than enable (access), under a new name, before the
-- old index (which also covered enable) goes.
CREATE UNIQUE INDEX IF NOT EXISTS catalog_requests_pending_item_kind_uq
  ON catalog_requests (org_id, kind, item_id)
  WHERE status = 'pending' AND item_id IS NOT NULL AND kind <> 'enable';

-- One pending enable request per (org, target). It also serves the lookups by target.
CREATE UNIQUE INDEX IF NOT EXISTS catalog_requests_pending_enable_uq
  ON catalog_requests (org_id, (detail -> 'target' ->> 'kind'), (detail -> 'target' ->> 'id'))
  WHERE status = 'pending' AND kind = 'enable';

-- capybara:allow-destructive replaced by catalog_requests_pending_item_kind_uq and catalog_requests_pending_enable_uq above, created in this transaction
DROP INDEX IF EXISTS catalog_requests_pending_item_uq;

-- The requester's inbox notices: decided requests, now including enable requests a switch change
-- cancelled (`cancelReason: target_changed`); the 0077 index covers approved and rejected only.
CREATE INDEX IF NOT EXISTS catalog_requests_requester_decided_idx
  ON catalog_requests (org_id, requested_by)
  WHERE status IN ('approved', 'rejected', 'cancelled');
