# [CONVERSION RELEASE] runbook: move a split-role deployment to provisioned extension logins

This runbook upgrades a Compose deployment that already runs split database roles with
**operator-made extension logins and password files** (`db.extensionsUrl` plus
`db.extensionCredentialsDir`, the releases before the conversion release) to the conversion
release, where the kernel provisions every extension login itself through `capybara_provisioner`
and keeps the passwords sealed in PostgreSQL. It covers the bundled-Compose topology and prod's
(an external PostgreSQL container, see step 0). Prod: PostgreSQL 17, 27 file-based `cap_ext_*`
logins, Compose at `/opt/capybara`.

Background: [provisioning spec](../../superpowers/specs/2026-12-05-extension-login-provisioning-design.md),
"Conversion: single login to split mode, including prod"; the deploy guide's
[split roles section](../README.md#prepare-separate-postgresql-logins) and
[conversion steps](../README.md#convert-a-deployment-to-split-roles).

**Downtime.** From step 2 to step 10, `api`, `worker` and `gateway` are down: no web API, no IM
inbound (long connections and webhooks), no background work. `web` stays up but shows errors.
Everything that can be prepared is prepared in step 1, before the downtime starts. **Abort
deadline:** if step 8 is not green 30 minutes after step 2 began, stop and choose between the
rollback (step 12) and a forward fix (step 14), and say which.

## Placeholders and topology

Replace the placeholders; never paste real passwords into a shell history, a command line or a
ticket.

| Placeholder | Meaning | Bundled Compose | Prod |
|---|---|---|---|
| `<dir>` | the Compose directory | | `/opt/capybara` |
| `<db>` | the Capybara database | `capybara` | `capybara` |
| `<admin>` | the bootstrap administrator: the cluster's superuser | the image's `POSTGRES_USER` | `postgres` |
| `<owner>` | the Capybara database's owner (recorded in step 1.6) | | `capybara` |
| `<legacy>` | the previous application login (`capybara.bootstrap_legacy_role`) | `capybara` | `capybara` (not a superuser) |
| `<pghost>` | the PostgreSQL host name the kernel containers use | `postgres` | `pgvector` |
| `<network>` | a Docker network that reaches `<pghost>` | `<project>_default` | `meta1` (external) |
| `<pgimage>` | the image (ID) the PostgreSQL container runs, for one-off `psql` probes | `docker inspect -f '{{.Image}}' "$(docker compose ps -q postgres)"` | `docker inspect -f '{{.Image}}' pgvector` |
| `<version>` | the conversion release: the first release tag containing the integration branch's merge (step 1.1) | | |
| `<release>` | a staging directory (mode 0700) where step 1 prepares the new `compose.yaml`, `db-roles.sql`, `compose.override.yaml` and `.env` | | `/opt/capybara/backups/<date>-conversion/release` |
| `<offline>` | the offline bootstrap directory mounted at `/app/bootstrap` | `./bootstrap` if used | `/opt/capybara/bootstrap-offline` |
| `<credentials-dir>` | the host directory mounted as `db.extensionCredentialsDir` | | `/opt/capybara/extension-db-credentials` |
| `<backup>` | this run's backup directory, outside `<dir>`'s mounts | | `/opt/capybara/backups/<date>-conversion` |

Define once, in the `bash` shell you run the steps from (they use bash parameter expansion):

```sh
# how to reach the PostgreSQL tools as <admin>
pgx() { docker compose exec -T postgres "$@"; }        # bundled Compose (the postgres service)
pgx() { docker exec -i pgvector "$@"; }                # prod (the external container pgvector)
# read NAME from an env file, without surrounding quotes and without echoing it
envget() { grep -m1 "^$1=" "$2" | cut -d= -f2- | sed -E "s/^\"(.*)\"\$/\1/; s/^'(.*)'\$/\1/"; }
# percent-encode a value for a URL (also turns $ into %24, so Compose cannot interpolate it)
urienc() { jq -rn --arg v "$1" '$v|@uri'; }
```

Every `psql` below runs as `pgx psql -X -U <admin> -d <db> -v ON_ERROR_STOP=1` unless a step says
otherwise. The numbered sections are the steps, in order ("step 3" is section 3).

**Secrets.** Never type a password on a command line. Read one into the environment without
echoing it, use it, and unset it (`read -rs SECRET && export SECRET`, then `unset SECRET`).
Values that already exist in a file are read from there with `envget`, never displayed.

## 0. Topology check (prod: confirm before anything else)

Prod differs from the bundled Compose file: PostgreSQL is the external container `pgvector` on the
external Docker network `meta1`; its superuser is `postgres`; the bundled `postgres` and `valkey`
services sit in the profile `unused` (`compose.override.yaml`); the kernel services join `meta1`;
Redis is the container `redis` on `meta1` and the kernel uses its database 5 (with a password);
`archery-redis` is unrelated and stays untouched; `init` runs as
`docker compose run --rm --no-deps init`; `.env` does not hold `CAPYBARA_DB__MIGRATION_URL` or
`CAPYBARA_DB__EXTENSION_PROVISIONING_URL` (earlier upgrades passed them with `-e`); the owner
password lives in `/opt/capybara/secrets/rls.env`, the `postgres` password in the `pgvector`
container's environment. Confirm each fact and stop if one differs:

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
grep -cE '^CAPYBARA_DB__(MIGRATION|EXTENSION_PROVISIONING)_URL=' .env   # prod: 0
ls -ld /opt/capybara/secrets/rls.env <credentials-dir> <offline>         # all present
docker compose config --format json | jq -r '.services.init.volumes[]? | select(.target == "/app/bootstrap") | .source'
                                                       # prints <offline>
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

## 1. Preconditions, preparation and backups (before the downtime)

1. **The release.** `<version>` is the first release tag that contains the merge of the extension
   login integration branch into `main`. Find it in a checkout of `capybara-hq/core`:

   ```sh
   git fetch --tags origin
   git log --oneline --merges origin/main --grep 'extension-login' | tail -n 1   # the merge commit
   git tag --contains <merge commit> --sort=v:refname | head -n 1               # v<version>
   ```

   (or the release whose changelog lists "convert to split roles at init"). Fetch its files into
   the staging directory (prod: through the host proxy) and confirm they are the conversion
   release's:

   ```sh
   install -d -m 0700 <backup> <release>
   for f in compose.yaml db-roles.sql; do
     curl -fsSL -x http://127.0.0.1:7890 -o <release>/$f \
       "https://raw.githubusercontent.com/capybara-hq/core/v<version>/docker/$f"
   done
   curl -fsSL -x http://127.0.0.1:7890 -o <release>/bootstrap.json \
     "https://raw.githubusercontent.com/capybara-hq/core/v<version>/packages/kernel/bootstrap.json"
   grep -c 'CAPYBARA_DB__PROVISIONER_URL' <release>/compose.yaml       # at least 1
   grep -c 'extensions db-login reconcile' <release>/compose.yaml      # 1
   grep -c 'still grants CONNECT to PUBLIC' <release>/db-roles.sql     # at least 1
   ```

   Read the release notes.
2. PostgreSQL is 16 or newer (prod: 17), as step 0 showed. The master key (`CAPYBARA_MASTER_KEY`)
   stays the same through the upgrade: the new passwords are sealed with it.
3. **Offline bootstrap packages.** Prod bootstraps from `<offline>` and has no npm access from the
   containers. Stage every package the new `bootstrap.json` pins that is not there yet, checking
   each against its pinned `integrity` (sha512). Through the host proxy:

   ```sh
   jq -r '.plugins[] | select(.source == "npm") | [.npm, .version, .integrity] | @tsv' \
     <release>/bootstrap.json | while IFS=$'\t' read -r pkg version integrity; do
       file="<offline>/$(basename "$pkg")-$version.tgz"
       if [ ! -s "$file" ]; then
         curl -fsSL -x http://127.0.0.1:7890 -o "$file.part" \
           "https://registry.npmjs.org/$pkg/-/$(basename "$pkg")-$version.tgz" && mv "$file.part" "$file"
       fi
       got="sha512-$(openssl dgst -sha512 -binary "$file" | base64 -w0)"
       [ "$got" = "$integrity" ] && echo "ok $pkg@$version" || echo "MISMATCH $pkg@$version"
     done
   ```

   Every line must read `ok`; delete a mismatching file and fetch it again (a package that does
   not match its pin is never used). If the `device-docker` pin changed against the running
   release's `bootstrap.json`, pre-pull the sandbox and egress images it defaults to:

   ```sh
   tar -xzOf <offline>/plugin-device-docker-<new version>.tgz \
     | grep -aoE 'ghcr\.io/capybara-hq/capybara-sandbox(-egress)?:[A-Za-z0-9._-]+' | sort -u \
     | xargs -r -n1 docker pull
   ```

4. **Stage the new configuration** in `<release>` (nothing in `<dir>` changes before step 3):

   ```sh
   cd <dir>
   cp -a .env compose.override.yaml <release>/          # starting points, edited below
   chmod 0600 <release>/.env
   [ -z "$(tail -c1 <release>/.env)" ] || echo >> <release>/.env   # ends with a newline
   ```

   In `<release>/.env`, set `CAPYBARA_VERSION=<version>` (or remove a pin so the new compose
   default applies). The commands below then remove `CAPYBARA_DB__EXTENSIONS_URL`,
   `CAPYBARA_DB__EXTENSION_CREDENTIALS_DIR`, `CAPYBARA_DB__EXTENSION_EFFECT_RELAY_LOGIN` (the new
   release refuses them as unrecognized keys) and `CAPYBARA_DB_EXTENSIONS_PASSWORD` (the login
   step 5 removes; the old value stays in `<backup>/compose/.env`), and add the provisioner
   password and the three URLs `init` needs, generated and percent-encoded without being shown
   (percent-encoding also turns a `$` into `%24`, so Compose cannot interpolate anything in them).
   They are safe to rerun:

   ```sh
   cd <release>
   sed -i -E '/^CAPYBARA_DB__(EXTENSIONS_URL|EXTENSION_CREDENTIALS_DIR|EXTENSION_EFFECT_RELAY_LOGIN)=/d;
     /^CAPYBARA_DB_EXTENSIONS_PASSWORD=/d;
     /^CAPYBARA_DB__(PROVISIONER|MIGRATION|EXTENSION_PROVISIONING)_URL=/d' .env
   grep -q '^CAPYBARA_DB_PROVISIONER_PASSWORD=' .env ||
     printf 'CAPYBARA_DB_PROVISIONER_PASSWORD=%s\n' "$(openssl rand -hex 32)" >> .env
   printf 'CAPYBARA_DB__PROVISIONER_URL=postgres://capybara_provisioner:%s@<pghost>:5432/<db>\n' \
     "$(urienc "$(envget CAPYBARA_DB_PROVISIONER_PASSWORD .env)")" >> .env
   # the owner (capybara_owner); prod keeps its password in /opt/capybara/secrets/rls.env
   # (use the key that holds capybara_owner's password there)
   pw="$(envget CAPYBARA_DB_OWNER_PASSWORD /opt/capybara/secrets/rls.env)"
   printf 'CAPYBARA_DB__MIGRATION_URL=postgres://capybara_owner:%s@<pghost>:5432/<db>\n' \
     "$(urienc "$pw")" >> .env
   # the bootstrap administrator, for this run only (step 10 empties it before the final up)
   pw="$(docker exec pgvector printenv POSTGRES_PASSWORD)"
   printf 'CAPYBARA_DB__EXTENSION_PROVISIONING_URL=postgres://<admin>:%s@<pghost>:5432/<db>\n' \
     "$(urienc "$pw")" >> .env
   unset pw
   grep -cE '^CAPYBARA_DB__(PROVISIONER|MIGRATION|EXTENSION_PROVISIONING)_URL=' .env   # 3
   ```

   `CAPYBARA_DB__URL` stays the `capybara_runtime` URL for every kernel service, `init` included:
   the reconcile grants the relay rights on handoff tables to `init`'s `db.url` login.

   In `<release>/compose.override.yaml`, **merge** (keep the `unused` profiles, the `meta1` network,
   anchors and merge keys) `db.mode` for every kernel process and the provisioner URL for the
   worker. Put `CAPYBARA_DB__MODE` wherever the override's shared kernel environment lives, but
   keep `CAPYBARA_DB__PROVISIONER_URL` out of any shared anchor, under the worker only, so `api` and
   `gateway` never get it; remove any `CAPYBARA_DB__EXTENSIONS_URL` /
   `CAPYBARA_DB__EXTENSION_CREDENTIALS_DIR` entries and the credentials directory's volume mount:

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
   conflicting variables), and the URLs wherever that deployment keeps secrets.

   Validate the staged set, printing only modes, usernames and presence (never a password):

   ```sh
   cd <dir>
   rc() { docker compose --project-directory <dir> -f <release>/compose.yaml \
     -f <release>/compose.override.yaml --env-file <release>/.env "$@"; }
   rc config --quiet
   rc config --format json | jq -r '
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

5. **Pull the new images** with the staged files, outside the downtime (step 3's pull is then a
   no-op):

   ```sh
   rc pull init api worker gateway web
   ```

6. **The cluster rule.** Extension logins are cluster-wide roles, so every database of the cluster
   must refuse `CONNECT` to PUBLIC; the new release refuses to migrate or start otherwise. List the
   databases that still admit PUBLIC, with who granted it:

   ```sql
   SELECT d.datname, pg_get_userbyid(a.grantor) AS grantor, a.grantor = d.datdba AS by_owner
   FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
   WHERE NOT d.datistemplate AND d.datallowconn AND a.grantee = 0 AND a.privilege_type = 'CONNECT'
   ORDER BY 1;
   ```

   On prod the cluster holds `postgres`, `argus` (another team's) and `capybara`. `postgres` and
   `argus` are already closed. The expected answer is `capybara` only (`=c/capybara`, by its
   owner), which `db-roles.sql` closes in step 4. **Prod rule: if `argus` (or any database other
   than `capybara` and `postgres`) appears, stop and coordinate with its owners; never change it
   yourself.** On another deployment, the owner of a listed database grants `CONNECT` to the roles
   that use it, then revokes PUBLIC's (as the grantor shown; a superuser revokes as the owner):

   ```sql
   GRANT CONNECT ON DATABASE "<other>" TO "<role that uses it>";
   REVOKE CONNECT ON DATABASE "<other>" FROM PUBLIC;
   -- a grant by another role than the owner: SET ROLE "<grantor>"; REVOKE ...; RESET ROLE;
   ```

   `pg_hba.conf` rules are extra hardening; they do not satisfy the check, which reads the ACL.
   Record the Capybara database's owner, encoding, locale, ACL and settings (keep the output: a
   rollback in step 12 recreates the database with them):

   ```sql
   SELECT pg_get_userbyid(datdba) AS owner, pg_encoding_to_char(encoding) AS encoding,
     datlocprovider, datcollate, datctype, datacl
   FROM pg_database WHERE datname = current_database();  -- prod: capybara, ..., {=c/capybara,...}
   -- settings of the database (rolname empty) and of roles in it
   SELECT r.rolname, s.setconfig FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid = s.setrole
   WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database());
   ```

7. **Who else connects.** `db-roles.sql` (step 4) revokes PUBLIC's `CONNECT`, `CREATE` and
   `TEMPORARY` on `<db>`, so every login that is not a Capybara role and reaches `<db>` through
   PUBLIC loses access. List them (and review the server log for occasional ones, such as
   monitoring or exporters):

   ```sql
   SELECT DISTINCT a.usename FROM pg_stat_activity a
   WHERE a.datname = current_database()
     AND a.usename !~ '^cap_ext_'
     AND a.usename NOT IN ('capybara', 'capybara_owner', 'capybara_runtime', 'capybara_extensions',
       'capybara_provisioner', '<admin>');
   ```

   Grant each one `CONNECT` explicitly before step 4: `GRANT CONNECT ON DATABASE <db> TO <login>;`

8. **Inventory**, for comparison after the conversion:

   ```sql
   -- the file-era logins of this database and their extension (prod: 27); keep this mapping,
   -- step 10 uses it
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

   -- plugin schema owners (step 14 compares them after a failed conversion)
   SELECT nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace
   WHERE nspname LIKE 'plugin\_%' ORDER BY 1;

   -- the old shared extension login (prod: exists, not a superuser): step 5 removes it. Every
   -- dependency on it, in every database. Expected: only ACL entries ('a') in capybara itself
   -- (in_db capybara, or the capybara database's own ACL); prod rule: stop if any other database
   -- appears, and stop if anything is owned ('o')
   SELECT rolname, rolsuper, rolcanlogin FROM pg_roles WHERE rolname = 'capybara_extensions';
   SELECT coalesce(d.datname, '(shared)') AS in_db, s.classid::regclass AS catalog,
     CASE WHEN s.classid = 'pg_database'::regclass
       THEN (SELECT datname FROM pg_database WHERE oid = s.objid) END AS on_database,
     s.deptype, count(*)
   FROM pg_shdepend s LEFT JOIN pg_database d ON d.oid = s.dbid
   WHERE s.refobjid = to_regrole('capybara_extensions')
   GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4;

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

9. **Role snapshot** (verifiers, comments, memberships) into a 0600 file, for a rollback that
   needs to recreate a role the restore refers to:

   ```sh
   install -m 0600 /dev/null <backup>/roles-recreate.sql
   install -m 0600 /dev/null <backup>/role-memberships.txt
   pgx psql -X -U <admin> -d <db> -v ON_ERROR_STOP=1 -At -c "
     SELECT format('DO \$r\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = %L) THEN '
       'CREATE ROLE %I NOLOGIN; ALTER ROLE %I PASSWORD %L; COMMENT ON ROLE %I IS %L; END IF; END \$r\$;',
       a.rolname, a.rolname, a.rolname, a.rolpassword, a.rolname,
       shobj_description(a.oid, 'pg_authid'))
     FROM pg_authid a
     WHERE a.rolname ~ '^cap_ext_[0-9a-f]{40}\$' OR a.rolname = 'capybara_extensions'
     ORDER BY a.rolname" > <backup>/roles-recreate.sql
   pgx psql -X -U <admin> -d <db> -v ON_ERROR_STOP=1 -At -c "
     SELECT pg_get_userbyid(roleid), pg_get_userbyid(member), pg_get_userbyid(grantor),
       admin_option, inherit_option, set_option FROM pg_auth_members
     WHERE pg_get_userbyid(roleid) ~ '^cap_ext_' OR pg_get_userbyid(member) ~ '^cap_ext_'
       OR pg_get_userbyid(roleid) = 'capybara_extensions'" > <backup>/role-memberships.txt
   wc -l <backup>/roles-recreate.sql                        # prod: 28 (27 logins + capybara_extensions)
   ```

10. **Safety dump and credentials copy**, verified (step 2 takes the consistent dump):

    ```sh
    pgx pg_dump -U <admin> -d <db> -Fc > <backup>/pre-window.dump
    test -s <backup>/pre-window.dump && pgx pg_restore --list < <backup>/pre-window.dump > /dev/null \
      && echo "pre-window.dump readable"
    cp -a <credentials-dir> <backup>/credentials             # only the old release can use them
    ls <backup>/credentials | wc -l                          # prod: 27
    ```

    `pg_dump` does not contain roles or their passwords (the snapshot above does). The copied
    credentials directory is what makes a rollback to the old release possible (step 12).

## 2. Stop the writers

The downtime starts here (note the time: the abort deadline is 30 minutes from now). Old-release
replicas read the password files and would keep connecting as the old logins, so stop every
kernel role before anything changes. `web` keeps running and shows errors while the API is down.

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

Then the consistent dump, verified before anything irreversible (the rollback's `dropdb --force`
relies on it):

```sh
pgx pg_dump -U <admin> -d <db> -Fc > <backup>/window.dump
test -s <backup>/window.dump && pgx pg_restore --list < <backup>/window.dump > /dev/null \
  && echo "window.dump readable"                # stop here if this does not print
```

## 3. Install the staged files

Keep the old files for the rollback, then put the staged ones in place:

```sh
cd <dir>
install -d -m 0700 <backup>/compose
cp -a compose.yaml compose.override.yaml db-roles.sql .env <backup>/compose/   # what exists of these
cp <release>/compose.yaml <release>/db-roles.sql <release>/compose.override.yaml <dir>/
install -m 0600 <release>/.env <dir>/.env
docker compose config --quiet          # validates without printing secrets
docker compose pull                    # a no-op after step 1.5
```

## 4. Run the new `db-roles.sql` with the provisioner password

It is idempotent: existing roles keep their passwords, and an existing `capybara_provisioner`
keeps its password too (a rerun never resets it). It creates `capybara_provisioner` (`LOGIN
CREATEROLE NOINHERIT`, `CONNECT` with grant option and `CREATE` on `<db>`, `SET` on
`temp_file_limit`), revokes `CONNECT`, `CREATE` and `TEMPORARY` on `<db>` from PUBLIC and grants
`CONNECT` explicitly to `capybara_owner`, `capybara_runtime`, the provisioner and the previous
application login (`<legacy>`). It gives extension logins no `CONNECT`: the file-era ones hold
their explicit grant (step 1.8), which the conversion replaces with the provisioner's. It also
takes the runtime login's grants on plugin schemas away; the conversion and the reconcile give the
relay its grants back.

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
for the run's time. If a password shows:
- before the provisioner exists (the failed run created nothing), generate a new password into
  `.env` (replace `CAPYBARA_DB_PROVISIONER_PASSWORD` and `CAPYBARA_DB__PROVISIONER_URL` as in step
  1.4) and retry;
- once it exists, rotate it without sending the value to the server: put a new password into
  `.env` the same way, then in an interactive session (`docker exec -it pgvector psql -U postgres
  -d capybara`) run `\password capybara_provisioner` and paste it (psql computes the SCRAM verifier
  client-side), and restart whatever already uses it (`init`, `worker`).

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
export CAPYBARA_DB_PROVISIONER_PASSWORD="$(envget CAPYBARA_DB_PROVISIONER_PASSWORD .env)"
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
database step 1.6 missed: close it before step 7 (prod: if it names `argus`, stop and coordinate).
Check the ACL afterwards: `=c/...` (PUBLIC) is gone, and `capybara_provisioner=C*c/...` is there:

```sql
SELECT datacl FROM pg_database WHERE datname = current_database();
```

## 5. Close the old shared login and orphan logins (mandatory)

1. `capybara_extensions`, the shared extension login of the old release, keeps `LOGIN`, `CONNECT`
   and `CREATE` otherwise; nothing of the new release uses it. Skip this item when it does not
   exist (a deployment whose old `db.extensionsUrl` named `<legacy>` instead). Otherwise re-run the
   dependency query of step 1.8 now and continue **only** if it shows nothing owned (`o`) and no
   database other than `capybara` (prod: if `argus` or any other database appears, stop and
   coordinate; never revoke anything there). Then, as `<admin>`:

   ```sql
   REVOKE ALL ON DATABASE <db> FROM capybara_extensions;
   REVOKE USAGE ON SCHEMA public FROM capybara_extensions;
   DROP ROLE capybara_extensions;
   ```

   `DROP ROLE` refuses while any privilege or object remains and names it: revoke that named
   privilege in `<db>` and retry (never `DROP OWNED BY` here, it would drop objects). Its password
   line is already gone from the staged `.env` (step 1.4).

2. Orphan logins from step 1.8 (if any) stay usable otherwise. For each one, as `<admin>`:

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

## 6. Check the configuration and the connections (before the point of no return)

The configuration was staged and validated in step 1.4 and installed in step 3. Run the step 1.4
`jq` check once more on the live files (`docker compose config --format json | jq …`, same filter):
the same expected lines.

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
bash -o pipefail -c 'docker compose run --rm -T init 2>&1 | tee <backup>/init.log'; echo "init exit: $?"
# prod (PostgreSQL and Redis are external; no dependency to start):
bash -o pipefail -c 'docker compose run --rm -T --no-deps init 2>&1 | tee <backup>/init.log'; echo "init exit: $?"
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
      AND m.admin_option AND m.set_option AND NOT m.inherit_option); -- only the orphans of 1.8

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

