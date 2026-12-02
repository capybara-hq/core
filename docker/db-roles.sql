-- Run in one transaction as the database bootstrap administrator, before capybara migrate.
SET LOCAL search_path TO pg_catalog;
SELECT pg_advisory_xact_lock(hashtext('capybara-migrate:capybara'));

DO $roles$
DECLARE
  identity record;
BEGIN
  FOR identity IN SELECT * FROM (VALUES
    ('capybara_owner', current_setting('capybara.bootstrap_owner_password', true)),
    ('capybara_runtime', current_setting('capybara.bootstrap_runtime_password', true)),
    ('capybara_extensions', current_setting('capybara.bootstrap_extensions_password', true))
  ) AS roles(name, password)
  LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = identity.name) THEN
      IF coalesce(identity.password, '') = '' THEN
        RAISE EXCEPTION 'Missing bootstrap password for %', identity.name;
      END IF;
      EXECUTE format(
        'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD %L',
        identity.name, identity.password
      );
    END IF;
    IF EXISTS (
      SELECT FROM pg_roles r WHERE r.rolname = identity.name AND (
        NOT r.rolcanlogin OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR
        r.rolreplication OR r.rolbypassrls OR
        EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid)
      )
    ) THEN
      RAISE EXCEPTION 'Unexpected privileges or memberships for %', identity.name;
    END IF;
  END LOOP;

  EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT, CREATE, TEMPORARY ON DATABASE %I TO capybara_owner', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO capybara_runtime', current_database());
  EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO capybara_extensions', current_database());

  IF has_database_privilege('capybara_runtime', current_database(), 'CREATE,TEMPORARY') THEN
    RAISE EXCEPTION 'The kernel runtime must not have database CREATE or TEMPORARY';
  END IF;
END
$roles$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC, capybara_runtime;
GRANT USAGE ON SCHEMA public TO capybara_extensions;

