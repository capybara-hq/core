-- Keep the 0182 predicate, with uncorrelated subqueries so the planner reads the GUCs
-- once per statement. The indexed org_id and conversation_id predicates still come from
-- the caller. ALTER POLICY needs a short exclusive lock and does not scan either table.
SET LOCAL lock_timeout = '2s';

ALTER POLICY org_scope ON conversations
  USING (
    (SELECT coalesce(pg_catalog.current_setting('capybara.rls', true), '') <> 'enforce'
      OR pg_catalog.current_setting('capybara.scope', true) = 'platform')
    OR org_id = (SELECT pg_catalog.current_setting('capybara.org_id', true))
  )
  WITH CHECK (
    (SELECT coalesce(pg_catalog.current_setting('capybara.rls', true), '') <> 'enforce'
      OR pg_catalog.current_setting('capybara.scope', true) = 'platform')
    OR org_id = (SELECT pg_catalog.current_setting('capybara.org_id', true))
  );

ALTER POLICY org_scope ON conversation_events
  USING (
    (SELECT coalesce(pg_catalog.current_setting('capybara.rls', true), '') <> 'enforce'
      OR pg_catalog.current_setting('capybara.scope', true) = 'platform')
    OR org_id = (SELECT pg_catalog.current_setting('capybara.org_id', true))
  )
  WITH CHECK (
    (SELECT coalesce(pg_catalog.current_setting('capybara.rls', true), '') <> 'enforce'
      OR pg_catalog.current_setting('capybara.scope', true) = 'platform')
    OR org_id = (SELECT pg_catalog.current_setting('capybara.org_id', true))
  );