The old-password test waits for step 10: a login desired `disabled` keeps `LOGIN` and its old
password until the worker reconciles it, so a test now could pass for the wrong reason.

## 9. Template database (optional hardening)

The preflight skips template databases. `template1` still accepts connections and admits PUBLIC
by default; new databases do not inherit its ACL, but an extension login could connect to it. As
optional hardening: `REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;` (superusers still connect;
`CREATE DATABASE` is unaffected).

## 10. Start the deployment

First set `CAPYBARA_DB__EXTENSION_PROVISIONING_URL` (the superuser URL) to an **empty** value in
`<dir>/.env`; do not delete the line. The database is converted and no later `init` needs it (an
`init` on a converted database never connects with that URL), no container created from here on
carries it, and an empty value also keeps a default a later release's `compose.yaml` might give
this variable from applying
(`sed -i 's/^CAPYBARA_DB__EXTENSION_PROVISIONING_URL=.*/CAPYBARA_DB__EXTENSION_PROVISIONING_URL=/' <dir>/.env`;
`docker compose config --quiet`). A later release makes split roles the Compose default; a
Compose deployment on an external database, like prod, keeps its own overrides for the `db-roles`
service (point it at the external cluster, or keep it in a profile that never runs) when it
upgrades: see [the upgrade guide](../upgrade.md). Then:

