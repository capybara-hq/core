-- Run in one transaction as the database bootstrap administrator, before capybara migrate.
SET LOCAL search_path TO pg_catalog;
SELECT pg_advisory_xact_lock(hashtext('capybara-migrate:capybara'));

DO $roles$
DECLARE
  identity record;
  legacy_role text := coalesce(nullif(current_setting('capybara.bootstrap_legacy_role', true), ''), 'capybara');
  provisioner_limit int := coalesce(
    nullif(current_setting('capybara.bootstrap_provisioner_connection_limit', true), '')::int, 16
  );
  -- The provisioner and split extension logins need PostgreSQL 16: from 16 on, CREATEROLE reaches
  -- only the roles the provisioner holds ADMIN on. On 15 it reaches every non-superuser role, the
  -- kernel's included. Owner and runtime logins (one login for extensions) work on 15.
  split_capable boolean := current_setting('server_version_num')::int >= 160000;
BEGIN
  IF NOT split_capable AND (
    coalesce(current_setting('capybara.bootstrap_provisioner_password', true), '') <> ''
    OR EXISTS (SELECT FROM pg_roles WHERE rolname = 'capybara_provisioner')
  ) THEN
    RAISE EXCEPTION 'capybara_provisioner and split extension logins need PostgreSQL 16 or newer (server is %); upgrade PostgreSQL or leave capybara.bootstrap_provisioner_password unset to prepare only the owner and runtime logins (Docker Compose: PostgreSQL 16 or newer; the bundled image is 17)',
      current_setting('server_version');
  END IF;
  IF provisioner_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'capybara.bootstrap_provisioner_connection_limit must be between 1 and 1000';
  END IF;
  FOR identity IN SELECT * FROM (VALUES
    ('capybara_owner', current_setting('capybara.bootstrap_owner_password', true)),
    ('capybara_runtime', current_setting('capybara.bootstrap_runtime_password', true))
  ) AS roles(name, password)
  LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = identity.name) THEN
      IF coalesce(identity.password, '') = '' THEN
        RAISE EXCEPTION 'Missing bootstrap password for %', identity.name;
      END IF;
      EXECUTE format(
        'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS',
        identity.name
      );
      BEGIN
        EXECUTE format('ALTER ROLE %I PASSWORD %L', identity.name, identity.password);
      EXCEPTION WHEN query_canceled OR assert_failure OR OTHERS THEN
        -- The failing SQL statement can contain the cleartext password.
        RAISE EXCEPTION 'Could not set bootstrap password for %', identity.name USING ERRCODE = SQLSTATE;
      END;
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

  -- The provisioner may create roles. Those get no CONNECT through PUBLIC, only explicit grants.
  IF split_capable AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'capybara_provisioner') THEN
    IF coalesce(current_setting('capybara.bootstrap_provisioner_password', true), '') = '' THEN
      RAISE EXCEPTION 'Missing bootstrap password for %', 'capybara_provisioner';
    END IF;
    EXECUTE format(
      'CREATE ROLE capybara_provisioner LOGIN NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT %s',
      provisioner_limit
    );
    BEGIN
      EXECUTE format(
        'ALTER ROLE capybara_provisioner PASSWORD %L',
        current_setting('capybara.bootstrap_provisioner_password', true)
      );
    EXCEPTION WHEN query_canceled OR assert_failure OR OTHERS THEN
      -- The failing SQL statement can contain the cleartext password.
      RAISE EXCEPTION 'Could not set bootstrap password for %', 'capybara_provisioner' USING ERRCODE = SQLSTATE;
    END;
  END IF;

  EXECUTE format('REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT, CREATE, TEMPORARY ON DATABASE %I TO capybara_owner', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO capybara_runtime', current_database());
  IF split_capable THEN
    EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO capybara_provisioner', current_database());
    -- The provisioner grants CONNECT to each login it creates, and revokes it as the grantor on
    -- purge. temp_file_limit, a role default of every login, is a superuser-only parameter.
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO capybara_provisioner WITH GRANT OPTION', current_database());
    -- Dynamic, so PostgreSQL 14 (no GRANT ON PARAMETER) reaches the version check above.
    EXECUTE 'GRANT SET ON PARAMETER temp_file_limit TO capybara_provisioner';
    -- Nothing an extension creates in its schema can capture a provisioner call.
    ALTER ROLE capybara_provisioner SET search_path TO pg_catalog, pg_temp;
  END IF;
  -- The previous application login relied on PUBLIC's CONNECT. Dedicated extension logins get
  -- none here: a login the provisioner administers has its CONNECT from the provisioner (a grant
  -- by another role would block its purge and its reconcile refuses it), and a login it does not
  -- administer is either a file-era login of an older release, which already holds the operator's
  -- explicit grant until the conversion replaces it, or an orphan that must not be reopened.
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = legacy_role) THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), legacy_role);
  END IF;

  IF has_database_privilege('capybara_runtime', current_database(), 'CREATE,TEMPORARY') THEN
    RAISE EXCEPTION 'The kernel runtime must not have database CREATE or TEMPORARY';
  END IF;
