-- Directory sync state (multi-capability extension pages spec 2026-12-04 §3): one row per
-- (org, directory extension), written by DirectorySync. `running_since` is set when a run takes
-- its lock and cleared when the run ends; a reader treats it as stale once the lock is gone.
-- The outcome columns are written in the transaction of the run's `org.directory.synced` audit
-- row. `last_error` is the extension's message, truncated and with the org's secret config values
-- masked, never a config value. Silent skips (directory not configured, org needing config) write
-- nothing. orgs.id is text, so org_id is text.
CREATE TABLE IF NOT EXISTS directory_sync_state (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  plugin text NOT NULL,
  running_since timestamptz,
  last_started_at timestamptz,
  last_finished_at timestamptz,
  last_trigger text CHECK (last_trigger IN ('schedule', 'changed', 'manual')),
  last_outcome text CHECK (last_outcome IN ('synced', 'partial', 'removal_blocked', 'failed')),
  -- { added, removed, failed, total, skippedLastOwner }
  last_counts jsonb CHECK (last_counts IS NULL OR jsonb_typeof(last_counts) = 'object'),
  last_error_code text CHECK (last_error_code IN (
    'list_failed', 'page_limit', 'cursor_loop', 'timeout', 'member_failures',
    'changed_during_sync', 'no_longer_eligible', 'lock_lost'
  )),
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 500),
  last_success_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  PRIMARY KEY (org_id, plugin)
);

-- The platform's per-extension list of orgs.
CREATE INDEX IF NOT EXISTS directory_sync_state_plugin_idx ON directory_sync_state (plugin, org_id);

DROP POLICY IF EXISTS org_scope ON directory_sync_state;
CREATE POLICY org_scope ON directory_sync_state
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE directory_sync_state ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