DO $vector$
BEGIN
  IF EXISTS (SELECT FROM pg_available_extensions WHERE name = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector SCHEMA public;
  END IF;
  IF EXISTS (
    SELECT FROM pg_extension
    WHERE extname = 'vector' AND extnamespace <> 'public'::regnamespace
  ) THEN
    RAISE EXCEPTION 'The vector extension must be in the public schema';
  END IF;
END
$vector$;

-- Require an extension member for each independent object in public. Internal objects, such
-- as the array type generated for vector, follow their owning object's catalog dependency.
DO $inventory$
DECLARE
  unexpected text;
BEGIN
  SELECT string_agg(format('%s %s', object.type, object.identity), ', ' ORDER BY object.identity) INTO unexpected
  FROM pg_depend namespace
  CROSS JOIN LATERAL pg_identify_object(namespace.classid, namespace.objid, 0) object
  LEFT JOIN pg_depend member ON member.classid = namespace.classid
    AND member.objid = namespace.objid AND member.objsubid = 0
    AND member.refclassid = 'pg_extension'::regclass AND member.deptype = 'e'
  LEFT JOIN pg_extension extension ON extension.oid = member.refobjid
  WHERE namespace.refclassid = 'pg_namespace'::regclass
    AND namespace.refobjid = 'public'::regnamespace AND namespace.deptype = 'n'
    AND namespace.classid <> 'pg_extension'::regclass
    AND (
      extension.oid IS NULL OR (
        extension.extname <> 'vector' AND CASE namespace.classid
          WHEN 'pg_class'::regclass THEN
            CASE (SELECT relkind FROM pg_class WHERE oid = namespace.objid)
              WHEN 'S' THEN has_sequence_privilege('capybara_extensions', namespace.objid, 'USAGE,SELECT,UPDATE')
              ELSE has_table_privilege('capybara_extensions', namespace.objid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_any_column_privilege('capybara_extensions', namespace.objid, 'SELECT,INSERT,UPDATE,REFERENCES')
            END
          WHEN 'pg_proc'::regclass THEN has_function_privilege('capybara_extensions', namespace.objid, 'EXECUTE')
          WHEN 'pg_type'::regclass THEN has_type_privilege('capybara_extensions', namespace.objid, 'USAGE')
          WHEN 'pg_operator'::regclass THEN has_function_privilege(
            'capybara_extensions', (SELECT oprcode::oid FROM pg_operator WHERE oid = namespace.objid), 'EXECUTE'
          )
          ELSE true
        END
      )
    );
  IF unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected public objects for the extension login: %', unexpected;
  END IF;
  IF has_schema_privilege('capybara_extensions', 'public', 'CREATE')
    OR has_schema_privilege('capybara_runtime', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'Serving logins must not have CREATE on public';
  END IF;
END
$inventory$;

CREATE SCHEMA IF NOT EXISTS capybara AUTHORIZATION capybara_owner;
-- Provision the journal before default DML grants take effect. The migrator also creates it
-- on a standalone database. Serving processes only need to read it.
CREATE TABLE IF NOT EXISTS capybara._migrations (
  name text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER SCHEMA capybara OWNER TO capybara_owner;

-- Move core objects from an existing single-login installation, without transferring anything
-- in plugin schemas or public. Table ownership changes also transfer sequences owned by columns.
DO $ownership$
DECLARE
  object record;
BEGIN
  FOR object IN
    SELECT format('%s %I.%I', CASE c.relkind
      WHEN 'v' THEN 'VIEW'
      WHEN 'm' THEN 'MATERIALIZED VIEW'
      WHEN 'S' THEN 'SEQUENCE'
      WHEN 'f' THEN 'FOREIGN TABLE'
      ELSE 'TABLE'
    END, n.nspname, c.relname) AS target
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'capybara' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      AND c.relowner <> 'capybara_owner'::regrole
      AND NOT (c.relkind = 'S' AND EXISTS (
        SELECT FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
          AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
      ))
    UNION ALL
    SELECT format('ROUTINE %I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'capybara' AND p.proowner <> 'capybara_owner'::regrole
  LOOP
    EXECUTE format('ALTER %s OWNER TO capybara_owner', object.target);
  END LOOP;
END
$ownership$;

REVOKE ALL ON SCHEMA capybara FROM PUBLIC, capybara_extensions, capybara_runtime;
REVOKE ALL ON ALL TABLES IN SCHEMA capybara FROM PUBLIC, capybara_extensions, capybara_runtime;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA capybara FROM PUBLIC, capybara_extensions, capybara_runtime;
REVOKE ALL ON ALL ROUTINES IN SCHEMA capybara FROM PUBLIC, capybara_extensions, capybara_runtime;

GRANT USAGE ON SCHEMA capybara TO capybara_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA capybara TO capybara_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA capybara TO capybara_runtime;
GRANT EXECUTE ON ALL ROUTINES IN SCHEMA capybara TO capybara_runtime;
REVOKE ALL ON capybara._migrations FROM capybara_runtime;
REVOKE ALL (name, checksum, applied_at) ON capybara._migrations
  FROM PUBLIC, capybara_extensions, capybara_runtime;
GRANT SELECT ON capybara._migrations TO capybara_runtime;

-- PostgreSQL grants EXECUTE on new routines to PUBLIC by default. That default is global for
-- the creating role, so revoke it globally before granting runtime execution in capybara.
ALTER DEFAULT PRIVILEGES FOR ROLE capybara_owner REVOKE EXECUTE ON ROUTINES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE capybara_owner IN SCHEMA capybara
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO capybara_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE capybara_owner IN SCHEMA capybara
  GRANT USAGE ON SEQUENCES TO capybara_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE capybara_owner IN SCHEMA capybara
  GRANT EXECUTE ON ROUTINES TO capybara_runtime;

DO $plugins$
DECLARE
  schema_name text;
BEGIN
  FOR schema_name IN SELECT nspname FROM pg_namespace WHERE nspname LIKE 'plugin\_%'
  LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC, capybara_runtime', schema_name);
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC, capybara_runtime', schema_name);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC, capybara_runtime', schema_name);
    EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA %I FROM PUBLIC, capybara_runtime', schema_name);
    IF has_schema_privilege('capybara_runtime', schema_name, 'USAGE,CREATE') THEN
      RAISE EXCEPTION 'The runtime login has access to extension schema %', schema_name;
    END IF;
  END LOOP;
END
$plugins$;
