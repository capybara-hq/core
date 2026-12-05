# [CONVERSION RELEASE] runbook: move a split-role deployment to provisioned extension logins

This runbook upgrades a Compose deployment that already runs split database roles with
**operator-made extension logins and password files** (`db.extensionsUrl` plus
`db.extensionCredentialsDir`, the releases before the conversion release) to the conversion
release, where the kernel provisions every extension login itself through `capybara_provisioner`
and keeps the passwords sealed in PostgreSQL. It was written for prod (PostgreSQL 17, 27 file-based
`cap_ext_*` logins, Compose at `/opt/capybara`) and works for any deployment of that shape.

Background: [provisioning spec](../../superpowers/specs/2026-12-05-extension-login-provisioning-design.md),
"Conversion: single login to split mode, including prod"; the deploy guide's
[split roles section](../README.md#prepare-separate-postgresql-logins) and
[conversion steps](../README.md#convert-a-deployment-to-split-roles).

Placeholders used below (replace them; never paste real passwords into a shell history or a ticket):

| Placeholder | Meaning |
|---|---|
| `<dir>` | the Compose directory (`/opt/capybara` on prod) |
| `<db>` | the Capybara database (`capybara`) |
| `<admin>` | the bootstrap administrator, a PostgreSQL superuser (`capybara` on prod, the image's `POSTGRES_USER`) |
| `<version>` | the conversion release (the release that merges the extension login provisioning work) |
| `<credentials-dir>` | the host directory mounted as `db.extensionCredentialsDir` |
| `<backup>` | a directory outside `<dir>` for the dump and copies |

The numbered sections are the steps, in order ("step 3" is section 3). Run every `psql` below as
`<admin>` on `<db>` unless a step says otherwise, for example:

```sh
cd <dir>
docker compose exec -T postgres psql -X -U <admin> -d <db> -v ON_ERROR_STOP=1
```

## What changes, in one paragraph

Prod's database has **no `capybara.database_mode` marker yet** (the releases before this one did
not have it; the table arrives with this release's migrations and starts as `single`). That is why
the first `init` of the new release, with the bootstrap administrator URL, runs the conversion. Once
it has written `split`, every later `init` converts nothing, even with the URL still set.

One `init` of the new release, run with the bootstrap administrator URL, converts the database:
under the schema migration lock and in one transaction it adopts each existing `cap_ext_<40 hex>`
role whose comment reads `Capybara extension login for <db>/<extension>`, grants it to
`capybara_provisioner` (`WITH ADMIN TRUE, INHERIT FALSE, SET TRUE`), revokes every database
privilege another role granted that login (the bootstrap administrator's `CONNECT` grants
included; the provisioner grants `CONNECT` itself), keeps each plugin schema with its login, hands
each `_capybara_effect_handoff` table to `capybara_provisioner` (owed rows kept), writes one
`capybara.extension_db_logins` row per extension with an owed reconcile, and records
`capybara.database_mode = split`. `init` then reconciles every active login synchronously, one at
a time: each gets a fresh kernel-generated password, sealed with the master key. **From that
moment the password files no longer work.** Password files are never read.

## 1. Preconditions and backups

1. The new release is published (images `<version>`), and its `docker/compose.yaml` and
   `docker/db-roles.sql` are at hand. Read its release notes.
2. PostgreSQL is 16 or newer (prod: 17): `SELECT current_setting('server_version');`
3. The master key (`CAPYBARA_MASTER_KEY`) stays the same through the upgrade: the new passwords are
   sealed with it. If a master key rotation is planned, do it in another window.
4. Generate the provisioner password now (hexadecimal, like the other role passwords) and store it
   in `<dir>/.env` (root-owned, mode `0600`) as `CAPYBARA_DB_PROVISIONER_PASSWORD`:

   ```sh
   openssl rand -hex 32
   ```

5. **The cluster rule.** Extension logins are cluster-wide roles, so every database of the cluster
   must refuse `CONNECT` to PUBLIC; the new release refuses to migrate or start otherwise. List the
   databases that still admit PUBLIC (run on any database):

   ```sql
   SELECT d.datname FROM pg_database d
   WHERE NOT d.datistemplate AND d.datallowconn
     AND EXISTS (SELECT FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
                 WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT')
   ORDER BY 1;
   ```

   On prod the cluster holds `postgres`, `argus` and `capybara`. `postgres` and `argus` are already
   closed (the coordinator revoked `postgres` and granted `CONNECT` explicitly to the roles that use
   it); confirm `postgres` explicitly. The expected answer here is `capybara` only, which
   `db-roles.sql` closes in step 3. For any other database listed, grant `CONNECT` to the roles
   that use it, then, as `<admin>`:

   ```sql
   GRANT CONNECT ON DATABASE "<other>" TO "<role that uses it>";
   REVOKE CONNECT ON DATABASE "<other>" FROM PUBLIC;
   ```

   `pg_hba.conf` rules are extra hardening; they do not satisfy the check, which reads the ACL.
   Record the Capybara database's ACL before the change (prod today: `=c/capybara` is present):

   ```sql
   SELECT datacl FROM pg_database WHERE datname = current_database();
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

   -- the extensions the conversion will know: installs (bootstrap included) and earlier names
   SELECT name, desired_state FROM capybara.extension_installs
   UNION ALL SELECT name, 'name owner' FROM capybara.extension_name_owners
     WHERE name NOT IN (SELECT name FROM capybara.extension_installs)
   ORDER BY 1;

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

   -- owed handoff rows per extension (should drain to zero after section 7)
   SELECT n.nspname, (xpath('/row/c/text()', query_to_xml(
     format('SELECT count(*) AS c FROM %I._capybara_effect_handoff', n.nspname),
     false, true, '')))[1]::text::int AS owed
   FROM pg_namespace n JOIN pg_class c ON c.relnamespace = n.oid
   WHERE c.relname = '_capybara_effect_handoff' AND n.nspname LIKE 'plugin\_%'
   ORDER BY 1;
   ```

   A file-era login that no known extension maps to (an extension removed long ago) is not adopted;
   it keeps its old grants. List it and decide in section 8.

7. Backups. Take a safety dump now, and the consistent one in step 2 once the writers have stopped:

   ```sh
   mkdir -p <backup>
   docker compose exec -T postgres pg_dump -U <admin> -d <db> -Fc > <backup>/pre-window.dump
   cp -a <dir>/.env <dir>/compose.override.yaml <backup>/   # the files the config lives in
   cp -a <credentials-dir> <backup>/credentials             # only the old release can use them
   ```

   `pg_dump` does not contain roles or their passwords. The copied credentials directory is what
   makes a rollback to the old release possible (section 9).

## 2. Stop the writers

Old-release replicas read the password files and would keep connecting as the old logins, so
stop every kernel role before anything changes. `web` may keep running (it shows errors while the
API is down).

```sh
cd <dir>
docker compose stop api worker gateway        # stop_grace_period is 40 s
docker compose ps                             # api, worker and gateway: exited
docker compose exec -T postgres pg_dump -U <admin> -d <db> -Fc > <backup>/window.dump
```

Check that no extension session is left (expect no rows; a monitoring or watchdog session is fine
to end):

```sql
SELECT usename, count(*) FROM pg_stat_activity
WHERE usename ~ '^cap_ext_' OR usename IN ('capybara_runtime', 'capybara_owner')
GROUP BY 1;
```

## 3. Run the new `db-roles.sql` with the provisioner password

Use the new release's `docker/db-roles.sql` (place it beside `compose.yaml`). It is idempotent:
existing roles keep their passwords. It creates `capybara_provisioner` (`LOGIN CREATEROLE NOINHERIT`,
`CONNECT` with grant option and `CREATE` on `<db>`, `SET` on `temp_file_limit`), revokes `CONNECT`
on `<db>` from PUBLIC and grants it explicitly to `capybara_owner`, `capybara_runtime`, the
provisioner, the previous application login and every file-era login (the conversion replaces
those last grants with the provisioner's).

```sh
docker compose pull                                       # the <version> images
docker compose --profile db-roles run --rm db-roles
```

It must end without an error. A `WARNING: Database ... still grants CONNECT to PUBLIC` line names a
database step 1.5 missed: close it before step 5. Check the ACL afterwards: `=c/...` (PUBLIC) is
gone, and `capybara_provisioner=C*c/...` is there:

```sql
SELECT datacl FROM pg_database WHERE datname = current_database();
```

## 4. Config changes

In `<dir>/.env` and `<dir>/compose.override.yaml` (wherever the deployment sets kernel config):

- Set `CAPYBARA_DB__MODE=split` for **every** kernel process: `init`, `api`, `worker`, `gateway`.
- Set `CAPYBARA_DB__PROVISIONER_URL=postgres://capybara_provisioner:<provisioner password>@postgres:5432/<db>`
  for `init` and `worker` **only**. The release's `compose.yaml` passes it to `init`; add it to the
  worker in `compose.override.yaml`
  (`services.worker.environment.CAPYBARA_DB__PROVISIONER_URL: ${CAPYBARA_DB__PROVISIONER_URL}`).
  Never give it to `api`, `gateway` or `web`. The worker refuses to start in split mode without it.
- Keep `CAPYBARA_DB__MIGRATION_URL` (`capybara_owner`) for `init`.
- Set `CAPYBARA_DB__EXTENSION_PROVISIONING_URL=postgres://<admin>:<admin password>@postgres:5432/<db>`
  for `init`, for this run only (section 8 removes it). It must be a superuser.
- **Remove** `CAPYBARA_DB__EXTENSIONS_URL` and `CAPYBARA_DB__EXTENSION_CREDENTIALS_DIR` (and the
  credentials directory's volume mount): the new release refuses both as unknown keys. Remove
  `CAPYBARA_DB__EXTENSION_EFFECT_RELAY_LOGIN` too if it is set (the relay is `db.url`'s login).
- `CAPYBARA_DB__URL` stays the `capybara_runtime` URL. `CAPYBARA_VERSION=<version>` if pinned.

Validate without printing secrets: `docker compose config --quiet`.

## 5. Run the new release's `init` once

```sh
docker compose run --rm init 2>&1 | tee <backup>/init.log
```

What it does, in order:

1. `capybara migrate`: the split preflight (PostgreSQL 16+, no database open to PUBLIC), the kernel
   migrations as `capybara_owner`, then **the conversion** with the bootstrap administrator URL, in
   one transaction: adopt the 27 logins (and create a login for a known extension that has none),
   revoke their foreign `CONNECT` grants (logged as `revoked database privileges another role had
   granted an adopted login`), keep each plugin schema with its login, hand every handoff table
   to `capybara_provisioner` with the append-only grants, revoke foreign schema grants, write the
   login rows (desired `active` for enabled installs, `disabled` for disabled installs and
   earlier names) with their owed reconciles, and record `split`. The log line
   `converted the database to split roles` lists the adopted, created and disabled extensions.
   Extension migrations wait for their logins (`extensions whose database login is not ready yet
   were not migrated`); the kernel runs them when it loads each extension.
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
Read section 11 before anything else; the database is converted either way once step 1 finished
(a failure inside the conversion itself rolls it back completely and leaves the marker at
`single`). **Exit 0 does not mean every login is ready**: grep the log for warnings
(`grep -E 'warning|failed:' <backup>/init.log`) and treat each named extension as section 11 says
before `up`, or accept that it stays off until fixed.

## 6. Verify

```sql
-- the marker
SELECT mode FROM capybara.database_mode;                              -- split

-- every active login is ready; disabled ones turn disabled once the worker runs (section 7)
SELECT name, desired, state, error_code, password_revision
FROM capybara.extension_db_logins ORDER BY name;
-- the logins that are not ready, required bootstrap ones first: a required one means init failed;
-- any other one is an extension that stays off (init only warned) until section 11 fixes it.
-- Expected: no rows.
SELECT l.name, coalesce(i.required, false) AS required, l.state, l.error_code
FROM capybara.extension_db_logins l LEFT JOIN capybara.extension_installs i ON i.name = l.name
WHERE l.desired = 'active' AND l.state <> 'ready'
ORDER BY required DESC, l.name;

-- no extension login holds a database privilege from another grantor than the provisioner
SELECT r.rolname, pg_get_userbyid(a.grantor) AS grantor, a.privilege_type
FROM pg_database d, aclexplode(d.datacl) a JOIN pg_roles r ON r.oid = a.grantee
WHERE d.datname = current_database() AND r.rolname ~ '^cap_ext_[0-9a-f]{40}$'
  AND a.grantor <> 'capybara_provisioner'::regrole;                   -- no rows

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
```

A file-era password no longer authenticates (pick one login and its old file; expect
`password authentication failed`). Connect over the Compose network, not through the server
container's own socket or `127.0.0.1`, which the image trusts without a password:

```sh
docker compose run --rm --no-deps -T --entrypoint psql postgres \
  "postgres://<login>:<old password from the file>@postgres:5432/<db>" -c 'select 1'
```

## 7. Start the deployment

```sh
docker compose up -d                 # runs init once more: converts nothing, reconciles again
docker compose ps
docker compose logs --since 10m init | tail -n 40     # "Every active extension login is ready",
                                                      # no "warning: the database login of"
```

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

## 8. Clean up

Only after section 7 is green:

1. Remove `CAPYBARA_DB__EXTENSION_PROVISIONING_URL` (the superuser URL) from `<dir>/.env`; a later
   `init` does not need it (the database is converted). `docker compose config --quiet`.
2. Delete the credentials directory on the host (`<credentials-dir>`; the copy in `<backup>` stays
   with the dumps, under the same protection as the dumps, until the rollback window closes):

   ```sh
   shred -u <credentials-dir>/*.password && rmdir <credentials-dir>
   ```

3. Optional: drop the shared extension login of the old release if it exists and nothing uses it:

   ```sql
   SELECT rolname FROM pg_roles WHERE rolname = 'capybara_extensions';
   -- then, per database it has privileges in:
   DROP OWNED BY capybara_extensions; DROP ROLE capybara_extensions;
   ```

4. Orphan file-era logins from step 1.6 (no known extension): drop them with the same two
   statements once you are sure nothing references them.

## 9. Rollback

What is reversible and what is not:

- Before step 5 (db-roles.sql and config only): restore the config files from `<backup>`, put the
  old `CAPYBARA_VERSION` back and `docker compose up -d`. `db-roles.sql`'s changes are compatible
  with the old release (explicit `CONNECT` grants replace PUBLIC's; the provisioner is unused).
- After step 5 has converted the database, **there is no way back in place**: the marker is
  `split` (the old release does not know it, the new one refuses a downgrade), the handoff tables
  belong to `capybara_provisioner` (the old release's transfer refuses them), and the logins have
  new passwords, so **the password files no longer work**.

To return to the old release after the conversion:

1. `docker compose stop api worker gateway`.
2. Restore `<backup>/window.dump` into the database (as `<admin>`, with nothing connected):

   ```sh
   docker compose exec -T postgres dropdb -U <admin> --force <db>
   docker compose exec -T postgres createdb -U <admin> -O <admin> <db>
   docker compose exec -T postgres pg_restore -U <admin> -d <db> --exit-on-error < <backup>/window.dump
   ```

   The dump holds no database ACL: run the old release's `db-roles.sql` again, or re-grant
   `CONNECT` on `<db>` to `capybara_owner`, `capybara_runtime` and each `cap_ext_*` login.
3. Restore the config files and the credentials directory from `<backup>`, and the old
   `CAPYBARA_VERSION`.
4. The roles kept their new passwords (roles are not in the dump): run the old release's `init`
   with its `CAPYBARA_DB__EXTENSION_PROVISIONING_URL`, which sets each login's verifier from its
   password file again (`docker compose run --rm init`), then `docker compose up -d`.
5. `capybara_provisioner` and its memberships remain; they do nothing for the old release. Drop
   them later (`DROP OWNED BY capybara_provisioner; DROP ROLE capybara_provisioner;`) if the
   conversion is abandoned.

Writes made between section 7 and a rollback are lost with the restore.

## 10. Expected durations

| Step | Time |
|---|---|
| 2. Stop writers, consistent dump | about 1 minute plus the dump (size dependent; time `pre-window.dump` in step 1) |
| 3. `db-roles.sql` | seconds |
| 5. `init` | kernel migrations of the new release (seconds to a minute), the conversion (seconds: one transaction, 27 small schemas), bootstrap (seconds, minutes when a pin changed and must download), the reconcile (about a second per login: under a minute for 27) |
| 6. and 7. Verify, start | 5 to 10 minutes |

Plan a 30-minute window. The conversion's lock waits are bounded (`lock_timeout` 30 s); a stuck
`init` usually means a session still holds a plugin schema's migration lock: something was not
stopped in step 2.

## 11. A login that is not ready: `failed: <code>`

`init` prints `<name>: failed: <code>` and a warning (the row has `state = 'failed'`,
`error_code = <code>`). That extension stays off; the others serve, and `init` still exits 0,
unless the extension is a required bootstrap one (`(required bootstrap extension)` in its line):
then `init` exits non-zero and `up` waits for it, so fix it first. After fixing the cause, retry from the admin
extension page (Database login not ready, Retry) or rerun
`docker compose run --rm init`. Codes:

| Code | Meaning | Fix |
|---|---|---|
| `role_marker` | The role named for this extension has a comment that names another database or extension. | Inspect the role (`\du+ <login>`); if it is this extension's login with a damaged comment, `COMMENT ON ROLE <login> IS 'Capybara extension login for <db>/<name>'`; if it is someone else's role, rename it away. |
| `role_unadopted` | The provisioner holds no ADMIN option on the login (it was not converted). | Happens only for a login made by hand after the conversion. As `<admin>`: `GRANT <login> TO capybara_provisioner WITH ADMIN TRUE, INHERIT FALSE, SET TRUE;` |
| `role_attributes` | The login has attributes the provisioner cannot reset (SUPERUSER, CREATEDB, REPLICATION, BYPASSRLS) or is a member of another role. | As `<admin>`: `ALTER ROLE <login> NOSUPERUSER NOCREATEDB NOREPLICATION NOBYPASSRLS;` and `REVOKE <role> FROM <login>;` for each membership (`\du <login>`). |
| `connect_grant` | The provisioner cannot grant `CONNECT` (no grant option). | Rerun `db-roles.sql` (step 3). |
| `connect_foreign` | Another role granted the login a privilege on the database (it would block its purge). | As that grantor (`SET ROLE <grantor>`): `REVOKE ALL ON DATABASE <db> FROM <login>;` The verification query in step 6 lists them. |
| `relay_login` | The relay login (`db.url`'s, `capybara_runtime`) is missing or equals the extension or provisioner login. | Fix `CAPYBARA_DB__URL`. |
| `schema_owner` | `plugin_<name>` belongs to another role than the login. | Inspect it; a schema of another extension's login or a foreign role must be moved or renamed by `<admin>` before the retry. |
| `handoff` | A relation that is not the provisioner's plain table is in the way of `plugin_<name>._capybara_effect_handoff`. | Inspect it (`\d+`); owed rows in a foreign table are not trusted. Move the data aside if needed, drop the relation as `<admin>`, retry: the reconcile recreates the table. |
| `password` | Setting the verifier failed (not a connection loss). | Check the server log for the `ALTER ROLE` error (it carries no password); retry. |

`<name>: not reconciled after 3 attempts (the worker retries): <message>` is a transient failure:
the provisioner could not connect (check `CAPYBARA_DB__PROVISIONER_URL` and its password), or the
schema migration lock stayed busy (`schema_lock_busy`: a session of the login or a leftover
migrator holds it; find it with `SELECT pid, usename FROM pg_stat_activity WHERE usename ~ '^cap_ext_'`).
The worker's owed job retries it after `up`; a rerun of `init` does too.

Errors that stop `init` before anything changed (the conversion is one transaction):

- `Split database roles need CONNECT revoked from PUBLIC ...`: step 1.5, the message names each
  database and the exact statements.
- `db.provisionerUrl is required for init in split mode`: step 4.
- `db.extensionProvisioningUrl must authenticate as a PostgreSQL superuser`: step 4.
- `Refusing to adopt the role <login>: its comment does not mark it ...`: step 1.6's third query.
- `Unexpected objects in extension schema plugin_<name>: ... (owner ...)` or `Unexpected owner ...
  for extension schema`: an object in a plugin schema belongs to a role other than the login, the
  administrator or a previous kernel login; inspect it and `ALTER ... OWNER TO <login>` or drop it.
- `Invalid handoff owner or type for plugin_<name>`: the handoff table belongs to another role
  (the extension's login, for instance) or is not a plain table; inspect before deciding.
- A config error naming `db.extensionsUrl` or `db.extensionCredentialsDir` (unrecognized key): step 4.
