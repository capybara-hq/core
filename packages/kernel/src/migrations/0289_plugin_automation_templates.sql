-- Plugin automation templates (spec 2026-12-18-plugin-automation-templates-design.md):
-- - a catalog version stores its parsed automation templates (with their hashes);
-- - `automations` gains the `plugin` origin, the template it came from, an update mark and a
--   per-automation coalescing window, and the pause reasons `template_removed` / `plugin_off`.
-- `automations` already has its org_scope policy; no new table.

ALTER TABLE catalog_item_versions
  ADD COLUMN IF NOT EXISTS automation_templates jsonb NOT NULL DEFAULT '[]';

ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_origin_check;
ALTER TABLE automations ADD CONSTRAINT automations_origin_check
  CHECK (origin IN ('person', 'acceptance', 'plugin'));

ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_pause_reason_check;
ALTER TABLE automations ADD CONSTRAINT automations_pause_reason_check
  CHECK (pause_reason IN ('creator', 'admin', 'failures', 'creator_inactive', 'agent_gone',
    'target_gone', 'conversation_gone', 'org_disabled', 'expired', 'invalid_schedule',
    'template_removed', 'plugin_off'));

-- { plugin, name, version, hash } of the template an automation was activated from
ALTER TABLE automations ADD COLUMN IF NOT EXISTS template_ref jsonb;
ALTER TABLE automations ADD COLUMN IF NOT EXISTS template_update text;
ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_template_update_check;
ALTER TABLE automations ADD CONSTRAINT automations_template_update_check
  CHECK (template_update IN ('available'));
ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_template_ref_check;
ALTER TABLE automations ADD CONSTRAINT automations_template_ref_check
  CHECK ((origin = 'plugin') = (template_ref IS NOT NULL));

-- null = the org's automations.coalesceSeconds; the deployment cap still applies
ALTER TABLE automations ADD COLUMN IF NOT EXISTS coalesce_seconds integer;
ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_coalesce_seconds_check;
ALTER TABLE automations ADD CONSTRAINT automations_coalesce_seconds_check
  CHECK (coalesce_seconds >= 1);

-- one live automation per (org, member, plugin, template)
CREATE UNIQUE INDEX IF NOT EXISTS automations_plugin_template_uq
  ON automations (org_id, account_id, (template_ref->>'plugin'), (template_ref->>'name'))
  WHERE origin = 'plugin' AND deleted_at IS NULL;
