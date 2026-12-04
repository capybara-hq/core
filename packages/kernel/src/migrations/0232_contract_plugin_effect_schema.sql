SET LOCAL lock_timeout = '5s';
SET LOCAL capybara.scope = 'platform';

-- Hold the checked tables through commit so a writer cannot race the contract checks.
LOCK TABLE extension_org_configs IN ACCESS EXCLUSIVE MODE;
LOCK TABLE outbox, plugin_install_components IN SHARE MODE;

-- capybara:allow-destructive the contract needs conditional assertions with operator-facing errors before either drop
DO $$
DECLARE
  switches_cutover timestamptz;
BEGIN
  SELECT applied_at INTO STRICT switches_cutover FROM _migrations
  WHERE name = '0228_extension_org_switches.sql';

  IF EXISTS (SELECT 1 FROM extension_org_configs WHERE updated_at >= switches_cutover) THEN
    RAISE EXCEPTION '0232 blocked: extension_org_configs was written after 0228'
      USING HINT = 'Stop legacy writers and reconcile these switches before retrying. See the plugin schema contract upgrade guide.';
  END IF;

  IF EXISTS (SELECT 1 FROM outbox WHERE queue = 'cap-kernel-plugin-scope') THEN
    RAISE EXCEPTION '0232 blocked: cap-kernel-plugin-scope work remains in the outbox'
      USING HINT = 'Stop legacy writers and reconcile the remaining work before retrying.';
  END IF;

  IF EXISTS (SELECT 1 FROM plugin_install_components WHERE kind = 'extension') THEN
    RAISE EXCEPTION '0232 blocked: plugin_install_components still has legacy extension rows'
      USING HINT = 'Stop legacy writers and reconcile the remaining extension ownership before retrying.';
  END IF;

  IF to_regclass('capybara.plugin_scope_sync_failures') IS NOT NULL THEN
    LOCK TABLE plugin_scope_sync_failures IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM plugin_scope_sync_failures) THEN
      RAISE EXCEPTION '0232 blocked: plugin_scope_sync_failures is not empty'
        USING HINT = 'Back up the database and drain the converted failure snapshots as described in the upgrade guide.';
    END IF;
  END IF;
END
$$;

-- capybara:allow-destructive 0228 converted eligible switches and the stopped-role guard rejects later legacy writes; keep row metadata and policy
ALTER TABLE extension_org_configs DROP COLUMN IF EXISTS enabled;

-- capybara:allow-destructive 0231 converted failure state to the effects ledger; the contract guard requires the legacy relation to be empty
DROP TABLE IF EXISTS plugin_scope_sync_failures;
