-- Stop and drain old filing and decision writers before this contract migration.
SET LOCAL lock_timeout = '5s';
LOCK TABLE catalog_requests IN ACCESS EXCLUSIVE MODE;

-- capybara:allow-destructive #1556 retires pending and decided public host requests. Keep audits and approved settings.
DELETE FROM catalog_requests WHERE kind = 'network_allowlist';

-- capybara:allow-destructive restore the kind check immediately with only the surviving kinds
ALTER TABLE catalog_requests DROP CONSTRAINT IF EXISTS catalog_requests_kind_check;
ALTER TABLE catalog_requests ADD CONSTRAINT catalog_requests_kind_check
  CHECK (kind IN ('access', 'import', 'enable', 'connector_setup'));

-- capybara:allow-destructive restore the 0233 target check without the retired kind in the same transaction
ALTER TABLE catalog_requests DROP CONSTRAINT IF EXISTS catalog_requests_target_check;
ALTER TABLE catalog_requests ADD CONSTRAINT catalog_requests_target_check
  CHECK (
    kind = 'import' AND entry_name IS NOT NULL
    OR kind = 'connector_setup' AND agent_id IS NOT NULL
      AND item_id IS NULL AND entry_name IS NULL
    OR kind = 'enable' AND detail IS NOT NULL
      AND jsonb_typeof(detail -> 'target') = 'object'
      AND detail -> 'target' ->> 'kind' IN ('plugin', 'extension', 'skill', 'agent_template',
        'connector_template', 'connector', 'model')
      AND coalesce(detail -> 'target' ->> 'id', '') <> ''
      AND (detail -> 'target' ->> 'kind' <> 'plugin' OR item_id::text = detail -> 'target' ->> 'id')
      AND agent_id IS NULL AND entry_name IS NULL
    OR kind NOT IN ('import', 'connector_setup', 'enable')
      AND item_id IS NOT NULL
  );
