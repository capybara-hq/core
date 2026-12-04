# Automatic extension login provisioning

Status: Draft for maintainer review (revision 2, after the 2026-12-05 review). Addendum to
[Database roles and tenant isolation](2026-12-01-db-roles-tenancy-design.md) (#1195). Maintainer
decisions 2026-12-05:
- Option A, as a short spec of its own, not folded into task 1.3c of the
  [extension permission model plan](../plans/2026-12-04-extension-permission-model.md).
- Split roles require PostgreSQL 16 or newer.
- Prod moves over through a one-time operator run.

This work unblocks split database roles and `db.rls: enforce` as the Compose default, which
closes [#1175](https://github.com/capybara-hq/core/issues/1175). Core baseline `d9b7d9027`.

## Problem

Split roles give every extension a dedicated PostgreSQL login (`cap_ext_<hash>`, #1287). Today
an operator creates each login:

- `ConfiguredExtensionDbIdentity.resolve` reads `<name>.password` from
  `db.extensionCredentialsDir`, and a missing file throws
  ([extension-db.ts](../../../packages/kernel/src/db/extension-db.ts)).
- The one-shot migrator creates the role, sets its verifier, creates the append-only handoff
  table and transfers schema ownership. It connects through `db.extensionProvisioningUrl`, which
  must be a PostgreSQL superuser:
  - [extension-role-provision.ts](../../../packages/kernel/src/db/extension-role-provision.ts)
  - [extension-handoff-schema.ts](../../../packages/kernel/src/db/extension-handoff-schema.ts)
  - [extension-schema-transfer.ts](../../../packages/kernel/src/db/extension-schema-transfer.ts)
- A newly imported or approved extension therefore needs a password file and an `init` rerun.
  On prod, 27 password files were placed by hand on 2026-12-03.

The extension host opens a `ctx.db` pool for **every** extension with server code, whether it
declares `migrations` or not (`extensionDbPool` in
[host.ts](../../../packages/kernel/src/extensions/host.ts)). So every such extension needs a
login. A Compose default with split roles would break the quickstart (installing `model-fake`
from the web) and every later marketplace import, against the zero-manual-step guarantee of plan
task 1.3f.

## Decision

In split mode the kernel provisions extension logins itself, through a dedicated non-superuser
login, and keeps the passwords sealed in PostgreSQL under the existing master-key custody.

- The credentials directory goes away.
- The superuser URL is used only by the one-shot conversion from single-login to split mode,
  under the schema migration lock, as today.
- Single-login mode is unchanged. Nothing below applies to it: no intent rows, no jobs, no start
  gate.

**Split mode** means `db.provisionerUrl` is set. The extension endpoint (host, port, database) is
derived from `db.url`, so `db.extensionsUrl` and the shared `capybara_extensions` login and its
password are removed. That is one secret fewer.

## Provisioner privilege

**One login, `capybara_provisioner`.**
- Attributes: `LOGIN NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS NOINHERIT`.
- Grants: `CONNECT` on the Capybara database, and `CREATE` there (for `CREATE SCHEMA`). Nothing on
  the `capybara` schema or any kernel table, and no membership in another role.
- `docker/db-roles.sql` creates it once, run as the bootstrap administrator, with its own
  validator. The existing validator, which rejects `CREATEROLE` and any membership, stays for the
  other roles.

**PostgreSQL 16 or newer.** Under PG16 `CREATEROLE` semantics, a role can alter, grant, drop or
`SET ROLE` to only the roles it holds `ADMIN OPTION` on, which means the roles it created or was
granted with ADMIN. PG15's `CREATEROLE` reaches every non-superuser role.
- A kernel preflight refuses split mode on a server below 16 before anything connects as an
  extension. `capybara migrate`, `init` and serving startup fail with "Split database roles need
  PostgreSQL 16 or newer (server is <version>); upgrade PostgreSQL or unset db.provisionerUrl to
  run with one login".
- The deploy guide's requirements table states PG16 for split roles next to the PG15 floor.

**What the provisioner can still do, and the guards on it.**
- `CREATEROLE` lets it create any role, cluster-wide, with `LOGIN`. A new role gets PUBLIC's
  default `CONNECT` on every database whose `CONNECT` was not revoked from PUBLIC.
  - `db-roles.sql` revokes `CONNECT` on the Capybara database from PUBLIC and grants it
    explicitly to each Capybara role.
  - The deploy guide tells operators of a shared cluster to do the same on their other databases.
- Every role the provisioner creates is created and re-asserted with `NOSUPERUSER NOCREATEDB
  NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT` and a connection limit.
- The provisioner never grants a `pg_*` predefined role or any role it did not create.
- Reconcile verifies these attributes on every run and refuses (`failed: role_attributes`) when
  they differ.
- `createrole_self_grant` stays empty. The provisioner grants itself `SET TRUE, INHERIT FALSE` on
  each login. It never inherits an extension's privileges, but can act as it for the statements
  that need it: schema creation, grants on the schema, terminating its sessions, and `DROP OWNED`.

**Schema and handoff ownership at run time** (no superuser):
1. `CREATE SCHEMA plugin_<name> AUTHORIZATION <login>`. The provisioner holds `CREATE` on the
   database and `SET` on the login.
2. As the login (`SET ROLE`), it runs `GRANT USAGE, CREATE ON SCHEMA plugin_<name> TO
   capybara_provisioner` and `GRANT USAGE ON SCHEMA plugin_<name> TO <relay login>`, then
   `RESET ROLE`.
3. As itself, it creates `plugin_<name>._capybara_effect_handoff`, so **the provisioner owns the
   handoff table**. The extension gets `INSERT (id, envelope)` only. The relay login (default
   `capybara_runtime`) gets `SELECT, DELETE` and `UPDATE (attempts, last_error, next_attempt_at,
   parked_at)`, granted by the provisioner as the table owner. The grants are the same as today's
   `provisionExtensionHandoff`.
4. The extension cannot `UPDATE` or `DELETE` owed rows, so the append-only contract of
   `ctx.outbox`, `ctx.triggers` and `ctx.inbox` holds.
   - As schema owner, the extension can still `DROP` the table, as it can today with a
     superuser-owned table. That loses owed effects but cannot forge or rewrite them.
   - Reconcile detects a missing or foreign-owned handoff and reports `failed: handoff`.
5. The provisioner has no access to `capybara`, so the job records the handoff in
   `capybara.extension_handoff_tables` in its own runtime transaction, after the provisioner
   transaction commits and before the row turns `ready`.

**Who holds the URL.** `db.provisionerUrl` (secret, not hot) reaches only `init` and the
long-running `worker` role, never `api`, `gateway` or `web`. This is a change of rule: today the
only elevated database URLs live in one-shot processes.

**Reach, stated plainly.**
- The provisioner reaches every extension's data, through `SET ROLE` to any login it created. That
  is a different reach from the runtime login's, not a narrower one.
- Any replica that holds the master key and the runtime login can also read
  `extension_db_logins` and unseal every extension password. So keeping `db.provisionerUrl` out
  of `api` does **not** bound extension-data exposure. What it bounds is role management: creating,
  altering and dropping logins.
- The deploy guide says both.

## Desired state and reconcile

`extension_db_logins` is a kernel table, deployment-wide, with no `org_id`. Its columns:
- `name` (primary key)
- `desired`: `active`, `disabled` or `purged`
- `generation`: incremented on every change of `desired` and on a manual retry
- `password_revision` and `password_sealed`
- `pending_revision` and `pending_password_sealed`, set only during rotation
- `state`: `pending`, `ready`, `disabled` or `failed`
- `error_code`, `provisioned_at`, `updated_at`

**Login names are never read from the row.** The job always derives the login from the database
name and the extension name (`cap_ext_<sha256(database, name)[0:40]>`). It refuses a role whose
marker comment (`Capybara extension login for <database>/<name>`) differs. A forged row therefore
cannot redirect provisioning to another role.

**One job type, a reconcile.**
- Every writer that changes `desired` (or retries) bumps `generation` in its transaction and owes
  `cap-extension-db-reconcile` with job id `extension-db-reconcile-<name>-<generation>`. The id
  is never reused, so a manual retry cannot collide with a held BullMQ id.
- The processor runs only under `WorkerModule`, outside transactions, holding:
  - `LockService` lock `extension-db-login:<name>`, then
  - the schema migration lock `lockMigrationSchema(plugin_<name>)` on the provisioner session, as
    the existing provisioning and handoff code does.
- It re-reads the row and brings the role, schema and handoff to the row's **current** `desired`,
  whatever event fired it. So out-of-order jobs converge: a revoke followed by a re-approve, or an
  approve followed by an uninstall, ends in the latest desired state. A job whose generation is
  older than the row's still reconciles to the current state, which makes it harmless.

**Steps by desired state.**
- `active`: create or verify the role (attributes, marker, limits, defaults, `LOGIN`), the
  verifier for `password_revision`, the schema, the grants and the handoff. Record the handoff
  table, then set `ready`.
- `disabled`: set `NOLOGIN`, then terminate the login's sessions. `pg_terminate_backend` needs
  `has_privs_of_role`, which a SET-only grant does not give, so the job runs `SET ROLE <login>`,
  terminates as the login, then `RESET ROLE`. It keeps the schema and sets `disabled`.
- `purged`: only when the confirmation below exists.
  1. Settle owed handoff rows: the relay drains them, or after the retention window they are
     parked and exported to the audit trail.
  2. `SET ROLE <login>`, `DROP OWNED BY <login>`, `DROP SCHEMA plugin_<name> CASCADE`.
  3. `RESET ROLE`, `DROP ROLE`, and delete the row.
  4. The job refuses when the role owns objects outside its schema, and lists them.

**Purge needs a separate durable confirmation.** `desired = purged` alone never purges. The job
also requires both of these, and treats either missing as `failed: purge_unconfirmed`:
- the extension is absent from `extension_installs` and from the catalog;
- a row in a new deployment-wide table `extension_data_purges` (name, requested_by,
  confirmed_at, audit id). Only the super admin's confirmed "uninstall and delete data" action
  writes it, in its own transaction and with its own audit event. Nothing drops an extension
  schema today, and org erasure (`data_erasure_requests`) deletes one org's rows only and never
  purges a schema.

A compromised runtime login can already delete kernel data and write such records. This guard
stops an accidental or forged single row from dropping data, not an attacker who holds the runtime
login.

**When desired changes, given shadow mode (plan task 1.3e).** Until enforcement turns on at
task 1.5a, revocation of individual keys stays out of the database.
- `active` is set when an extension gains a grant: task 1.3a approval, task 1.3c bootstrap
  approve, or the conversion below.
- `disabled` is set on uninstall that retains data, and on the super admin disabling the extension
  deployment-wide.
- A whole-grant revocation, or one that removes database use, sets `disabled` only once task 1.5a
  enforcement is on.
- `purged` is set only by the confirmed "uninstall and delete data" action.

**The start gate (split mode only).** An extension whose row is not `ready` stays off. The admin
extension page shows "Database login not ready" (zh 数据库登录尚未就绪) with the cause and a retry
action for the super admin, which bumps `generation`. Failures never fall back to another login.

**Bootstrap at init.** `init` holds the provisioner URL. It reconciles the bootstrap extensions
synchronously after `capybara migrate` and `bootstrap approve`, so the first `docker compose up`
serves with every builtin extension's login ready.

## Password lifecycle

**Generation.** 32 random bytes, base64url, generated in the worker. The role gets a SCRAM
verifier computed client-side (the existing `scramVerifier`), so the plaintext never appears in a
SQL statement or a server log.

**Custody.** The password is sealed with the kernel keyring (`ctx/secrets.ts`, AES-GCM,
`masterKey` and `masterKeyPrevious`). The AAD
`capybara:extension-db-login:<name>:<login>:<revision>` binds the ciphertext to its extension,
login and revision. Rewrap covers the table. The password is never logged, audited, returned by
an API or Platform operation, or placed in a job payload. Audit records `extension.db_login.*`
with the extension name, login and revision only.

**Rotation is intent first.** It is triggered by `capybara extensions db-login rotate <name>` (an
operator CLI in the worker or init context) or by reconcile re-enabling a disabled login.
1. Runtime transaction: seal a new password as `pending_revision = password_revision + 1`, bump
   `generation`, owe the reconcile, commit.
2. Reconcile (provisioner): `ALTER ROLE … PASSWORD <verifier of the pending password>`.
3. Runtime transaction: promote the pending fields to current, clear pending, and stay `ready`.
4. A crash between 2 and 3 leaves pending set. The next reconcile connects with the pending
   password: if that works it promotes, otherwise it repeats step 2. A crash before 2 leaves the
   old password valid, and the pending one is re-applied.

**Replicas.**
- Pools are keyed by `(name, password_revision)`. A promotion publishes a bus hint after commit
  (`extension-db-login-changed`), and each replica rebuilds that extension's pool and drains the
  old one. `ALTER ROLE … PASSWORD` does not end live sessions, so existing connections finish.
- If the hint is lost, a connection that fails authentication (SQLSTATE `28P01`) makes the
  replica re-read the row, try the current password, then the pending one, rebuild, and retry
  once.

**Isolated tier.** The host owns the credential. The per-lane database gateway receives it over
the existing private RPC at lane start, and receives a credential update on the same channel when
the host rebuilds the pool. New connections use it, and old ones drain. The extension process
never receives the password.

## Conversion: single login to split mode, including prod

Moving a deployment into split mode is a supported transition, not a replaced format. The one-shot
conversion stays: `transferKnownExtensionSchemas`, under the schema migration lock, run by `init`
with the bootstrap administrator URL. It changes in three ways:
- It creates (or, for existing `cap_ext_*` roles with the right marker, adopts) each extension's
  login and grants it to `capybara_provisioner` `WITH ADMIN OPTION, SET TRUE, INHERIT FALSE`.
- It transfers each existing plugin schema to its login and hands the handoff table to the
  provisioner, as today.
- It writes `extension_db_logins` rows with `desired = active` and owes a reconcile. The
  reconcile rotates every login to a kernel-generated sealed password.

The credentials directory is not read. Existing roles get new passwords through rotation.

**Prod** (split already, with 27 file-based logins): one `init` run with the bootstrap
administrator URL and the new release performs exactly this conversion. Then the operator deletes
the credentials directory and the superuser URL. Writers stop for the usual stop, init, up flow,
because old-release replicas still read the files.

**Existing Compose deployments in single-login mode** move by the same path when the Compose
follow-up enables split mode: `db-roles` (superuser) and the conversion in `init` on the next
`up`. That means the superuser URL stays available to Compose `init`; the Compose image already
has it, as `POSTGRES_USER`.

## Tests

**Container, real PG17, provisioner without superuser.**
- Provision, idempotent repeat, rotate, disable, re-enable, purge with confirmation.
- A provisioned login cannot `UPDATE` or `DELETE` handoff rows, and the relay login can.
- Terminating sessions works through `SET ROLE`.
- Negative cases: the provisioner cannot alter `capybara_runtime`, `capybara_owner` or an
  unadopted role; cannot read `capybara.*`; cannot create a child role with `CREATEROLE`,
  `BYPASSRLS`, `REPLICATION` or `SUPERUSER`; cannot `GRANT pg_*`.
- On `postgres:15`, the kernel preflight refuses split mode and single-login mode starts.

**Crash and order.**
- A crash between `ALTER ROLE` and the promotion recovers.
- Out-of-order revoke and re-approve, and approve then uninstall, converge to the latest desired
  state.
- A stale job is harmless.
- A forged row (another login name, `desired = purged` without confirmation) cannot redirect the
  login or force a purge.

**Replicas.**
- Dual-replica: two workers racing one reconcile.
- A replica refreshes its pool after rotation, through both the hint and the `28P01` fallback.
- The isolated tier connects with a provisioned login and survives a rotation.

**Modes.** Single-login mode is unchanged: no rows, no jobs, no start gate.

**The existing tenancy suites run on provisioned logins:** the plugin two-org enforce tests and
the kernel enforce tests. A log-capture test proves no password is ever logged.

**Compose smoke.** A fresh quickstart `up` with split roles and `enforce`. `model-fake` installs
from the web with no manual step, and an imported extension becomes ready without an `init`
rerun. A single-login volume converts on `up`.

## Quickstart and the Compose default

Once this lands, the follow-up PR makes split roles plus `db.rls: enforce` the Compose default.
- The `db-roles` one-shot runs on every `up`. It is idempotent.
- `init` uses the owner URL, the provisioner URL and, for the conversion, the bootstrap
  administrator URL.
- The worker gets the provisioner URL.
- Serving uses `capybara_runtime`.

The quickstart's existing single `.env` block gains three generated lines
(`CAPYBARA_DB_OWNER_PASSWORD`, `CAPYBARA_DB_RUNTIME_PASSWORD`,
`CAPYBARA_DB_PROVISIONER_PASSWORD`), with no new step. That PR closes #1175.

## Documents to change or remove

- `docs/deploy/README.md:344-391`: the operator provisioning, credentials directory and
  watchdog-credential steps are replaced by the provisioner and the conversion.
- `docs/deploy/README.md:944`: the related config row.
- `docs/deploy/release.md:315` and `docs/deploy/upgrade.md:248`: the provisioning notes. They are
  rewritten in the PR that removes the credentials directory (plan task 3) and the PR that
  changes the conversion (plan task 5).

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note. (This is the
  spec-template rule. Here it means the credentials directory is removed outright, while the
  single-login to split-mode conversion stays as a supported transition.)
- **Migrations**, rewritten in three sentences:
  - Today: "With `db.extensionsUrl` set, each plugin schema and its journal belong to its
    dedicated extension login. Only the one-shot operator provisions roles and transfers schema
    ownership. The one-shot migrator validates and transfers existing schema ownership under the
    schema migration lock."
  - New: in split mode (`db.provisionerUrl`), the worker's reconcile provisions each extension
    login through `capybara_provisioner` (PG16+ `CREATEROLE`, only roles it holds ADMIN on),
    intent first, under the extension lock and the schema migration lock.
  - New: the provisioner owns each handoff table.
  - New: only the one-shot conversion (bootstrap administrator) transfers existing schema
    ownership, under the schema migration lock.
- **Config:**
  - Add `db.provisionerUrl` (secret, not hot). This is the first elevated database URL held by a
    long-running role (`worker`), besides `init`.
  - Remove `db.extensionsUrl`, `db.extensionCredentialsDir` and the shared `capybara_extensions`
    login. The extension endpoint derives from `db.url`.
  - `db.extensionProvisioningUrl` stays for the conversion only.
- **Extensions:** "Split `ctx.db` pools authenticate directly as the resolved extension login"
  gains: whose kernel-generated password is sealed in PostgreSQL and rotated intent first. In
  split mode, an extension without a ready login stays off.
- **Multi-replica discipline:** no change in rule. The reconcile follows intent first, a
  never-reused job id, `LockService` and the schema lock.
