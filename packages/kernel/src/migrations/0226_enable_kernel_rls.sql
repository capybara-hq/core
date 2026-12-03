-- Phase 5 activates the existing kernel policies. Bound the wait for table locks while serving.
SET LOCAL lock_timeout = '2s';

-- capybara:allow-destructive catalog-driven verification and activation of existing kernel policies
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT c.relname, EXISTS (
      SELECT FROM pg_catalog.pg_policy p
      WHERE p.polrelid = c.oid AND p.polname = 'org_scope'
    ) AS has_policy
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = 'capybara' AND c.relkind IN ('r', 'p')
      AND a.attname = 'org_id' AND NOT a.attisdropped
    ORDER BY has_policy, c.relname
  LOOP
    IF NOT target.has_policy THEN
      RAISE EXCEPTION 'Missing org_scope policy on capybara.%', target.relname;
    END IF;
    EXECUTE format(
      'ALTER TABLE ONLY capybara.%I ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY',
      target.relname
    );
  END LOOP;
END
$$;