```sh
docker compose up -d                 # runs init once more: converts nothing, reconciles again
docker compose ps
docker compose logs init > <backup>/init-up.log       # keep init's output before removing it
grep -E 'Every active extension login is ready|warning: the database login of|failed:' \
  <backup>/init-up.log                                # the first, and neither of the others
```

Step 11 removes the exited `init` container once its log is kept. Then, in this order:

1. The worker settled the disabled rows, and no disabled login can log in any more:

   ```sql
   SELECT l.name, l.state, r.rolcanlogin
   FROM capybara.extension_db_logins l
   CROSS JOIN LATERAL (SELECT 'cap_ext_' || left(encode(sha256(convert_to(current_database(),
     'UTF8') || '\x00'::bytea || convert_to(l.name, 'UTF8')), 'hex'), 40) AS login) x
   LEFT JOIN pg_roles r ON r.rolname = x.login
   WHERE l.desired = 'disabled' AND (l.state <> 'disabled' OR r.rolcanlogin);   -- no rows
   ```

2. No file-era password authenticates any more, for every file in the credentials copy. The
   login of each comes from its extension name (the step 1.8 mapping); each password is passed by
   environment from its file, never shown. Connect over the network from a container on
   `<network>`, never through the server container's own socket or `127.0.0.1`, which the image
   trusts:

   ```sh
   img=$(docker inspect -f '{{.Image}}' pgvector)      # bundled: <pgimage> from the table
   for file in <backup>/credentials/*.password; do
     name="$(basename "$file" .password)"
     login="cap_ext_$(printf '%s\0%s' '<db>' "$name" | sha256sum | cut -c1-40)"
     if PGPASSWORD="$(cat "$file")" docker run --rm --network <network> -e PGPASSWORD "$img" \
         psql -h <pghost> -U "$login" -d <db> -XAtc 'select 1' > /dev/null 2>&1; then
       echo "STILL ACCEPTED: $name ($login)"
     else
       echo "rejected: $name"
     fi
   done                                       # every line "rejected" (prod: 27)
   ```

