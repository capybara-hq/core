# [CONVERSION RELEASE] runbook: move a split-role deployment to provisioned extension logins

This runbook upgrades a Compose deployment that already runs split database roles with
**operator-made extension logins and password files** (`db.extensionsUrl` plus
`db.extensionCredentialsDir`, the releases before the conversion release) to the conversion
release, where the kernel provisions every extension login itself through `capybara_provisioner`
and keeps the passwords sealed in PostgreSQL. It covers the bundled-Compose topology and prod's
(an external PostgreSQL container, see "Topology"). Prod: PostgreSQL 17, 27 file-based `cap_ext_*`
logins, Compose at `/opt/capybara`.

Background: [provisioning spec](../../superpowers/specs/2026-12-05-extension-login-provisioning-design.md),
"Conversion: single login to split mode, including prod"; the deploy guide's
[split roles section](../README.md#prepare-separate-postgresql-logins) and
[conversion steps](../README.md#convert-a-deployment-to-split-roles).

## Placeholders and topology

Replace the placeholders; never paste real passwords into a shell history, a command line or a
ticket.

| Placeholder | Meaning | Bundled Compose | Prod |
|---|---|---|---|
| `<dir>` | the Compose directory | | `/opt/capybara` |
| `<db>` | the Capybara database | `capybara` | `capybara` |
| `<admin>` | the bootstrap administrator: the cluster's superuser | the image's `POSTGRES_USER` | `postgres` |
| `<owner>` | the Capybara database's owner (recorded in step 1.5) | | `capybara` |
| `<legacy>` | the previous application login (`capybara.bootstrap_legacy_role`) | `capybara` | `capybara` (not a superuser) |
| `<pghost>` | the PostgreSQL host name the kernel containers use | `postgres` | `pgvector` |
| `<network>` | a Docker network that reaches `<pghost>` | `<project>_default` | `meta1` (external) |
| `<pgimage>` | the image (ID) the PostgreSQL container runs, for one-off `psql` probes | `docker inspect -f '{{.Image}}' "$(docker compose ps -q postgres)"` | `docker inspect -f '{{.Image}}' pgvector` |
| `<version>` | the conversion release | | |
| `<release>` | a directory holding the new release's `compose.yaml` and `db-roles.sql` (both from `docker/` at the release tag) | | |
| `<credentials-dir>` | the host directory mounted as `db.extensionCredentialsDir` | | |
| `<backup>` | this run's backup directory, outside `<dir>`'s mounts | | `/opt/capybara/backups/<date>-conversion` |

Define once, in the shell you run the steps from, how to reach the PostgreSQL tools as `<admin>`:

```sh
# bundled Compose (the postgres service):
pgx() { docker compose exec -T postgres "$@"; }
# prod (the external container pgvector):
pgx() { docker exec -i pgvector "$@"; }
```

Run the shell steps in `bash` (they use bash parameter expansion). Every `psql` below runs as
`pgx psql -X -U <admin> -d <db> -v ON_ERROR_STOP=1` unless a step says otherwise. The numbered sections are the steps, in order ("step 3" is section 3).

**Secrets.** Never type a password on a command line. Read one into the environment without
echoing it, use it, and unset it:

```sh
read -rs SECRET && export SECRET        # type or paste, then Enter; nothing is shown
# ... a command that passes it on with -e SECRET or reads $SECRET ...
unset SECRET
```

Values that are already in `<dir>/.env` are read from there instead
(`"$(grep -m1 '^NAME=' <dir>/.env | cut -d= -f2-)"`).

## 0. Topology check (prod: confirm before anything else)

Prod differs from the bundled Compose file: PostgreSQL is the external container `pgvector` on the
external Docker network `meta1`; its superuser is `postgres`; the bundled `postgres` and `valkey`
services sit in the profile `unused` (`compose.override.yaml`); the kernel services join `meta1`;
Redis is the container `redis` on `meta1` and the kernel uses its database 5 (with a password);
`archery-redis` is unrelated and stays untouched; `init` runs as
`docker compose run --rm --no-deps init`. Confirm each fact and stop if one differs:

```sh
cd <dir>
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Networks}}' | grep -E 'pgvector|redis'
docker network inspect meta1 --format '{{range .Containers}}{{.Name}} {{end}}'
docker compose config --format json | jq -r '.services | to_entries[]
  | "\(.key)\tprofiles=\(.value.profiles // [] | join(","))\tnetworks=\(.value.networks // {} | keys | join(","))"'
docker compose config --format json | jq -r '.services.api.environment.CAPYBARA_REDIS__URL
  | capture("/(?<db>[0-9]+)$").db'                     # the kernel's Redis database: 5
docker compose config --format json | jq -r '.services.api.environment.CAPYBARA_DB__URL
  | capture("^postgres(ql)?://(?<u>[^:@/]+)").u'       # the serving login: capybara_runtime
```

```sql
-- as postgres on capybara
SELECT current_user, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
  current_setting('server_version') AS version;                   -- postgres, true, 17.x
SELECT datname, pg_get_userbyid(datdba) AS owner, datacl FROM pg_database
WHERE NOT datistemplate ORDER BY 1;     -- postgres, argus, capybara; capybara owned by capybara
SELECT rolname, rolsuper, rolcanlogin FROM pg_roles
WHERE rolname IN ('capybara', 'capybara_owner', 'capybara_runtime', 'capybara_extensions',
  'capybara_provisioner') ORDER BY 1;
-- expected: capybara (LOGIN, not a superuser), capybara_extensions (present, not a superuser),
-- capybara_owner and capybara_runtime (LOGIN, not superusers); capybara_provisioner absent
```

## What changes, in one paragraph

Prod's database has **no `capybara.database_mode` marker yet** (the releases before this one did
not have it; the table arrives with this release's migrations and starts as `single`). That is why
the first `init` of the new release, with the bootstrap administrator URL, runs the conversion. Once
it has written `split`, every later `init` converts nothing, even with the URL still set.

The conversion runs under the schema migration lock and in one transaction. It adopts each existing
`cap_ext_<40 hex>` role whose comment reads `Capybara extension login for <db>/<extension>`, grants
it to `capybara_provisioner` (`WITH ADMIN TRUE, INHERIT FALSE, SET TRUE`), revokes other roles'
memberships in it and every database privilege another role granted it (the provisioner grants
`CONNECT` itself), keeps each plugin schema with its login, hands each `_capybara_effect_handoff`
table to `capybara_provisioner` (owed rows kept), writes one `capybara.extension_db_logins` row per
extension with an owed reconcile, and records `capybara.database_mode = split`. `init` then
reconciles every active login, one at a time: each gets a fresh kernel-generated password, sealed
with the master key. **From that moment the password files no longer work.** Password files are
never read.

## 1. Preconditions and backups

1. The new release is published (images `<version>`). Fetch `docker/compose.yaml` and
   `docker/db-roles.sql` of its release tag into `<release>` (prod: through the host proxy if
   needed). Read its release notes. Nothing in `<dir>` changes before step 3.
2. PostgreSQL is 16 or newer (prod: 17), as step 0 showed.
3. The master key (`CAPYBARA_MASTER_KEY`) stays the same through the upgrade: the new passwords are
   sealed with it. If a master key rotation is planned, do it in another window.
4. The provisioner password is generated straight into `<dir>/.env` in step 3, never shown.

5. **The cluster rule.** Extension logins are cluster-wide roles, so every database of the cluster
   must refuse `CONNECT` to PUBLIC; the new release refuses to migrate or start otherwise. List the
   databases that still admit PUBLIC, with who granted it:

   ```sql
   SELECT d.datname, pg_get_userbyid(a.grantor) AS grantor, a.grantor = d.datdba AS by_owner
   FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
   WHERE NOT d.datistemplate AND d.datallowconn AND a.grantee = 0 AND a.privilege_type = 'CONNECT'
   ORDER BY 1;
   ```

   On prod the cluster holds `postgres`, `argus` (another team's) and `capybara`. `postgres` and
   `argus` are already closed; confirm both. The expected answer is `capybara` only (`=c/capybara`,
   by its owner), which `db-roles.sql` closes in step 4. For any other database listed, its owner
   grants `CONNECT` to the roles that use it, then revokes PUBLIC's (as the grantor shown; a
   superuser revokes as the owner):

   ```sql
   GRANT CONNECT ON DATABASE "<other>" TO "<role that uses it>";
   REVOKE CONNECT ON DATABASE "<other>" FROM PUBLIC;
   -- a grant by another role than the owner: SET ROLE "<grantor>"; REVOKE ...; RESET ROLE;
   ```

   `pg_hba.conf` rules are extra hardening; they do not satisfy the check, which reads the ACL.
   Record the Capybara database's owner, encoding, locale, ACL and settings before the change
   (keep the output: a rollback in step 12 recreates the database with them):

   ```sql
   SELECT pg_get_userbyid(datdba) AS owner, pg_encoding_to_char(encoding) AS encoding,
     datlocprovider, datcollate, datctype, datacl
   FROM pg_database WHERE datname = current_database();  -- prod: capybara, ..., {=c/capybara,...}
   -- settings of the database (rolname empty) and of roles in it
   SELECT r.rolname, s.setconfig FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid = s.setrole
   WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database());
   ```

6. Inventory, for comparison after the conversion:

   ```sql
   -- the file-era logins of this database (prod: 27)
   SELECT r.rolname, r.rolcanlogin,
     substring(shobj_description(r.oid, 'pg_authid') from '/(.*)$') AS extension
   FROM pg_roles r
   WHERE r.rolname ~ '^cap_ext_[0-9a-f]{40}$'
     AND starts_with(shobj_description(r.oid, 'pg_authid'),
       'Capybara extension login for ' || current_database() || '/')
   ORDER BY extension;

   -- file-era logins WITHOUT an explicit CONNECT (they relied on PUBLIC's). Expected: no rows.
   SELECT r.rolname FROM pg_roles r
   WHERE r.rolname ~ '^cap_ext_[0-9a-f]{40}$'
     AND starts_with(shobj_description(r.oid, 'pg_authid'),
       'Capybara extension login for ' || current_database() || '/')
     AND NOT EXISTS (SELECT FROM pg_database d, aclexplode(d.datacl) a
       WHERE d.datname = current_database() AND a.grantee = r.oid AND a.privilege_type = 'CONNECT');

   -- the extensions the conversion will know: installs (bootstrap included) and earlier names
   SELECT name, desired_state FROM capybara.extension_installs
   UNION ALL SELECT name, 'name owner' FROM capybara.extension_name_owners
     WHERE name NOT IN (SELECT name FROM capybara.extension_installs)
   ORDER BY 1;

   -- ORPHANS: file-era logins no known extension maps to. The conversion does not adopt them;
   -- step 5 closes them. Expected: no rows (prod also declares no extension in its config).
   SELECT r.rolname, substring(shobj_description(r.oid, 'pg_authid') from '/(.*)$') AS extension
   FROM pg_roles r
   WHERE r.rolname ~ '^cap_ext_[0-9a-f]{40}$'
     AND starts_with(shobj_description(r.oid, 'pg_authid'),
       'Capybara extension login for ' || current_database() || '/')
     AND substring(shobj_description(r.oid, 'pg_authid') from '/(.*)$') NOT IN (
       SELECT name FROM capybara.extension_installs
       UNION SELECT name FROM capybara.extension_name_owners);

   -- the login each known extension will get; a role of that name with another comment stops
   -- the conversion (role "... its comment does not mark it")
   SELECT n.name, l.login, r.rolname IS NOT NULL AS exists,
     shobj_description(r.oid, 'pg_authid') AS comment
   FROM (SELECT name FROM capybara.extension_installs
         UNION SELECT name FROM capybara.extension_name_owners) n
   CROSS JOIN LATERAL (SELECT 'cap_ext_' || left(encode(sha256(
     convert_to(current_database(), 'UTF8') || '\x00'::bytea || convert_to(n.name, 'UTF8')),
     'hex'), 40) AS login) l
   LEFT JOIN pg_roles r ON r.rolname = l.login
   ORDER BY 1;

   -- the old shared extension login (prod: exists, not a superuser): step 5 removes it. It must
   -- own nothing (expected: no rows; if there are rows, stop and decide about those objects first)
   SELECT rolname, rolsuper, rolcanlogin FROM pg_roles WHERE rolname = 'capybara_extensions';
   SELECT d.datname, s.classid::regclass AS catalog, s.objid
   FROM pg_shdepend s LEFT JOIN pg_database d ON d.oid = s.dbid
   WHERE s.refobjid = to_regrole('capybara_extensions') AND s.deptype = 'o';

   -- owed handoff rows per extension (should drain to zero after step 10)
   SELECT n.nspname, (xpath('/row/c/text()', query_to_xml(
     format('SELECT count(*) AS c FROM %I._capybara_effect_handoff', n.nspname),
     false, true, '')))[1]::text::int AS owed
   FROM pg_namespace n JOIN pg_class c ON c.relnamespace = n.oid
   WHERE c.relname = '_capybara_effect_handoff' AND n.nspname LIKE 'plugin\_%'
   ORDER BY 1;
   ```

   A file-era login without an explicit `CONNECT` would be locked out on a rollback before step 7
   (step 4 revokes PUBLIC's). Grant it one now, as `<admin>`: `GRANT CONNECT ON DATABASE <db> TO
   <login>;` The conversion replaces it with the provisioner's grant.

7. Backups. Take a safety dump now; the consistent one follows in step 2, once the writers stopped:

   ```sh
   install -d -m 0700 <backup>
   pgx pg_dump -U <admin> -d <db> -Fc > <backup>/pre-window.dump
   cp -a <credentials-dir> <backup>/credentials             # only the old release can use them
   ```

   `pg_dump` does not contain roles or their passwords. The copied credentials directory is what
   makes a rollback to the old release possible (step 12). The Compose files are copied in step 3.

8. Pull the new images now, outside the downtime (step 3 pulls again, which is then a no-op):

   ```sh
   for image in capybara-api capybara-worker capybara-gateway capybara-web; do
     docker pull "ghcr.io/capybara-hq/$image:<version>"     # or the deployment's image prefix
   done
   ```

## 2. Stop the writers

Old-release replicas read the password files and would keep connecting as the old logins, so
stop every kernel role before anything changes. `web` may keep running (it shows errors while the
API is down).

```sh
cd <dir>
docker compose stop api worker gateway        # stop_grace_period is 40 s
docker compose ps                             # api, worker and gateway: exited
```

Check that no Capybara or extension session is left before the dump (expect no rows; end a
leftover with `SELECT pg_terminate_backend(<pid>)`, a monitoring or watchdog session included):

```sql
SELECT pid, usename, application_name, state FROM pg_stat_activity
WHERE datname = current_database() AND (usename ~ '^cap_ext_'
  OR usename IN ('capybara', 'capybara_runtime', 'capybara_owner', 'capybara_extensions'));
```

Then the consistent dump:

```sh
pgx pg_dump -U <admin> -d <db> -Fc > <backup>/window.dump
```

## 3. Install the release's files and images

The old `compose.yaml` passes the old role variables to its `db-roles` service, so install the new
files before step 4. Keep the old ones for the rollback:

```sh
cd <dir>
install -d -m 0700 <backup>/compose
cp -a compose.yaml compose.override.yaml db-roles.sql .env <backup>/compose/   # what exists of these
cp <release>/compose.yaml <release>/db-roles.sql <dir>/
```

In `<dir>/.env` (root-owned, mode `0600`): set `CAPYBARA_VERSION=<version>` (or remove a pin so
the new compose default applies). Generate the provisioner password straight into it, without
showing it (hexadecimal, like the other role passwords), and derive its URL for step 6:

```sh
cd <dir>
grep -q '^CAPYBARA_DB_PROVISIONER_PASSWORD=' .env ||
  printf 'CAPYBARA_DB_PROVISIONER_PASSWORD=%s\n' "$(openssl rand -hex 32)" >> .env
grep -q '^CAPYBARA_DB__PROVISIONER_URL=' .env ||
  printf 'CAPYBARA_DB__PROVISIONER_URL=postgres://capybara_provisioner:%s@<pghost>:5432/<db>\n' \
    "$(grep -m1 '^CAPYBARA_DB_PROVISIONER_PASSWORD=' .env | cut -d= -f2-)" >> .env
```

Then:

```sh
docker compose config --quiet          # validates without printing secrets
docker compose pull                    # the <version> images
```

## 4. Run the new `db-roles.sql` with the provisioner password

It is idempotent: existing roles keep their passwords. It creates `capybara_provisioner` (`LOGIN
CREATEROLE NOINHERIT`, `CONNECT` with grant option and `CREATE` on `<db>`, `SET` on
`temp_file_limit`), revokes `CONNECT` on `<db>` from PUBLIC and grants it explicitly to
`capybara_owner`, `capybara_runtime`, the provisioner and the previous application login
(`<legacy>`). It gives extension logins no `CONNECT`: the file-era ones hold their explicit grant
(step 1.6), which the conversion replaces with the provisioner's. It also takes the runtime login's
grants on plugin schemas away; the conversion and the reconcile give the relay its grants back.

First make sure the server does not log statement text: the preamble below carries the
provisioner password in a `set_config` call.

```sql
SHOW log_statement;                -- must be none or ddl (set_config is neither)
SHOW log_min_duration_statement;   -- must be -1, or high enough that the run cannot reach it
SELECT r.rolname, s.setconfig FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid = s.setrole
WHERE s.setconfig::text ~ 'log_';  -- no override for <admin> or for <db> (rolname empty)
```

If statements are logged (`all` or `mod`, or a low duration threshold), turn it off for that
session only: add `SET log_statement = 'none'; SET log_min_duration_statement = -1;` as the first
lines of the preamble (allowed for a superuser), or run step 4 when the setting is off server-wide.
`db-roles.sql` turns a failed `ALTER ROLE … PASSWORD` into an error without the statement, but an
error raised elsewhere in the script while the preamble's values are set can still reach the
server log with its context whatever `log_statement` says: if step 4 fails, read the server log
for the run's time and, if a password shows, generate a new provisioner password (delete both
lines from `.env` and redo step 3's two commands) before retrying.

Bundled Compose (add the two `SET` lines to the service's preamble the same way if needed):

```sh
docker compose --profile db-roles run --rm db-roles
```

Prod (the `db-roles` service targets the bundled `postgres` service, which prod does not run):
feed the same file through `psql` with the settings the service passes. Owner and runtime
passwords are needed only when those roles do not exist yet (prod: they exist, leave them empty);
the connection limit is optional (empty: 16):

```sh
cd <dir>
export CAPYBARA_DB_PROVISIONER_PASSWORD="$(grep -m1 '^CAPYBARA_DB_PROVISIONER_PASSWORD=' .env | cut -d= -f2-)"
export CAPYBARA_DB_LEGACY_ROLE=capybara CAPYBARA_DB_OWNER_PASSWORD= CAPYBARA_DB_RUNTIME_PASSWORD= \
  CAPYBARA_DB_PROVISIONER_CONNECTION_LIMIT=
{
  cat <<'PSQL'
\getenv legacy_role CAPYBARA_DB_LEGACY_ROLE
\getenv owner_pw CAPYBARA_DB_OWNER_PASSWORD
\getenv runtime_pw CAPYBARA_DB_RUNTIME_PASSWORD
\getenv provisioner_pw CAPYBARA_DB_PROVISIONER_PASSWORD
\getenv provisioner_limit CAPYBARA_DB_PROVISIONER_CONNECTION_LIMIT
BEGIN;
SELECT pg_catalog.set_config('capybara.bootstrap_legacy_role', :'legacy_role', true) IS NOT NULL AS configured \gset
SELECT pg_catalog.set_config('capybara.bootstrap_owner_password', :'owner_pw', true) IS NOT NULL AS configured \gset
SELECT pg_catalog.set_config('capybara.bootstrap_runtime_password', :'runtime_pw', true) IS NOT NULL AS configured \gset
SELECT pg_catalog.set_config('capybara.bootstrap_provisioner_password', :'provisioner_pw', true) IS NOT NULL AS configured \gset
SELECT pg_catalog.set_config('capybara.bootstrap_provisioner_connection_limit', :'provisioner_limit', true) IS NOT NULL AS configured \gset
PSQL
  cat db-roles.sql
  printf '\nCOMMIT;\n'
} | docker exec -i -e CAPYBARA_DB_LEGACY_ROLE -e CAPYBARA_DB_OWNER_PASSWORD \
    -e CAPYBARA_DB_RUNTIME_PASSWORD -e CAPYBARA_DB_PROVISIONER_PASSWORD \
    -e CAPYBARA_DB_PROVISIONER_CONNECTION_LIMIT \
    pgvector psql -X -q -v ON_ERROR_STOP=1 -U postgres -d capybara
unset CAPYBARA_DB_PROVISIONER_PASSWORD
```

It must end without an error. A `WARNING: Database ... still grants CONNECT to PUBLIC` line names a
database step 1.5 missed: close it before step 7. Check the ACL afterwards: `=c/...` (PUBLIC) is
gone, and `capybara_provisioner=C*c/...` is there:

```sql
SELECT datacl FROM pg_database WHERE datname = current_database();
```

## 5. Close the old shared login and orphan logins (mandatory)

1. `capybara_extensions`, the shared extension login of the old release, keeps `LOGIN`, `CONNECT`
   and `CREATE` otherwise; nothing of the new release uses it. Skip this item when it does not
   exist (a deployment whose old `db.extensionsUrl` named `<legacy>` instead). Otherwise, only if
   the ownership query of step 1.6 returns no rows (re-run it now), as `<admin>`:

   ```sql
   REVOKE ALL ON DATABASE <db> FROM capybara_extensions;
   REVOKE USAGE ON SCHEMA public FROM capybara_extensions;
   DROP ROLE capybara_extensions;
   ```

   `DROP ROLE` refuses while any privilege or object remains and names it: revoke that named
   privilege and retry (never `DROP OWNED BY` here, it would drop objects). Then remove
   `CAPYBARA_DB_EXTENSIONS_PASSWORD` from `<dir>/.env`.

2. Orphan logins from step 1.6 (if any) stay usable otherwise. For each one, as `<admin>`:

   ```sql
   ALTER ROLE <orphan> NOLOGIN;
   SELECT pg_get_userbyid(a.grantor) AS grantor, a.privilege_type
   FROM pg_database d, aclexplode(d.datacl) a
   WHERE d.datname = current_database() AND a.grantee = '<orphan>'::regrole;
   REVOKE CONNECT ON DATABASE <db> FROM <orphan>;      -- a grant by another grantor:
   -- SET ROLE <grantor>; REVOKE CONNECT ON DATABASE <db> FROM <orphan>; RESET ROLE;
   ```

   Keep the role: it owns the extension's retained schema, and a later `DROP OWNED BY <orphan>`
   destroys that data. Decide about the data separately.

## 6. Config changes

Compose's `.env` only feeds interpolation in the Compose files: a variable reaches a service only
where a Compose file names it. So:

- `db.mode` for **every** kernel process and the provisioner URL for the worker, in
  `<dir>/compose.override.yaml`. **Merge** this into the existing override (prod's has the `unused`
  profiles and the `meta1` network; keep them, and keep its anchors and merge keys). Put
  `CAPYBARA_DB__MODE` wherever the override's shared kernel environment lives, but keep
  `CAPYBARA_DB__PROVISIONER_URL` out of any shared anchor, under the worker only, so `api` and
  `gateway` never get it:

  ```yaml
  services:
    init:
      environment:
        CAPYBARA_DB__MODE: split
    api:
      environment:
        CAPYBARA_DB__MODE: split
    gateway:
      environment:
        CAPYBARA_DB__MODE: split
    worker:
      environment:
        CAPYBARA_DB__MODE: split
        CAPYBARA_DB__PROVISIONER_URL: ${CAPYBARA_DB__PROVISIONER_URL:?set CAPYBARA_DB__PROVISIONER_URL in .env}
  ```

  If the deployment reads kernel config from a config file or Nacos (`CONFIG_SOURCE`), set
  `db.mode: split` there for every role instead (environment wins over file and Nacos, so remove
  conflicting variables), and the URLs below wherever that deployment keeps secrets.
- `<dir>/.env`: `CAPYBARA_DB__PROVISIONER_URL` (step 3 wrote it, host `<pghost>`).
  The release's `compose.yaml` passes it to `init`; the override passes it to the worker. Never
  give it to `api`, `gateway` or `web`. The worker refuses to start in split mode without it.
- Keep `CAPYBARA_DB__MIGRATION_URL=postgres://capybara_owner:<owner password>@<pghost>:5432/<db>`
  in `.env` for `init`.
- `<dir>/.env`: `CAPYBARA_DB__EXTENSION_PROVISIONING_URL=postgres://<admin>:<admin password>@<pghost>:5432/<db>`
  for `init`, for this run only (step 10 removes it before the final `up`). It must be the
  superuser (prod: `postgres`, not `capybara`).
- **Remove** `CAPYBARA_DB__EXTENSIONS_URL` and `CAPYBARA_DB__EXTENSION_CREDENTIALS_DIR` (and the
  credentials directory's volume mount) from every Compose file and `.env`: the new release
  refuses both as unrecognized keys. Remove `CAPYBARA_DB__EXTENSION_EFFECT_RELAY_LOGIN` too if it
  is set.
- `CAPYBARA_DB__URL` must be the `capybara_runtime` URL for every kernel service, `init` included:
  the reconcile grants the relay rights on handoff tables to `init`'s `db.url` login.

Validate, printing only modes, usernames and whether the provisioner URL is present (never a
password):

```sh
docker compose config --quiet
docker compose config --format json | jq -r '
  def user($u): (($u // "") | capture("^postgres(ql)?://(?<u>[^:@/]+)") | .u) // "absent";
  def present($v): if ($v // "") != "" then "set" else "absent" end;
  .services | to_entries[]
  | select(.key | IN("init", "api", "worker", "gateway")) | .key as $s | .value.environment as $e
  | "\($s)\tmode=\($e.CAPYBARA_DB__MODE // "unset")\turl=\(user($e.CAPYBARA_DB__URL))"
    + "\tprovisioner=\(user($e.CAPYBARA_DB__PROVISIONER_URL))"
    + "\tmigration=\(user($e.CAPYBARA_DB__MIGRATION_URL))"
    + "\tconversion=\(user($e.CAPYBARA_DB__EXTENSION_PROVISIONING_URL))"
    + "\textensionsUrl=\(present($e.CAPYBARA_DB__EXTENSIONS_URL))"
    + "\tcredentialsDir=\(present($e.CAPYBARA_DB__EXTENSION_CREDENTIALS_DIR))"'
# expected: every line mode=split url=capybara_runtime extensionsUrl=absent credentialsDir=absent;
# provisioner=capybara_provisioner for init and worker only; migration=capybara_owner and
# conversion=<admin> (prod: postgres) for init only, absent elsewhere
```

### Connection probes (before the point of no return)

Step 7 converts the database; a wrong password or a `pg_hba.conf` rule that refuses one of these
logins should show now. As `<admin>`, read the rules the server applies:

```sql
SELECT rule_number, type, database, user_name, address, netmask, auth_method, error
FROM pg_hba_file_rules ORDER BY rule_number;              -- no row with an error
-- the kernel's network must reach <db> with scram-sha-256 (or md5) for capybara_provisioner,
-- capybara_owner, capybara_runtime, <admin> and the cap_ext_* logins (often an `all` row)
```

Then probe each URL exactly as `init` receives it (read from `docker compose config`), from a
container on `<network>`, like the kernel containers connect. Each URL is passed by environment and
split, percent-decoded, into libpq variables inside the container (the PostgreSQL image is
Debian-based and has bash), so no password appears in a command line:

```sh
cd <dir>
img=$(docker inspect -f '{{.Image}}' pgvector)      # bundled: <pgimage> from the table
for key in CAPYBARA_DB__PROVISIONER_URL CAPYBARA_DB__MIGRATION_URL \
    CAPYBARA_DB__EXTENSION_PROVISIONING_URL CAPYBARA_DB__URL; do
  DBURL="$(docker compose config --format json \
      | jq -r --arg k "$key" '.services.init.environment[$k] // ""')" \
    docker run --rm --network <network> -e DBURL "$img" bash -c '
      dec() { printf "%b" "${1//%/\\x}"; }
      [ -n "$DBURL" ] || { echo "not set for init"; exit 1; }
      u=${DBURL#*://}; cred=${u%%@*}; rest=${u#*@}; hostport=${rest%%/*}
      export PGUSER="$(dec "${cred%%:*}")" PGPASSWORD="$(dec "${cred#*:}")" PGHOST="${hostport%%:*}"
      db=${rest#*/}; export PGDATABASE="$(dec "${db%%\?*}")"
      case $hostport in *:*) export PGPORT="${hostport#*:}";; esac
      psql -XAtc "select current_user"' || echo "FAILED: $key"
done
# expected, in order: capybara_provisioner, capybara_owner, <admin>, capybara_runtime
```

## 7. Run the new release's `init` once

```sh
# bundled Compose:
bash -o pipefail -c 'docker compose run --rm init 2>&1 | tee <backup>/init.log'; echo "init exit: $?"
# prod (PostgreSQL and Redis are external; no dependency to start):
bash -o pipefail -c 'docker compose run --rm --no-deps init 2>&1 | tee <backup>/init.log'; echo "init exit: $?"
```

(`pipefail` keeps `init`'s exit status through `tee`.) What it does, in order:

1. `capybara migrate`: the split preflight (PostgreSQL 16+, no database open to PUBLIC), the kernel
   migrations as `capybara_owner`, then **the conversion** with the bootstrap administrator URL, in
   one transaction: adopt the 27 logins (and create a login for a known extension that has none),
   revoke other roles' memberships in them and their foreign `CONNECT` grants (logged as `revoked
   another role's membership in an adopted login` and `revoked database privileges another role
   had granted an adopted login`), keep each plugin schema with its login, hand every handoff
   table to `capybara_provisioner` with the append-only grants, revoke foreign schema grants,
   write the login rows (desired `active` for enabled installs, `disabled` for disabled installs
   and earlier names) with their owed reconciles, and record `split`. The log line `converted the
   database to split roles` lists the adopted, created and disabled extensions. Extension
   migrations wait for their logins (`extensions whose database login is not ready yet were not
   migrated`); the kernel runs them when it loads each extension.
2. `capybara bootstrap` and `capybara bootstrap approve`, unchanged.
3. `capybara extensions db-login reconcile`: every active login, one at a time: verify the role,
   seal a fresh password and apply its SCRAM verifier, grant `CONNECT` as the provisioner, re-assert
   role defaults, schema grants and the handoff table, record the handoff, mark the row `ready`.
   One line per extension (`<name>: ready`, or `<name>: failed: <code>`), then a summary. A login
   that is not ready prints a `capybara: warning: the database login of extension <name> is not
   ready (failed: <code>)` line on stderr and does not fail `init`: that extension stays off, the
   others serve. Only a required bootstrap extension whose login is not ready fails `init`: an
   install with `extension_installs.required` (today `object-store-s3`, the one pin with
   `required: true`; the `builtin` pins `skills-core` and `file-preview` only warn).
4. `admin create --if-none` (nothing to do on prod).

`init` exits non-zero when a step fails or a required bootstrap extension's login is not ready.
Read step 14 before anything else. Once step 1 committed, the database is converted whatever
follows (a failure inside the conversion itself rolls the conversion back completely and leaves
the marker at `single`). **Exit 0 does not mean every login is ready**: grep the log for warnings
(`grep -E 'warning|failed:' <backup>/init.log`) and treat each named extension as step 14 says
before step 10, or accept that it stays off until fixed.

## 8. Verify

```sql
-- the marker
SELECT mode FROM capybara.database_mode;                              -- split

-- every login; disabled ones turn disabled once the worker runs (step 10)
SELECT name, desired, state, error_code, password_revision
FROM capybara.extension_db_logins ORDER BY name;
-- the logins that are not ready, required bootstrap ones first: a required one means init failed;
-- any other one is an extension that stays off (init only warned) until step 14 fixes it.
-- Expected: no rows.
SELECT l.name, coalesce(i.required, false) AS required, l.state, l.error_code
FROM capybara.extension_db_logins l LEFT JOIN capybara.extension_installs i ON i.name = l.name
WHERE l.desired = 'active' AND l.state <> 'ready'
ORDER BY required DESC, l.name;

-- no extension login holds a privilege on this database from another grantor than the provisioner
SELECT r.rolname, pg_get_userbyid(a.grantor) AS grantor, a.privilege_type
FROM pg_database d, aclexplode(d.datacl) a JOIN pg_roles r ON r.oid = a.grantee
WHERE d.datname = current_database() AND r.rolname ~ '^cap_ext_[0-9a-f]{40}$'
  AND a.grantor <> 'capybara_provisioner'::regrole;                   -- no rows

-- cluster-wide: no extension login has privileges on, or objects in, another database
SELECT d.datname, r.rolname, pg_get_userbyid(a.grantor) AS grantor, a.privilege_type
FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
JOIN pg_roles r ON r.oid = a.grantee
WHERE d.datname <> current_database() AND r.rolname ~ '^cap_ext_[0-9a-f]{40}$'; -- no rows
SELECT d.datname, r.rolname, s.deptype, count(*)
FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid JOIN pg_roles r ON r.oid = s.refobjid
WHERE r.rolname ~ '^cap_ext_[0-9a-f]{40}$' AND d.datname <> current_database()
GROUP BY 1, 2, 3;                                                         -- no rows

-- nobody but the provisioner is a member of (may act as) an extension login
SELECT r.rolname AS login, pg_get_userbyid(m.member) AS member
FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
WHERE r.rolname ~ '^cap_ext_[0-9a-f]{40}$'
  AND m.member <> 'capybara_provisioner'::regrole;                    -- no rows

-- the provisioner administers every login of this database, may act as it, never inherits it
SELECT r.rolname FROM pg_roles r
WHERE r.rolname ~ '^cap_ext_[0-9a-f]{40}$'
  AND starts_with(shobj_description(r.oid, 'pg_authid'),
    'Capybara extension login for ' || current_database() || '/')
  AND NOT EXISTS (SELECT FROM pg_auth_members m
    WHERE m.roleid = r.oid AND m.member = 'capybara_provisioner'::regrole
      AND m.admin_option AND m.set_option AND NOT m.inherit_option); -- only the orphans of 1.6

-- the provisioner owns every handoff table, and the reconcile recorded the active ones
SELECT n.nspname, pg_get_userbyid(c.relowner) AS owner,
  t.handoff_oid = c.oid AS recorded, t.handoff_owner
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN capybara.extension_handoff_tables t ON t.schema_name = n.nspname
WHERE c.relname = '_capybara_effect_handoff' AND n.nspname LIKE 'plugin\_%'
ORDER BY 1;                                  -- owner capybara_provisioner everywhere

-- the relay rights on handoff tables (SELECT, DELETE, column UPDATE) go to capybara_runtime only
-- (an init on another db.url login would have granted them to that login)
SELECT n.nspname, pg_get_userbyid(a.grantee) AS grantee, a.privilege_type
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
  LATERAL (SELECT c.relacl AS acl UNION ALL
           SELECT att.attacl FROM pg_attribute att WHERE att.attrelid = c.oid) x,
  aclexplode(x.acl) a
WHERE c.relname = '_capybara_effect_handoff' AND n.nspname LIKE 'plugin\_%'
  AND a.privilege_type IN ('SELECT', 'UPDATE', 'DELETE')
  AND a.grantee NOT IN ('capybara_runtime'::regrole, 'capybara_provisioner'::regrole);  -- no rows

-- the old shared login is gone
SELECT rolname FROM pg_roles WHERE rolname = 'capybara_extensions';  -- no rows
```

A file-era password no longer authenticates (pick one login and its old file; expect
`password authentication failed`). Connect over the network, from a container on `<network>`,
never through the server container's own socket or `127.0.0.1`, which the image trusts; the
password travels in the environment, not in the command line:

```sh
img=$(docker inspect -f '{{.Image}}' pgvector)      # bundled: <pgimage> from the table
PGPASSWORD="$(cat <backup>/credentials/<extension>.password)" \
  docker run --rm --network <network> -e PGPASSWORD "$img" \
  psql -h <pghost> -U <login> -d <db> -c 'select 1'
```

## 9. Template database (optional hardening)

The preflight skips template databases. `template1` still accepts connections and admits PUBLIC
by default; new databases do not inherit its ACL, but an extension login could connect to it. As
optional hardening: `REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;` (superusers still connect;
`CREATE DATABASE` is unaffected).

## 10. Start the deployment

First remove `CAPYBARA_DB__EXTENSION_PROVISIONING_URL` (the superuser URL) from `<dir>/.env`: the
database is converted and no later `init` needs it, and no container created from here on carries
it in its environment. `docker compose config --quiet`, then:

```sh
docker compose up -d                 # runs init once more: converts nothing, reconciles again
docker compose ps
docker compose logs init > <backup>/init-up.log       # keep init's output before removing it
grep -E 'Every active extension login is ready|warning: the database login of|failed:' \
  <backup>/init-up.log                                # the first, and neither of the others
```

Step 11 removes the exited `init` container once its log is kept.

Then check that the extensions load and the relay claims:

```sql
-- every replica loaded every enabled extension; no db_login reason (rows of stopped replicas
-- from before the upgrade expire with their heartbeat)
SELECT plugin, replica_id, state, reason, detail FROM capybara.extension_replica_status
WHERE state <> 'loaded' ORDER BY plugin;

-- the worker settled the disabled rows
SELECT name, state FROM capybara.extension_db_logins WHERE desired = 'disabled';   -- disabled

-- owed handoff rows drain (rerun the step 1.6 query; counts fall to zero or to parked rows)
```

and in the logs no `extension.db_login_not_ready`, `Database login not ready`, handoff health
alert or `password authentication failed` for a `cap_ext_` login:

```sh
docker compose logs --since 10m api worker gateway | grep -Ei 'db_login|handoff|cap_ext_.*authentication' | tail
```

Open the admin console's extension list: every extension enabled before the upgrade is running.
Run one tool of a database-backed extension in two orgs.

## 11. Clean up

Only after step 10 is green: delete the credentials directory on the host (`<credentials-dir>`; the
copy in `<backup>` stays with the dumps, under the same protection as the dumps, until the rollback
window closes):

```sh
shred -u <credentials-dir>/*.password && rmdir <credentials-dir>
```

Remove the exited `init` container (its log is in `<backup>/init-up.log`):
`docker compose rm -f init`. Confirm no container keeps the superuser URL:
`docker ps -aq | xargs -r docker inspect -f '{{.Name}} {{range .Config.Env}}{{println .}}{{end}}' | grep -c EXTENSION_PROVISIONING_URL`
prints `0`.

## 12. Rollback

**Which path.** Ask the database whether the conversion committed:

```sql
SELECT mode FROM capybara.database_mode;
-- error "relation does not exist" or 'single': the conversion did not commit -> "Before the conversion"
-- 'split': the database is converted -> "After the conversion"
```

### Before the conversion

Files, `db-roles.sql`, the closed logins and the config changed, the database did not convert.

1. Put the old Compose files and `.env` back from `<backup>/compose` (the old `CAPYBARA_VERSION`
   with them).
2. If step 5 dropped `capybara_extensions` and the old configuration used it, recreate it, as
   `<admin>` in an interactive session (prod: `docker exec -it pgvector psql -U postgres -d
   capybara`):

   ```sql
   CREATE ROLE capybara_extensions LOGIN;
   \password capybara_extensions          -- the old CAPYBARA_DB_EXTENSIONS_PASSWORD
   GRANT CONNECT, CREATE ON DATABASE <db> TO capybara_extensions;
   GRANT USAGE ON SCHEMA public TO capybara_extensions;
   ```

3. `db-roles.sql` took the runtime login's grants on plugin schemas away, which the old release's
   relay needs. Make sure the old `.env` has the old superuser URL in
   `CAPYBARA_DB__EXTENSION_PROVISIONING_URL` and run the **old** release's `init` (prod:
   `docker compose run --rm --no-deps init`): its transfer gives them back.
4. Remove the superuser URL from `.env` again, then `docker compose up -d`.
5. `ALTER ROLE capybara_provisioner NOLOGIN;` (see the end of this step for removing it).

### After the conversion

There is **no way back in place**: the marker is `split` (the old release does not know it, the
new one refuses a downgrade), the handoff tables belong to `capybara_provisioner` (the old
release's transfer refuses them), and the logins have new passwords, so **the password files no
longer work**. Restore the window dump, in this order, and start the old release only at the end:

1. `docker compose stop api worker gateway` (and keep `init` from running: no `up` yet).
2. If step 5 dropped `capybara_extensions`, recreate it before the restore. The dump's ACL entries
   name it and `pg_restore --exit-on-error` stops at the first entry for a missing role.
   Recreating it keeps `--exit-on-error`, so any other unexpected error still stops the restore
   instead of being skipped silently:

   ```sql
   CREATE ROLE capybara_extensions NOLOGIN;      -- as <admin>, on <db> or any database
   ```

3. Restore `<backup>/window.dump` with nothing connected. The database gets the owner, encoding
   and locale recorded in step 1.5 (prod owner: `capybara`), and the restore runs in one
   transaction:

   ```sh
   pgx dropdb -U <admin> --force <db>
   pgx createdb -U <admin> -T template0 -O <owner> -E <encoding> \
     --lc-collate=<datcollate> --lc-ctype=<datctype> <db>     # an icu provider (datlocprovider i):
                                                               # also --locale-provider=icu --icu-locale=…
   pgx pg_restore -U <admin> -d <db> --exit-on-error --single-transaction < <backup>/window.dump
   ```

   If the single-transaction restore fails with `out of shared memory` (too many locks for
   `max_locks_per_transaction`), drop and create the database again the same way and restore
   without `--single-transaction`, keeping `--exit-on-error`. Then reapply the settings step 1.5
   recorded: `ALTER DATABASE <db> SET <name> = <value>;` for each database setting and
   `ALTER ROLE <role> IN DATABASE <db> SET <name> = <value>;` for each per-role one.

4. Replay the database ACL. `createdb` gives the default one (PUBLIC `CONNECT` and `TEMPORARY`, the
   owner everything); the dump holds none. As `<admin>` on `<db>`, re-create the ACL recorded in
   step 1.5, typically:

   ```sql
   REVOKE CREATE, TEMPORARY ON DATABASE <db> FROM PUBLIC;
   -- PUBLIC CONNECT: keep it only if step 1.5 recorded it (prod: =c/capybara was present);
   -- otherwise also: REVOKE CONNECT ON DATABASE <db> FROM PUBLIC;
   GRANT CONNECT, CREATE, TEMPORARY ON DATABASE <db> TO capybara_owner;
   GRANT CONNECT ON DATABASE <db> TO capybara_runtime;
   GRANT CONNECT, CREATE ON DATABASE <db> TO capybara_extensions;   -- if step 1.5 recorded it
   -- every file-era login (step 1.5 recorded their grants; step 1.6 added the missing ones)
   DO $acl$
   DECLARE login name;
   BEGIN
     FOR login IN SELECT rolname FROM pg_roles
       WHERE rolname ~ '^cap_ext_[0-9a-f]{40}$'
         AND starts_with(shobj_description(oid, 'pg_authid'),
           'Capybara extension login for ' || current_database() || '/')
     LOOP
       EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), login);
     END LOOP;
   END
   $acl$;
   -- plus any other entry step 1.5 recorded
   SELECT datacl FROM pg_database WHERE datname = current_database();
   ```

   Compare the last result with step 1.5's output entry by entry (the order may differ; grants
   recorded by another grantor than the owner are re-made as that grantor with `SET ROLE`).
5. If the old configuration used `capybara_extensions`, give it its login back, in an interactive
   session (prod: `docker exec -it pgvector psql -U postgres -d capybara`):
   `ALTER ROLE capybara_extensions LOGIN;` then `\password capybara_extensions` with the old
   `CAPYBARA_DB_EXTENSIONS_PASSWORD`.
6. Restore the Compose files and `.env` from `<backup>/compose` and the credentials directory from
   `<backup>/credentials`. Put the old superuser URL in `CAPYBARA_DB__EXTENSION_PROVISIONING_URL`
   for the old `init` (step 9 removes it).
7. Clear the new release's Redis state: only the kernel's Redis database, the one in its
   `CAPYBARA_REDIS__URL` (prod: database 5 of the `redis` container). Never `FLUSHALL`, never another
   database number, never another Redis container (prod: `archery-redis` is unrelated). BullMQ
   jobs, locks and caches the new release wrote would otherwise reach the old release; queued work
   is lost. The password and database number come from the kernel's Redis URL as Compose passes
   it, never displayed:

   ```sh
   cd <dir>
   redis_url="$(docker compose config --format json | jq -r '.services.worker.environment.CAPYBARA_REDIS__URL')"
   redis_db="${redis_url##*/}"; echo "kernel Redis database: $redis_db"     # prod: 5; stop otherwise
   pw="$(sed -nE 's#^rediss?://[^:@/]*:([^@]*)@.*#\1#p' <<<"$redis_url")"
   export REDISCLI_AUTH="$(printf '%b' "${pw//%/\\x}")"; unset pw redis_url
   docker exec -e REDISCLI_AUTH redis redis-cli -n "$redis_db" DBSIZE
   docker exec -e REDISCLI_AUTH redis redis-cli -n "$redis_db" FLUSHDB
   unset REDISCLI_AUTH redis_db
   ```

8. Review the restored owed work before anything runs. Writes after the window dump are lost, and
   outbox and handoff rows that were delivered after step 10 are owed again: **external effects may
   happen twice** (messages, webhooks, calls of extensions). Look at `capybara.outbox` (`SELECT
   queue, job_name, count(*) FROM capybara.outbox WHERE dead_at IS NULL GROUP BY 1, 2;`) and the
   handoff counts of step 1.6, and delete the rows you know were delivered.
9. The roles kept their new passwords (roles are not in the dump): run the old release's `init`,
   which sets each login's verifier from its password file again (prod:
   `docker compose run --rm --no-deps init`). Then remove the superuser URL from `.env` and
   `docker compose up -d`.
10. `ALTER ROLE capybara_provisioner NOLOGIN;` right away.

**Removing `capybara_provisioner` later** (only if the conversion is abandoned): it must own
nothing (check `pg_shdepend` as in step 1.6), then, as `<admin>`:

```sql
REVOKE SET ON PARAMETER temp_file_limit FROM capybara_provisioner;
REVOKE ALL ON DATABASE <db> FROM capybara_provisioner CASCADE;
-- each membership it holds in an extension login: REVOKE <login> FROM capybara_provisioner;
DROP ROLE capybara_provisioner;
```

## 13. Expected durations

| Step | Time |
|---|---|
| 2. Stop writers, consistent dump | about 1 minute plus the dump (size dependent; time `pre-window.dump` in step 1) |
| 3. Files and images | the image pull |
| 4. and 5. `db-roles.sql`, closing logins | seconds |
| 7. `init` | kernel migrations of the new release (seconds to a minute), the conversion (seconds: one transaction, 27 small schemas), bootstrap (seconds, minutes when a pin changed and must download), the reconcile (about a second per login: under a minute for 27) |
| 8. to 10. Verify, start | 5 to 10 minutes |

Plan a 30-minute window. The conversion's lock waits are bounded (`lock_timeout` 30 s); a stuck
`init` usually means a session still holds a plugin schema's migration lock: something was not
stopped in step 2.

## 14. When `init` reports a problem

### A login that is not ready: `failed: <code>`

`init` prints `<name>: failed: <code>` and a warning (the row has `state = 'failed'`,
`error_code = <code>`). That extension stays off; the others serve, and `init` still exits 0,
unless the extension is a required bootstrap one (`(required bootstrap extension)` in its line):
then `init` exits non-zero and `up` waits for it, so fix it first. After fixing the cause, retry
from the admin extension page (Database login not ready, Retry) or rerun step 7. Codes:

| Code | Meaning | Fix |
|---|---|---|
| `role_marker` | The role named for this extension has a comment that names another database or extension. | Inspect the role (`\du+ <login>`); if it is this extension's login with a damaged comment, `COMMENT ON ROLE <login> IS 'Capybara extension login for <db>/<name>'`; if it is someone else's role, rename it away. |
| `role_unadopted` | The provisioner holds no ADMIN option on the login (it was not converted). | Happens only for a login made by hand after the conversion. As `<admin>`: `GRANT <login> TO capybara_provisioner WITH ADMIN TRUE, INHERIT FALSE, SET TRUE;` |
| `role_attributes` | The login has attributes the provisioner cannot reset (SUPERUSER, CREATEDB, REPLICATION, BYPASSRLS), is a member of another role, or another role than the provisioner is a member of it (could act as it). | As `<admin>`: `ALTER ROLE <login> NOSUPERUSER NOCREATEDB NOREPLICATION NOBYPASSRLS;`, `REVOKE <role> FROM <login>;` for each role it belongs to, and `REVOKE <login> FROM <member> GRANTED BY <grantor>;` for each member (the step 8 member query lists them). |
| `connect_grant` | The provisioner cannot grant `CONNECT` (no grant option). | Rerun `db-roles.sql` (step 4). |
| `connect_foreign` | Another role granted the login a privilege on the database (it would block its purge). | As that grantor (`SET ROLE <grantor>`): `REVOKE ALL ON DATABASE <db> FROM <login>;` The step 8 query lists them. |
| `relay_login` | The relay login (`db.url`'s, `capybara_runtime`) is missing or equals the extension or provisioner login. | Fix `CAPYBARA_DB__URL` (step 6). |
| `schema_owner` | `plugin_<name>` belongs to another role than the login. | Inspect it; a schema of another extension's login or a foreign role must be moved or renamed by `<admin>` before the retry. |
| `handoff` | A relation that is not the provisioner's plain table is in the way of `plugin_<name>._capybara_effect_handoff`. | Inspect it (`\d+`); owed rows in a foreign table are not trusted. Move the data aside if needed, drop the relation as `<admin>`, retry: the reconcile recreates the table. |
| `password` | Setting the verifier failed (not a connection loss). | Check the server log for the `ALTER ROLE` error (it carries no password); retry. |

`<name>: not reconciled after 3 attempts (the worker retries): <message>` is a transient failure:
the provisioner could not connect (check `CAPYBARA_DB__PROVISIONER_URL`, its host `<pghost>` and its
password), or the schema migration lock stayed busy (`schema_lock_busy`: a session of the login or
a leftover migrator holds it; find it with
`SELECT pid, usename FROM pg_stat_activity WHERE usename ~ '^cap_ext_'`). The worker's owed job
retries it after `up`; a rerun of step 7 does too.

### Errors before the conversion committed

The conversion is one transaction, so these leave no trace of it (the marker stays `single`, no
role is adopted). The new release's kernel migrations may already be applied; they stay, and the
old release tolerates newer journal entries (the one-version compatibility rule of the upgrade
guide). Fix the cause and rerun step 7:

- `Split database roles need CONNECT revoked from PUBLIC ...`: step 1.5, the message names each
  database and the exact statements, as each grantor.
- `db.provisionerUrl is required for init in split mode`: step 6.
- `db.extensionProvisioningUrl must authenticate as a PostgreSQL superuser`: step 6 (prod: the
  URL must name `postgres`, not `capybara`).
- `Refusing to adopt the role <login>: its comment does not mark it ...`: step 1.6's login query.
- `Unexpected objects in extension schema plugin_<name>: ... (owner ...)` or `Unexpected owner ...
  for extension schema`: an object in a plugin schema belongs to a role other than the login, the
  administrator or a previous kernel login; inspect it and `ALTER ... OWNER TO <login>` or drop it.
- `Invalid handoff owner or type for plugin_<name>`: the handoff table belongs to another role
  (the extension's login, for instance) or is not a plain table; inspect before deciding.
- A config error naming `db.extensionsUrl` or `db.extensionCredentialsDir` (unrecognized key): step 6.

### Bootstrap fails after the conversion committed

`capybara bootstrap` (or `bootstrap approve`) runs after the conversion. If it fails (a package
download, a registry mirror), the database is already converted (marker `split`) but no login has
been reconciled yet, so every extension would stay off. Do not roll back for this: fix the cause
(registry, `CAPYBARA_PACKAGES__NPM_REGISTRY`, the offline directory) and rerun step 7. That `init`
converts nothing, bootstraps, and reconciles every login.
