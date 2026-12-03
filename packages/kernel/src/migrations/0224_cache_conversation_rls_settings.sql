-- Factor the 0182 predicate so policies can read the settings once per statement.
CREATE OR REPLACE FUNCTION rls_scope_unrestricted() RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce(pg_catalog.current_setting('capybara.rls', true), '') <> 'enforce'
      OR pg_catalog.current_setting('capybara.scope', true) = 'platform'
$$;

CREATE OR REPLACE FUNCTION rls_admits(row_org text, unrestricted boolean, scope_org text)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT unrestricted OR row_org = scope_org
$$;

CREATE OR REPLACE FUNCTION rls_admits(row_org text) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT capybara.rls_admits(row_org, capybara.rls_scope_unrestricted(),
      pg_catalog.current_setting('capybara.org_id', true))
$$;

-- The uncorrelated settings reads stay in the policy so PostgreSQL can inline the predicate
-- and evaluate the setting lookups as InitPlans. ALTER POLICY does not scan the table.
SET LOCAL lock_timeout = '2s';

ALTER POLICY org_scope ON conversations
  USING (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))))
  WITH CHECK (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))));

ALTER POLICY org_scope ON conversation_events
  USING (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))))
  WITH CHECK (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))));