3. The extensions load and use their logins (a canary per login):

   ```sql
   -- every replica loaded every enabled extension; no db_login reason (rows of stopped replicas
   -- from before the upgrade expire with their heartbeat)
   SELECT plugin, replica_id, state, reason, detail FROM capybara.extension_replica_status
   WHERE state <> 'loaded' ORDER BY plugin;

   -- sessions per active login: an extension that uses ctx.db shows sessions of its own login
   -- (one that never touched ctx.db has none yet; cross-check it with the replica status above)
   SELECT l.name, x.login,
     (SELECT count(*) FROM pg_stat_activity a WHERE a.usename = x.login) AS sessions
   FROM capybara.extension_db_logins l
   CROSS JOIN LATERAL (SELECT 'cap_ext_' || left(encode(sha256(convert_to(current_database(),
     'UTF8') || '\x00'::bytea || convert_to(l.name, 'UTF8')), 'hex'), 40) AS login) x
   WHERE l.desired = 'active' ORDER BY sessions, l.name;
   -- no session of a login that is not an active row
   SELECT usename, count(*) FROM pg_stat_activity
   WHERE usename ~ '^cap_ext_' GROUP BY 1 ORDER BY 1;

   -- owed handoff rows drain (rerun the step 1.8 query; counts fall to zero or to parked rows)
   ```

