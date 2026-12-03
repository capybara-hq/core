# Database roles and tenant isolation

Status: Draft for maintainer review. Follow-up to [#1175](https://github.com/capybara-hq/core/issues/1175)
and [#1185](https://github.com/capybara-hq/core/pull/1185). Core baseline `d1562ebd0`, plugins baseline
`f92dbb755`. This design extends [PostgreSQL RLS](2026-11-23-postgres-rls-design.md) through phases
4–6. Phase 4a is startable now under #1175. Further implementation requires approval of this
design and its [plan](../plans/2026-12-01-db-roles-tenancy.md).

## Evidence

- `db.rls` defaults to `off` in
  [the config schema](../../../packages/kernel/src/config/schema.ts#L387-L395). Migration
  [0182](../../../packages/kernel/src/migrations/0182_rls_policies.sql#L1-L17) creates policies
  without enabling them. The [startup check](../../../packages/kernel/src/infra/database/rls-role.ts)
  diagnoses roles that bypass RLS and tables with inactive policies. Compose uses the same
  `capybara` superuser for init and for API, worker and gateway.
  [Compose environment and database](../../../docker/compose.yaml#L43-L99)
- [#1185](https://github.com/capybara-hq/core/pull/1185) installed the checkout-level scope
  assertion across integration in `scoped` mode. Its
  [setup](../../../packages/testing/test/integration-setup.ts) records exceptions by test file
  and query signature. It fails on unexpected hits at suite teardown. The issue records the
  starting baseline of 7,848 entries over 1,355 shapes. Use the checked-in ratchet and the latest
  complete main report to measure what remains. The SQL check takes its table inventory from
  [`db/kernel-schema.ts`](../../../packages/kernel/src/db/kernel-schema.ts).
- `conversation_events` has `conversation_id` and no `org_id`. The note in
  [migration 0196](../../../packages/kernel/src/migrations/0196_conversation_events_compaction_summary_idx.sql#L1-L8)
  and the [table interface](../../../packages/kernel/src/db/kernel-schema.ts#L612-L621) agree.
  The ordinary [append path](../../../packages/kernel/src/conversations/event-log.ts#L630-L655)
  and [full-run replay](../../../packages/kernel/src/evals/run-replay.ts#L240-L255) both write it.
- `ctx.db` wraps the shared PostgreSQL pool with `withSchema(pluginSchemaName(name))`.
  [Context construction](../../../packages/kernel/src/ctx/create-ctx.ts#L1128-L1132)
  Catalog extension SQL runs from the kernel URL in
  [`ensureMigrated`](../../../packages/kernel/src/extensions/migrate-lock.ts#L75-L98). The
  [config-declared host path](../../../packages/kernel/src/extensions/host.ts#L320-L338) has
  the same credential. A schema prefix or a search path controls name resolution. PostgreSQL
  privileges determine access.
- **Migration check result.** A text-only fixture at the core baseline gave zero findings from
  `checkSql` for both an own-schema no-op update and a qualified cross-schema no-op update.
  A non-idempotent create control reported `idempotent`. Package review returned no warning
  for the own-schema control and one sensitive `foreign_schema` warning for the cross-schema
  update. The reviewed hash records the warning and permits super admin confirmation.
  `migrate` sets the search path and sends the file SQL to PostgreSQL without its own schema
  refusal. The probe parsed SQL strings and executed no database statement.
  [Lint](../../../packages/plugin-tools/src/check/migrations.ts#L29-L80)
  [Review](../../../packages/kernel/src/extensions/permission-view.ts#L548-L578)
  [Catalog](../../../packages/kernel/src/catalog/plugin-import.ts#L2257-L2285)
  [Migrator](../../../packages/kernel/src/db/migrator.ts#L139-L151)

## Database identities

Use PostgreSQL grants for access between kernel and extension schemas and the scoped dialect
for tenant rows. The one-shot migrator uses the kernel owner URL for core DDL. Serving processes
receive the runtime URL and the extensions URL, both secret, non-hot configuration. Use
`db.url` for the runtime, `db.migrationUrl` for the owner, and `db.extensionsUrl` for the shared
extension role. Only the one-shot migration environment receives the owner URL. PostgreSQL
authenticates each connection directly. No shared connection changes role.

| Identity | Access |
| --- | --- |
| Bootstrap administrator | Creates roles and verifies database ACLs before app startup. Its credential stays with PostgreSQL initialization or the external database operator. |
| Kernel owner/migrator | Owns the `capybara` schema and core objects. Only the one-shot migrator uses this login. Bootstrap and admin initialization use the runtime identity. |
| Kernel runtime | A non-superuser, non-owner, non-BYPASSRLS login for API, worker, gateway and runtime CLI. Grant required core DML, routine execution and sequence usage, including defaults for future core objects. No plugin schema access or elevated role membership. Startup checks the core migration head read-only. |
| `capybara_extensions` | Shared login for extension migrations and `ctx.db`. Owns all `plugin_*` schemas, application objects and migration journals. Grant database CONNECT and CREATE so the host can create new plugin schemas. Grant USAGE on `public` for pgvector only. No access to `capybara` or other objects in `public`, and no superuser, BYPASSRLS, role creation or owner/runtime role membership. |

### D3. Shared in-process extension login (decided)

Use one `capybara_extensions` login. It owns all `plugin_*` schemas and has database CREATE
for new schemas. Use one scoped pool per extension and set its `search_path` to the
extension's schema followed by `public` for pgvector. Pool separation controls name
resolution and tenant scope. The shared login separates extension SQL from kernel SQL
and can access other plugin schemas it owns. In-process extensions remain fully trusted.

Put credential lookup behind a kernel-internal `ExtensionDbIdentity` interface.
Its `resolve(extensionName)` method accepts the canonical extension name and returns the
database login and secret connection material for that extension. It returns the same
configured `db.extensionsUrl` identity for every extension in this batch. Catalog install,
config-declared startup, migration and downgrade journal access, and `ctx.db` pool creation
all resolve through this interface. Keep credentials in the host. Use existing package
approval and name ownership rules, without a provisioner or per-extension credential store.

In the one-shot owner/bootstrap workflow, validate schema, object and journal ownership
and transfer each known schema and its owned objects to the target login supplied for
that extension. Use the same schema-scoped transfer when
[Batch 4's out-of-process tier](https://github.com/capybara-hq/core/issues/1196) changes
the identity resolver to individual extension logins. Validate existing ownership, refuse
unexpected objects and avoid cluster-wide reassignment. Preserve migration checksums and
use the existing migration lock and install digest. Failed migration leaves the extension
inactive without publishing a digest. Drain and close the pool before changing its identity,
and close bounded pools after calls settle on reload, disable, failed startup and shutdown.

### pgvector and the public schema

Keep pgvector in `public` and leave existing `vector` and `real[]` storage intact. Revoke `CREATE`
on `public` from `PUBLIC`. Grant `USAGE` to the extension role, with no direct `CREATE` grant or
elevated membership. Schema USAGE allows lookup of pgvector. Check effective object privileges
separately, including privileges inherited from `PUBLIC`, so the shared login can use pgvector's
required types, functions and operators and cannot access other objects in `public`. Keep
`public` operator-managed. Inventory catalog objects including functions, operators and types
through `pg_depend`. Fail on any object outside an installed PostgreSQL extension or any
non-pgvector object accessible to the extension login. Verify memory read and write behavior for existing vector and array storage and for
a fresh database with and without pgvector.
[Core installation](../../../packages/kernel/src/migrations/0123_pgvector.sql)

### Extension migration lint

Make `capybara-plugin check` emit an error for foreign-schema references in plugin migration SQL.
The rule applies to reads as well as writes and recognizes quoted identifiers and common DDL/DML
forms. Permit unqualified names and the plugin's own schema. Preserve the narrow use of built-in
PostgreSQL objects and resolve pgvector via the controlled `public` search path.
Use fixtures that fail before the rule lands and record the rule and CI scope in
`tools/checks/README.md`. Package review exempts only a byte-for-byte copy of the local
`rls_admits` statement that the host installs. Every other function definition keeps its
review warning. The static check complements the PostgreSQL privilege boundary and cannot
establish isolation between schemas owned by the shared login.

## Row ownership

### Conversation events

In the expansion migration add `UNIQUE (id, org_id)` on `conversations`, nullable `org_id` on
`conversation_events`, a composite foreign key `(conversation_id, org_id)` referencing
`conversations(id, org_id)`, and the dark `org_scope` policy. The app passes the org from
the persisted conversation in its append and replay insert paths. The foreign key rejects
mismatched non-null owners. Old writers can omit the nullable column during overlap. Preserve
the existing conversation reference and deletion behavior.

Backfill from `conversations` using the existing event identity. Check for missing or mismatched
parents and validate the foreign key. After old writers have drained, run a final backfill for
rows written during overlap and prove no nulls remain. Apply `NOT NULL` in the next release,
before enabling event RLS. Keep identifiers, sequence, payload, idempotency and wire fields intact.
Measure locks, WAL and replication against a realistic history and allocate numbers at merge.

Audit every event append, read, stream, replay and platform maintenance path with the new org
inventory. Where async consumers start with only a conversation or run ID, resolve its owner
through the narrow existing platform lookup and enter that org before reading or appending.
Queued identifiers and outbox data stay stable. Prove that a pre-expand row and an old-writer
insert after expand produce the same ownership and ordering as a new app write. The two-org
enforcement test checks raw and query-builder reads, cross-org write rejection, policy
predicate and null handling, and replay history.

### Extension org tables

Use a per-plugin copy of the trusted scoped policy predicate in the plugin schema. The helper
uses the same mode and scope settings as the core helper without cross-schema grants. Reuse
the scope-aware driver on extension pools. Resolve scope from verified host entry points
(tools, RPC handlers, routes, and jobs), with reasoned platform scope for actual deployment
work. Establish platform scope on startup and migration sessions explicitly. Re-scope after
connection checkout and through transactions, including savepoint rollback. An unscoped session
and a nullable org never pass an enforcing org policy. Extension queue producers preserve the
caller's scope in kernel-owned job options. Workers ignore the extension's data for scope and
run older jobs without recorded scope unscoped. Lifecycle hook workers recover the organization
from the original kernel-owned queued payload before calling an extension.

The gateway resolves the device credential and calls hello, frame and disconnect handlers in
that organization's scope. Connection metadata supplies the authenticated organization so
the provider can write an owned row from the first hello. Before enabling device-local RLS,
ship that change in the provider and verify that a sibling organization cannot read or update
the resulting row. Keep the policy dark while any serving provider still creates unowned rows.

Each extension migration that adds an `org_id` table or column ships matching read/write
policies. Official plugins add new policy migrations for existing org tables in the plugins
repository. At the reviewed head these include collab, device-local, example-board, memory,
and todo. Inspect approved third-party and declared extension inventories against the same
contract. Activation at enforce proves each org table carries the expected effective policy,
including partitioned tables, and enables and forces RLS before a replica starts using it.
Keep the helper and policy dark until all callbacks and packages pass enforcement tests.
Cross-org discovery stays a deliberate scoped host operation. Test separate kernel and extension logins,
pooled scope reuse, nullable binding, legitimate platform flows, own-schema DML and refusal
on kernel objects. Test the foreign-schema lint separately from the login grants. These policies are a tenant backstop beneath the existing
application checks.

## Phases and exit criteria

1. **Phase 4a, scope audit. Startable now.** This work is independent of D3 and can land under
   [#1175](https://github.com/capybara-hq/core/issues/1175). Keep the integration assertion with RLS dark. Take the complete
   main report, group observed exceptions by owning entry point, and fix product boundaries
   before fixture callers. Work in waves through identity/config/catalog, runs/conversations/
   outbox, automations/background/devices/gateway, then remaining surfaces. Scope request and
   worker entry points, isolate platform discovery, seed intentional privileged fixtures
   explicitly, and include org in cache keys where results depend on it. Every batch removes
   corresponding entries, keeps the check enabled, and compares against current main. Remove
   the temporary allowlist, ratchet and reporting artifacts once the whole suite passes with
   an empty list. Keep the unscoped query failure.
2. **Phase 4b, schema and identity prerequisites.** Add the event expansion, the tenant-schema
   inventory test and test role bootstrap. [#1193](https://github.com/capybara-hq/core/pull/1193) has
   landed the [schema drift container test](../../../packages/kernel/test/db/kernel-schema-drift.test.ts)
   on main. Reuse its bidirectional comparison of `information_schema.columns` against the
   table interfaces in `db/kernel-schema.ts` and extend coverage of org-column types and nullability. Query `pg_catalog` separately for policy coverage and flags. Prove the comparison
   fails on an omitted table, a spurious org column and a nullability mismatch before enabling
   its CI gate. Stage deployment roles and plugin prerequisites with policies dark. Verify both
   fresh compose and rolling layout with the previous replica version operational.
3. **Phase 4c, enforcing tests.** After scope audit and plugin readiness, the integration and
   container projects set `db.rls: enforce`, enable and force actual policies in the disposable
   databases, and use real production-equivalent non-owner runtime logins. Exercise core and
   extension policies, existing queue payloads, tenant boundary writes, platform reads,
   per-extension pool lifetimes and two-replica activation/rolling traffic. Establish the
   original RLS spec's measured p95/CPU bars before production activation.
4. **Phases 5 and 6, production activation.** The non-superuser, non-owner runtime role is a
   prerequisite for enforce. Roll credential and scope-ready application processes with all
   policies dark and verified. While the old serving version remains, keep its existing
   credential functional and pause extension package changes that require a new owner.
   Retire the previous serving credential and sessions once all serving roles have moved.
   Switch `ENABLE` and `FORCE` on through the owner migration and roll the enforce config.
   Enforcing readiness requires non-bypass roles, current policy layout, and complete org
   population. Check all replicas are on enforce and validate canaries before calling rollout
   complete. Keep the preexisting scoped rollback setting during initial observation. Remove
   the switch after one clean release per the original spec, keeping missing scope fail closed.
   Record locks, restore validation and production operating guidance in the deployment README.

The deployed guide documents role provisioning, grants, migration entry points, health checks,
session-capable database connectivity and backup/restore under RLS for the supported setup.
The runtime fails closed when required role or policy health is absent in enforce mode.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- **Migrations**, the line that sets the tenant policy in the same migration and says “RLS stays
  disabled until phase 5” changes to require the event ownership contract and enforcing CI before
  enabling RLS in production. Specify plugin org policies and the extension schema owner for
  migrations.
- **Extensions**, document that `ctx.db` and extension migration sessions use
  `capybara_extensions` under D3 and that the shared role owns `plugin_*`. The host resolves credentials through `ExtensionDbIdentity`. Each pool has a schema-specific
  search path.
- **Config**, document the new secret, non-hot DB URLs and which processes receive each credential.
- **Multi-replica discipline**, extend the line about scoping every connection to extension pools.
  Keep existing job and outbox payloads and derive tenant scope at persisted entry points.
- Make the corresponding `AGENTS.md` and area-skill edits in the implementing PRs as each rule
  takes effect. Keep applied SQL immutable, register new container coverage and lint checks, and
  shrink the existing exception list.