END
$roles$;

ALTER ROLE capybara_owner SET search_path TO capybara, public;
ALTER ROLE capybara_runtime SET search_path TO capybara, public;

REVOKE CREATE ON SCHEMA public FROM PUBLIC, capybara_runtime;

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

-- Require an extension member for each independent object in public that extension logins
-- reach through PUBLIC. Internal objects, such as the array type generated for vector, follow
-- their owning object's catalog dependency.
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
              WHEN 'S' THEN has_sequence_privilege('public', namespace.objid, 'USAGE,SELECT,UPDATE')
              ELSE has_table_privilege('public', namespace.objid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_any_column_privilege('public', namespace.objid, 'SELECT,INSERT,UPDATE,REFERENCES')
            END
          WHEN 'pg_proc'::regclass THEN has_function_privilege('public', namespace.objid, 'EXECUTE')
          WHEN 'pg_type'::regclass THEN has_type_privilege('public', namespace.objid, 'USAGE')
          WHEN 'pg_operator'::regclass THEN has_function_privilege(
            'public', (SELECT oprcode::oid FROM pg_operator WHERE oid = namespace.objid), 'EXECUTE'
          )
          ELSE true
        END
      )
    );
  IF unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected public objects for extension logins: %', unexpected;
  END IF;
  IF has_schema_privilege('public', 'public', 'CREATE')
    OR has_schema_privilege('capybara_runtime', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'Serving logins must not have CREATE on public';
  END IF;
END
$inventory$;

CREATE SCHEMA IF NOT EXISTS capybara AUTHORIZATION capybara_owner;
-- Validate independently named objects before changing ownership. Table row types, generated
-- arrays, indexes and other attached objects follow their parent's ownership.
DO $core_inventory$
DECLARE
  legacy_role text := coalesce(nullif(current_setting('capybara.bootstrap_legacy_role', true), ''), 'capybara');
  core_schema oid := 'capybara'::regnamespace;
  unexpected text;
BEGIN
  WITH objects(classid, objid) AS (
    SELECT 'pg_class'::regclass::oid, oid FROM pg_class
      WHERE relnamespace = core_schema AND relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    UNION
    SELECT 'pg_proc'::regclass::oid, oid FROM pg_proc WHERE pronamespace = core_schema
    UNION
    SELECT d.classid, d.objid FROM pg_depend d
      WHERE d.refclassid = 'pg_namespace'::regclass AND d.refobjid = core_schema
        AND d.objsubid = 0 AND d.deptype = 'n'
        AND d.classid <> 'pg_extension'::regclass
    UNION
    SELECT 'pg_namespace'::regclass::oid, core_schema
  ), identified AS (
    SELECT object.type, object.identity, member.extension_oid IS NOT NULL AS extension_member,
      coalesce(c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f'), false) OR p.oid IS NOT NULL OR n.oid IS NOT NULL AS transferable,
      pg_get_userbyid(coalesce(c.relowner, p.proowner, n.nspowner, t.typowner,
        coll.collowner, conv.conowner, op.oprowner, opc.opcowner, opf.opfowner,
        cfg.cfgowner, dict.dictowner, stats.stxowner)) AS owner
    FROM objects o
    CROSS JOIN LATERAL pg_identify_object(o.classid, o.objid, 0) object
    LEFT JOIN LATERAL (
      SELECT e.oid AS extension_oid FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
        WHERE d.classid = o.classid AND d.objid = o.objid AND d.objsubid = 0
          AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
    ) member ON true
    LEFT JOIN pg_class c ON o.classid = 'pg_class'::regclass AND c.oid = o.objid
    LEFT JOIN pg_proc p ON o.classid = 'pg_proc'::regclass AND p.oid = o.objid
    LEFT JOIN pg_namespace n ON o.classid = 'pg_namespace'::regclass AND n.oid = o.objid
    LEFT JOIN pg_type t ON o.classid = 'pg_type'::regclass AND t.oid = o.objid
    LEFT JOIN pg_collation coll ON o.classid = 'pg_collation'::regclass AND coll.oid = o.objid
    LEFT JOIN pg_conversion conv ON o.classid = 'pg_conversion'::regclass AND conv.oid = o.objid
    LEFT JOIN pg_operator op ON o.classid = 'pg_operator'::regclass AND op.oid = o.objid
    LEFT JOIN pg_opclass opc ON o.classid = 'pg_opclass'::regclass AND opc.oid = o.objid
    LEFT JOIN pg_opfamily opf ON o.classid = 'pg_opfamily'::regclass AND opf.oid = o.objid
    LEFT JOIN pg_ts_config cfg ON o.classid = 'pg_ts_config'::regclass AND cfg.oid = o.objid
    LEFT JOIN pg_ts_dict dict ON o.classid = 'pg_ts_dict'::regclass AND dict.oid = o.objid
    LEFT JOIN pg_statistic_ext stats ON o.classid = 'pg_statistic_ext'::regclass AND stats.oid = o.objid
  )
  SELECT string_agg(format('%s %s (%s)', type, identity, concat_ws('; ',
    CASE WHEN transferable IS NOT TRUE AND NOT extension_member THEN 'unsupported kind' END,
    CASE WHEN owner NOT IN (legacy_role, 'capybara_owner') THEN format('unexpected owner %I', owner) END
  )), ', ' ORDER BY identity) INTO unexpected
  FROM identified
  WHERE (transferable IS NOT TRUE AND NOT extension_member)
    OR owner NOT IN (legacy_role, 'capybara_owner');
  IF unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected capybara objects: %', unexpected;
  END IF;
END
$core_inventory$;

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
    END, n.nspname, c.relname) AS target, 'pg_class'::regclass AS classid, c.oid
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'capybara' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      AND c.relowner <> 'capybara_owner'::regrole
      AND NOT (c.relkind = 'S' AND EXISTS (
        SELECT FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
          AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
      ))
    UNION ALL
    SELECT format('ROUTINE %I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)),
      'pg_proc'::regclass, p.oid
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'capybara' AND p.proowner <> 'capybara_owner'::regrole
  LOOP
    IF NOT EXISTS (
      SELECT FROM pg_depend d
      WHERE d.classid = object.classid AND d.objid = object.oid AND d.objsubid = 0
        AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
    ) THEN
      EXECUTE format('ALTER %s OWNER TO capybara_owner', object.target);
    END IF;
  END LOOP;
END
$ownership$;

-- Provision the journal before default DML grants take effect. The migrator also creates it
-- on a standalone database. Serving processes only need to read it.
CREATE TABLE IF NOT EXISTS capybara._migrations (
  name text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE capybara._migrations OWNER TO capybara_owner;
-- The persisted database mode, as migration 0240 defines it. Only the one-shot conversion
-- writes it, so it is provisioned here too and runtime gets SELECT only.
CREATE TABLE IF NOT EXISTS capybara.database_mode (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  mode text NOT NULL CHECK (mode IN ('single', 'split')),
  changed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE capybara.database_mode OWNER TO capybara_owner;


REVOKE ALL ON SCHEMA capybara FROM PUBLIC, capybara_runtime;
REVOKE ALL ON ALL TABLES IN SCHEMA capybara FROM PUBLIC, capybara_runtime;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA capybara FROM PUBLIC, capybara_runtime;
REVOKE ALL ON ALL ROUTINES IN SCHEMA capybara FROM PUBLIC, capybara_runtime;
DO $provisioner_revoke$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'capybara_provisioner') THEN
    REVOKE ALL ON SCHEMA capybara FROM capybara_provisioner;
    REVOKE ALL ON ALL TABLES IN SCHEMA capybara FROM capybara_provisioner;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA capybara FROM capybara_provisioner;
    REVOKE ALL ON ALL ROUTINES IN SCHEMA capybara FROM capybara_provisioner;
  END IF;
END
$provisioner_revoke$;

GRANT USAGE ON SCHEMA capybara TO capybara_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA capybara TO capybara_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA capybara TO capybara_runtime;
GRANT EXECUTE ON ALL ROUTINES IN SCHEMA capybara TO capybara_runtime;
REVOKE ALL ON capybara._migrations FROM capybara_runtime;
REVOKE ALL (name, checksum, applied_at) ON capybara._migrations
  FROM PUBLIC, capybara_runtime;
GRANT SELECT ON capybara._migrations TO capybara_runtime;
REVOKE ALL ON capybara.database_mode FROM capybara_runtime;
GRANT SELECT ON capybara.database_mode TO capybara_runtime;

-- PostgreSQL grants EXECUTE on new routines to PUBLIC by default. That default is global for
-- the creating role, so revoke it globally before granting runtime execution in capybara.
ALTER DEFAULT PRIVILEGES FOR ROLE capybara_owner REVOKE EXECUTE ON ROUTINES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE capybara_owner IN SCHEMA capybara
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO capybara_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE capybara_owner IN SCHEMA capybara
  GRANT USAGE ON SEQUENCES TO capybara_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE capybara_owner IN SCHEMA capybara
  GRANT EXECUTE ON ROUTINES TO capybara_runtime;

-- Runtime gets nothing in plugin schemas, except what the effect relay needs in split mode: the
-- runtime login relays the effects an extension hands off through the handoff table the
-- provisioner owns (USAGE on its schema, SELECT, DELETE and UPDATE of the delivery columns on that
-- table). Those grants stay, so a rerun never strands the owed rows of an extension, a disabled
-- one included, until its next reconcile.
DO $plugins$
DECLARE
  provisioner oid := to_regrole('capybara_provisioner');
  plugin_schema record;
  relation record;
BEGIN
  FOR plugin_schema IN
    SELECT n.oid, n.nspname AS name, EXISTS (
      SELECT FROM pg_class c
      WHERE c.relnamespace = n.oid AND c.relname = '_capybara_effect_handoff' AND c.relkind = 'r'
        AND c.relowner = provisioner
    ) AS relayed
    FROM pg_namespace n WHERE n.nspname LIKE 'plugin\_%'
  LOOP
    IF plugin_schema.relayed THEN
      EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', plugin_schema.name);
      EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM capybara_runtime', plugin_schema.name);
    ELSE
      EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC, capybara_runtime', plugin_schema.name);
    END IF;
    FOR relation IN
      SELECT c.oid::regclass AS name,
        c.relname = '_capybara_effect_handoff' AND c.relkind = 'r' AND c.relowner = provisioner
          AS handoff
      FROM pg_class c
      WHERE c.relnamespace = plugin_schema.oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    LOOP
      IF relation.handoff THEN
        EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', relation.name);
      ELSE
        EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC, capybara_runtime', relation.name);
      END IF;
    END LOOP;
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC, capybara_runtime', plugin_schema.name);
    EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA %I FROM PUBLIC, capybara_runtime', plugin_schema.name);
    IF has_schema_privilege('capybara_runtime', plugin_schema.oid, 'CREATE')
      OR (NOT plugin_schema.relayed AND has_schema_privilege('capybara_runtime', plugin_schema.oid, 'USAGE')) THEN
      RAISE EXCEPTION 'The runtime login has access to extension schema %', plugin_schema.name;
    END IF;
  END LOOP;
END
$plugins$;

-- The provisioner's own validator, on PostgreSQL 16 or newer. The one above for the other roles
-- rejects CREATEROLE and any membership; the provisioner needs CREATEROLE and holds memberships
-- in the logins it administers.
DO $provisioner$
DECLARE
  provisioner oid := to_regrole('capybara_provisioner');
  bound int := coalesce(
    nullif(current_setting('capybara.bootstrap_provisioner_connection_limit', true), '')::int, 16
  );
  connlimit int;
  unexpected text;
BEGIN
  IF current_setting('server_version_num')::int < 160000 THEN
    RETURN;
  END IF;
  IF EXISTS (
    SELECT FROM pg_roles r WHERE r.oid = provisioner AND (
      NOT r.rolcanlogin OR NOT r.rolcreaterole OR
      r.rolsuper OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls OR r.rolinherit
    )
  ) THEN
    RAISE EXCEPTION 'Unexpected attributes for capybara_provisioner';
  END IF;
  -- Validated like the other attributes, not re-asserted.
  SELECT rolconnlimit INTO connlimit FROM pg_roles WHERE oid = provisioner;
  IF connlimit NOT BETWEEN 1 AND bound THEN
    RAISE EXCEPTION 'capybara_provisioner has connection limit % (rolconnlimit), expected 1 to % (capybara.bootstrap_provisioner_connection_limit)',
      connlimit, bound;
  END IF;

  -- Member only of restricted, marked dedicated extension logins, never inheriting their
  -- privileges, and grantor only of memberships in those logins.
  SELECT string_agg(DISTINCT pg_get_userbyid(m.roleid), ', ') INTO unexpected
  FROM pg_auth_members m
  JOIN pg_roles target ON target.oid = m.roleid
  WHERE (m.member = provisioner OR m.grantor = provisioner) AND (
    target.rolname !~ '^cap_ext_[0-9a-f]{40}$'
    OR target.rolsuper OR target.rolcreaterole OR target.rolcreatedb OR target.rolreplication
    OR target.rolbypassrls
    OR NOT coalesce(starts_with(shobj_description(target.oid, 'pg_authid'),
      'Capybara extension login for '), false)
    OR (m.member = provisioner AND m.inherit_option)
  );
  IF unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected memberships for capybara_provisioner: %', unexpected;
  END IF;
  -- No other role acts as the provisioner or inherits its privileges. A non-superuser bootstrap
  -- administrator keeps the ADMIN-only membership PostgreSQL grants to the creator of a role.
  SELECT string_agg(DISTINCT pg_get_userbyid(m.member), ', ') INTO unexpected
  FROM pg_auth_members m
  WHERE m.roleid = provisioner AND (m.inherit_option OR m.set_option);
  IF unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected members of capybara_provisioner: %', unexpected;
  END IF;

  -- It owns nothing but the handoff tables of extension schemas, and nothing in another database.
  SELECT string_agg(DISTINCT format('objects in database %s', db.datname), ', ') INTO unexpected
  FROM pg_shdepend d JOIN pg_database db ON db.oid = d.dbid
  WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = provisioner AND d.deptype = 'o'
    AND d.dbid <> 0 AND db.datname <> current_database();
  IF unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected objects owned by capybara_provisioner: %', unexpected;
  END IF;
  SELECT string_agg(pg_describe_object(d.classid, d.objid, d.objsubid), ', ') INTO unexpected
  FROM pg_shdepend d
  LEFT JOIN pg_class c ON d.classid = 'pg_class'::regclass AND c.oid = d.objid
  LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = provisioner AND d.deptype = 'o'
    AND (d.dbid = 0 OR d.dbid = (SELECT oid FROM pg_database WHERE datname = current_database()))
    AND NOT (
      c.relkind IS NOT DISTINCT FROM 'r' AND c.relname = '_capybara_effect_handoff'
      AND n.nspname LIKE 'plugin\_%'
    );
  IF unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected objects owned by capybara_provisioner: %', unexpected;
  END IF;

  IF has_schema_privilege(provisioner, 'capybara', 'USAGE')
    OR has_schema_privilege(provisioner, 'capybara', 'CREATE')
    OR EXISTS (
      SELECT FROM pg_class c
      WHERE c.relnamespace = 'capybara'::regnamespace AND CASE
        WHEN c.relkind = 'S' THEN has_sequence_privilege(provisioner, c.oid, 'USAGE,SELECT,UPDATE')
        WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
          has_table_privilege(provisioner, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege(provisioner, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
        ELSE false
      END
    )
    OR EXISTS (
      SELECT FROM pg_proc p
      WHERE p.pronamespace = 'capybara'::regnamespace
        AND has_function_privilege(provisioner, p.oid, 'EXECUTE')
    ) THEN
    RAISE EXCEPTION 'capybara_provisioner must have no privileges on the capybara schema';
  END IF;

  IF NOT has_database_privilege(provisioner, current_database(), 'CONNECT WITH GRANT OPTION')
    OR NOT has_database_privilege(provisioner, current_database(), 'CREATE')
    OR NOT has_parameter_privilege(provisioner, 'temp_file_limit', 'SET') THEN
    RAISE EXCEPTION 'capybara_provisioner needs CONNECT (with grant option) and CREATE on the database and SET on temp_file_limit';
  END IF;
  IF EXISTS (
    SELECT FROM pg_database d
    CROSS JOIN LATERAL aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) acl
    WHERE d.datname = current_database() AND acl.grantee = 0 AND acl.privilege_type = 'CONNECT'
  ) THEN
    RAISE EXCEPTION 'PUBLIC must not have CONNECT on the database';
  END IF;
END
$provisioner$;

-- Split roles also need every other database of the cluster closed to PUBLIC: extension logins
-- are cluster-wide roles, and the kernel's split-mode preflight refuses to start while any
-- database that accepts connections still grants CONNECT to PUBLIC. This script closes only the
-- Capybara database; the others belong to their administrators, so it names them here.
DO $cluster$
DECLARE
  target name;
BEGIN
  FOR target IN
    SELECT d.datname FROM pg_database d
    WHERE NOT d.datistemplate AND d.datallowconn AND d.datname <> current_database()
      AND EXISTS (
        SELECT FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) acl
        WHERE acl.grantee = 0 AND acl.privilege_type = 'CONNECT'
      )
    ORDER BY d.datname
  LOOP
    RAISE WARNING 'Database % still grants CONNECT to PUBLIC; split roles refuse to start until its administrator grants CONNECT to the roles that use it and runs: REVOKE CONNECT ON DATABASE % FROM PUBLIC;',
      quote_ident(target), quote_ident(target);
  END LOOP;
END
$cluster$;