4. No error in the logs: no `extension.db_login_not_ready`, `Database login not ready`, handoff
   health alert or `password authentication failed` for a `cap_ext_` login:

   ```sh
   docker compose logs --since 10m api worker gateway | grep -Ei 'db_login|handoff|cap_ext_.*authentication' | tail
   ```

5. Open the admin console's extension list: every extension enabled before the upgrade is running.
   Run one tool of a database-backed extension in two orgs.

## 11. Clean up

Only after step 10 is green:

1. Delete the credentials directory on the host (`<credentials-dir>`; the copy in `<backup>` stays
   with the dumps, under the same protection as the dumps, until the rollback window closes):

   ```sh
   shred -u <credentials-dir>/*.password && rmdir <credentials-dir>
   ```

2. Remove the exited `init` container (its log is in `<backup>/init-up.log`) and confirm no
   container of this project keeps the superuser URL:

   ```sh
   docker compose rm -f init
   docker compose ps -aq | xargs -r docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' \
     | grep -c '^CAPYBARA_DB__EXTENSION_PROVISIONING_URL=.'      # 0 (the empty value matches nothing)
   ```

3. Images: keep the previous release's images until the rollback window closes (the old `init`
   is needed for a rollback). Then remove only the old `ghcr.io/capybara-hq/capybara-*` tags, by
   name (`docker image rm ghcr.io/capybara-hq/capybara-api:<old version> …`). Never run
   `docker image prune -a` or `docker system prune` on this shared host.

