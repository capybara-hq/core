-- Run on the target database as a database operator, independently of the kernels and extensions.
-- The session can override these installation budgets through transaction-local settings.
WITH budget AS (
  SELECT
    COALESCE(NULLIF(current_setting('capybara.extension_watchdog.statement_ms', true), '')::int, 60000)
      * INTERVAL '1 millisecond' AS active_limit,
    COALESCE(NULLIF(current_setting('capybara.extension_watchdog.idle_transaction_ms', true), '')::int, 30000)
      * INTERVAL '1 millisecond' AS idle_limit
), overdue AS (
  SELECT s.pid
  FROM pg_catalog.pg_stat_activity s
  JOIN pg_catalog.pg_roles r ON r.oid = s.usesysid
  CROSS JOIN budget b
  WHERE s.datname = current_database()
    AND s.backend_type = 'client backend'
    AND r.rolname ~ '^cap_ext_[0-9a-f]{40}$'
    AND starts_with(
      pg_catalog.shobj_description(r.oid, 'pg_authid'),
      'Capybara extension login for ' || current_database() || '/'
    )
    AND (
      (s.state = 'active' AND s.query_start < statement_timestamp() - b.active_limit)
      OR (s.state IN ('idle in transaction', 'idle in transaction (aborted)')
          AND s.state_change < statement_timestamp() - b.idle_limit)
    )
)
SELECT pid, pg_catalog.pg_terminate_backend(pid) AS terminated FROM overdue;