## 12. Rollback

**Which path.** Ask the database whether the conversion committed:

```sql
SELECT mode FROM capybara.database_mode;
-- error "relation does not exist" or 'single': the conversion did not commit -> "Before the conversion"
-- 'split': the database is converted -> "After the conversion"
```

### Before the conversion

Files, `db-roles.sql`, the closed logins and the config changed, the database did not convert
(step 14's atomicity check confirms it).

1. Put the old Compose files and `.env` back from `<backup>/compose` (the old `CAPYBARA_VERSION`
   with them).
2. If step 5 dropped `capybara_extensions` and the old configuration used it, recreate it with its
   snapshotted verifier (`grep "rolname = 'capybara_extensions'" <backup>/roles-recreate.sql |
   pgx psql -X -U <admin> -d <db> -v ON_ERROR_STOP=1`), then as `<admin>`:

   ```sql
   ALTER ROLE capybara_extensions LOGIN;
   GRANT CONNECT, CREATE ON DATABASE <db> TO capybara_extensions;
   GRANT USAGE ON SCHEMA public TO capybara_extensions;
   ```

3. `db-roles.sql` took the runtime login's grants on plugin schemas away, which the old release's
   relay needs. Run the **old** release's `init` with its superuser URL, passed as it was before
   (prod: `-e CAPYBARA_DB__EXTENSION_PROVISIONING_URL` read without echo, `docker compose run
   --rm -T --no-deps …`): its transfer gives them back. Then `docker compose up -d`.
4. `ALTER ROLE capybara_provisioner NOLOGIN;` (see the end of this step for removing it).

### After the conversion

There is **no way back in place**: the marker is `split` (the old release does not know it, the
new one refuses a downgrade), the handoff tables belong to `capybara_provisioner` (the old
release's transfer refuses them), and the logins have new passwords, so **the password files no
longer work**. Restore the window dump, in this order, and start the old release only at the end:

1. `docker compose stop api worker gateway` (and keep `init` from running: no `up` yet).
2. Recreate every role the dump refers to that is gone, with its snapshotted verifier and comment
   (`pg_restore --exit-on-error` stops at the first `OWNER TO` or ACL entry for a missing role;
   recreating keeps `--exit-on-error`, so any other unexpected error still stops the restore
   instead of being skipped). The statements only create what is missing:

   ```sh
   pgx psql -X -U <admin> -d <db> -v ON_ERROR_STOP=1 < <backup>/roles-recreate.sql
   ```

3. Restore `<backup>/window.dump` (verified readable in step 2) with nothing connected. The
   database gets the owner, encoding and locale recorded in step 1.6 (prod owner: `capybara`), and
   the restore runs in one transaction:

   ```sh
   pgx dropdb -U <admin> --force <db>
   pgx createdb -U <admin> -T template0 -O <owner> -E <encoding> \
     --lc-collate=<datcollate> --lc-ctype=<datctype> <db>     # an icu provider (datlocprovider i):
                                                               # also --locale-provider=icu --icu-locale=…
   pgx pg_restore -U <admin> -d <db> --exit-on-error --single-transaction < <backup>/window.dump
   ```

   If the single-transaction restore fails with `out of shared memory` (too many locks for
   `max_locks_per_transaction`), drop and create the database again the same way and restore
   without `--single-transaction`, keeping `--exit-on-error`. Then reapply the settings step 1.6
   recorded: `ALTER DATABASE <db> SET <name> = <value>;` for each database setting and
   `ALTER ROLE <role> IN DATABASE <db> SET <name> = <value>;` for each per-role one.

4. Replay the database ACL. `createdb` gives the default one (PUBLIC `CONNECT` and `TEMPORARY`, the
   owner everything); the dump holds none. As `<admin>` on `<db>`, re-create the ACL recorded in
   step 1.6, typically:

   ```sql
   REVOKE CREATE, TEMPORARY ON DATABASE <db> FROM PUBLIC;
   -- PUBLIC CONNECT: keep it only if step 1.6 recorded it (prod: =c/capybara was present);
   -- otherwise also: REVOKE CONNECT ON DATABASE <db> FROM PUBLIC;
   GRANT CONNECT, CREATE, TEMPORARY ON DATABASE <db> TO capybara_owner;
   GRANT CONNECT ON DATABASE <db> TO capybara_runtime;
   GRANT CONNECT, CREATE ON DATABASE <db> TO capybara_extensions;   -- if step 1.6 recorded it
   -- the logins step 1.7 granted CONNECT explicitly (monitoring, exporters)
   -- every file-era login (step 1.6 recorded their grants; step 1.8 added the missing ones)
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
   -- plus any other entry step 1.6 recorded
   SELECT datacl FROM pg_database WHERE datname = current_database();
   ```

   Compare the last result with step 1.6's output entry by entry (the order may differ; grants
   recorded by another grantor than the owner are re-made as that grantor with `SET ROLE`).
5. If the old configuration used `capybara_extensions`: `ALTER ROLE capybara_extensions LOGIN;`
   (its password is the snapshotted one, the old `CAPYBARA_DB_EXTENSIONS_PASSWORD`).
6. Restore the Compose files and `.env` from `<backup>/compose` and the credentials directory from
   `<backup>/credentials`.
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
   handoff counts of step 1.8, and delete the rows you know were delivered.
9. The roles kept their new passwords (roles are not in the dump): run the old release's `init`
   with its superuser URL passed as before (prod: `-e CAPYBARA_DB__EXTENSION_PROVISIONING_URL`,
   read without echo, `docker compose run --rm -T --no-deps init`). It sets each login's verifier
   from its password file again. Then `docker compose up -d`.
10. `ALTER ROLE capybara_provisioner NOLOGIN;` right away.

**Removing `capybara_provisioner` later** (only if the conversion is abandoned): it must own
nothing (check `pg_shdepend` as in step 1.8), then, as `<admin>`:

```sql
REVOKE SET ON PARAMETER temp_file_limit FROM capybara_provisioner;
REVOKE ALL ON DATABASE <db> FROM capybara_provisioner CASCADE;
-- each membership it holds in an extension login: REVOKE <login> FROM capybara_provisioner;
DROP ROLE capybara_provisioner;
```

## 13. Expected durations

| Step | Time |
|---|---|
| 1. Preparation (before the downtime) | 30 to 60 minutes: release files, offline packages, staged config, image pulls, inventory, snapshot, safety dump |
| 2. Stop writers, consistent dump | about 1 minute plus the dump (size dependent; time `pre-window.dump` in step 1) |
| 3. Install the staged files | seconds |
| 4. and 5. `db-roles.sql`, closing logins | seconds |
| 6. Checks and probes | 1 to 2 minutes |
| 7. `init` | kernel migrations of the new release (seconds to a minute), the conversion (seconds: one transaction, 27 small schemas), bootstrap from the offline directory (seconds), the reconcile (about a second per login: under a minute for 27) |
| 8. to 10. Verify, start | 5 to 10 minutes |

Plan a 30-minute downtime (the abort deadline). The conversion's lock waits are bounded
(`lock_timeout` 30 s); a stuck `init` usually means a session still holds a plugin schema's
migration lock: something was not stopped in step 2.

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
| `relay_login` | The relay login (`db.url`'s, `capybara_runtime`) is missing or equals the extension or provisioner login. | Fix `CAPYBARA_DB__URL` in `.env` (step 1.4). |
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
guide). Confirm the conversion left nothing behind before fixing the cause:

```sql
SELECT mode FROM capybara.database_mode;                         -- single (or no table yet)
SELECT count(*) FROM capybara.extension_db_logins;               -- 0
SELECT count(*) FROM pg_auth_members
WHERE member = to_regrole('capybara_provisioner');               -- 0: no login granted to it
SELECT nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace
WHERE nspname LIKE 'plugin\_%' ORDER BY 1;                      -- as recorded in step 1.8
```

If any of these differ, stop: the failure was not inside the conversion's transaction, so read
`<backup>/init.log` and decide between the rollback and a forward fix. Otherwise fix the cause and
rerun step 7:

- `Split database roles need CONNECT revoked from PUBLIC ...`: step 1.6, the message names each
  database and the exact statements, as each grantor.
- `db.provisionerUrl is required for init in split mode`: step 1.4.
- `db.extensionProvisioningUrl must authenticate as a PostgreSQL superuser`: step 1.4 (prod: the
  URL must name `postgres`, not `capybara`).
- `Refusing to adopt the role <login>: its comment does not mark it ...`: step 1.8's login query.
- `Unexpected objects in extension schema plugin_<name>: ... (owner ...)` or `Unexpected owner ...
  for extension schema`: an object in a plugin schema belongs to a role other than the login, the
  administrator or a previous kernel login; inspect it and `ALTER ... OWNER TO <login>` or drop it.
- `Invalid handoff owner or type for plugin_<name>`: the handoff table belongs to another role
  (the extension's login, for instance) or is not a plain table; inspect before deciding.
- A config error naming `db.extensionsUrl` or `db.extensionCredentialsDir` (unrecognized key): step 1.4.

### Bootstrap fails after the conversion committed

`capybara bootstrap` (or `bootstrap approve`) runs after the conversion. If it fails (a package
download, a registry mirror), the database is already converted (marker `split`) but no login has
been reconciled yet, so every extension would stay off. Do not roll back for this: fix the cause
(registry, `CAPYBARA_PACKAGES__NPM_REGISTRY`, the offline directory) and rerun step 7. That `init`
converts nothing, bootstraps, and reconciles every login.
