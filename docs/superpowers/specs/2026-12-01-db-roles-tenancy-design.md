# Database roles and tenant isolation

Status: Draft for maintainer review. Follow-up to [#1175](https://github.com/capybara-hq/core/issues/1175)
and [#1185](https://github.com/capybara-hq/core/pull/1185). Core baseline `d1562ebd0`, plugins baseline
`f92dbb755`. This design extends [PostgreSQL RLS](2026-11-23-postgres-rls-design.md) through phases
4–6. Implementation requires approval of this design and its
[plan](../plans/2026-12-01-db-roles-tenancy.md).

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

Use PostgreSQL grants for schema access and the existing scoped dialect for row isolation.
A separate login per extension makes the migration and runtime credentials the same restricted
identity for that extension. Putting the schema on `search_path` supports raw SQL and normal
query-builder calls. PostgreSQL authenticates each connection directly and no shared connection
switches its role.

| Identity | Access |
| --- | --- |
| Bootstrap administrator | Creates and verifies cluster roles and database ACLs. The operator or PostgreSQL initialization owns this credential. It is absent from serving processes. |
| Kernel owner/migrator | Owns the `capybara` schema and core objects. Only the one-shot migrator logs in with this credential. The init service uses the runtime credential for bootstrap and admin creation. |
| Kernel runtime | A separate login for API, worker, gateway, and runtime CLI commands. No ownership, elevated role attributes, or membership in owner or plugin roles. Grant database connect, `capybara` usage, the required core table DML, sequence usage and routine execution. Default privileges from the owning role cover future core objects. Startup checks applied core migrations and refuses readiness if the schema is behind. |
| Extension login | Owns its canonical `plugin_<name>` schema, its application objects and migration journal. It gets database connect and privileges confined to its schema plus PostgreSQL built-ins. No access to `capybara`, another plugin schema or `public`, and no role membership, role/database creation, replication or RLS bypass. |

Remove inherited `PUBLIC` grants that would reopen these schemas or allow database-level object
creation, including grants common to databases created on older PostgreSQL versions. Confirm
effective privileges with real sessions. Owners of the extension schemas can still perform their
own DDL, so their policy protects against application mistakes. The in-process extension trust
model remains full trust. Out-of-process hosting and other child tables without `org_id` are
outside this design. [PostgreSQL schema privileges](https://www.postgresql.org/docs/15/ddl-schemas.html)

### Hot extension activation

Use a narrow, owner-installed PostgreSQL provisioner for new extension credentials. The only
privileged entry accepts the validated, approved extension identity. A catalog install uses
its committed package owner and approved snapshot. A config-declared extension uses the
configured source's validated package identity and approved snapshot. It must acquire the
same durable name binding before provisioning. The provisioner derives the canonical schema
and a deployment-specific database role identity and creates them idempotently. Detect database-cluster
role name collisions and schema truncation before touching objects. The provisioner SQL runs
under a narrowly authorized, non-login definer. It has a fixed trusted search path, quotes
identifiers, uses schema-qualified references, grants execute only to the kernel runtime,
accepts no SQL, grant target or schema names from callers, and cannot transfer existing objects
or modify established credentials. PostgreSQL versions 15 and 17 must both pass the privilege
tests before adoption. A deployment that cannot install the provisioner needs an explicit
operator setup problem, surfaced before extension activation. Managed databases have to
provide an equivalent bootstrap operation. The kernel runtime receives neither the bootstrap
nor the owner login.

Store the generated credential sealed at rest in kernel-owned data keyed by the bound extension.
On first activation, commit the role, schema and sealed record in one transaction, serialized
by extension identity. The kernel generates the secret and persists only ciphertext, while
the provisioner accepts its PostgreSQL verifier without logging it. After commit, a connection
logged in as that extension creates the host-supplied policy helper and migration journal under
the existing per-schema lock. The readiness fence stays closed until that initialization and
the reviewed migrations succeed. A crash after the role transaction reuses the committed
identity and retries initialization idempotently. Reuse the role across compatible upgrades
and reloads. Keep bindings and retained data across disable
and uninstall under current name-ownership rules. Credentials stay internal to the host and
out of logs, audits, package reviews and extension context values. Drain and close pools after
extension calls settle, including failed setup, reload and shutdown. Use a small per-extension
pool budget and a deployment-wide connection budget that includes all replicas and migration
sessions.

Bootstrap/layout migrations claim existing known plugin schemas and their own objects with the
one-shot owner or administrator. Transfer by schema inventory and expected ownership, including
tables, sequences, routines and migration journals. Reject unexpected objects, role bindings or
cross-schema dependencies for operator review. Avoid cluster-wide reassignment. The migrator
retains owner-only access for core migrations and runs extension files on standalone sessions
authenticated as that extension. The installed-path advisory lock still coordinates migration
and `migrated_sha` with a separate kernel runtime connection. Read the extension's journal for
downgrade checks with the same extension identity. A failed migration publishes no successful
digest and leaves the extension inactive.

The existing loader reads core migrations at start and the CLI migrator also visits
config-declared extensions. Change these entry points together. In the new serving process,
migration readiness is a read-only core schema check. The catalog loader and the
config-declared host both use the provisioned role for extensions. Keep standalone installs
and mixed-replica startup in the verification matrix.

### Existing pgvector data

Core migration 0123 installs pgvector in `public` when available. The memory plugin's initial
migration resolves `vector` through its search path and can create either a `vector` or
`real[]` embedding column. The vector read path uses its type, operator and functions.
Make the memory schema the only plugin schema with pgvector capability. The owner migration
moves an existing relocatable pgvector installation into the provisioned `plugin_memory`
schema, keeping type OIDs and stored values. A populated deployment pauses memory activation
and drains old memory calls across serving replicas during this cutover. The older pooled
runtime resolves raw vector operations through `public`. Continue serving other capabilities,
then move the extension once the old memory sessions are gone and before restricted memory
activation. A failed preflight or failed relocation transaction leaves the original vector
layout intact. After a successful move, verify a recall and a write under the restricted
role before resuming memory. Restoring the former layout would require draining memory again
and moving the extension back with the owner. On a fresh layout where the operator enables
pgvector for memory, bind the approved memory package owner and relocate it before the first
memory migration chooses the embedding type. Fresh activations without this database capability
use the existing array path. Keep PostgreSQL extension objects
under the administrator that manages pgvector. Keep `real[]` installs on their existing
storage. Preflight checks the actual extension and foreign dependencies. If relocating
would affect another database client or an approved extension cannot load its dependency under
the strict grants, block the affected rollout for an operator decision. Test both storage
shapes, absent pgvector and relocation on fresh and populated schemas.
[Core installation](../../../packages/kernel/src/migrations/0123_pgvector.sql)
[Memory migration](https://github.com/capybara-hq/plugins/blob/f92dbb755b4a9bcdade8ad3cf5a6cfbd3c448c8c/plugins/memory/migrations/0001_init.sql#L31-L46)
[Memory queries](https://github.com/capybara-hq/plugins/blob/f92dbb755b4a9bcdade8ad3cf5a6cfbd3c448c8c/plugins/memory/src/embed.ts#L128-L190)

## Row ownership

### Conversation events

Expand with a nullable text `org_id`, a dark `org_scope` policy using
`capybara.rls_admits(org_id)`, and a permanent insert/update invariant. The database derives the
org from the persisted conversation when absent and rejects a supplied mismatch. Its trigger
uses the kernel caller's scope and grants when reading the parent. It also protects inserts
from an older replica and direct replay inserts. Backfill from `conversations`, addressing
rows by the existing conversation/sequence identity. Verify that every event has a parent and
that the orgs match before validation, then set `NOT NULL`. Keep event identifiers, sequence,
payload, idempotency and wire fields intact. The parent org is immutable for this relation.
Choose final migration numbers against main. Measure the backfill on a realistic history and
split expand, backfill and validation if needed for lock and replication budgets.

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
and a nullable org never pass an enforcing org policy. Platform-only bootstrap rows, including
a device-local connection before binding, use the host's authenticated platform path.
Before enabling policy on that plugin, test the null-to-org bind and prove another org cannot
read or update the result.

Each extension migration that adds an `org_id` table or column ships matching read/write
policies. Official plugins add new policy migrations for existing org tables in the plugins
repository. At the reviewed head these include collab, device-local, example-board, memory,
and todo. Inspect approved third-party and declared extension inventories against the same
contract. Activation at enforce proves each org table carries the expected effective policy,
including partitioned tables, and enables and forces RLS before a replica starts using it.
Keep the helper and policy dark until all callbacks and packages pass enforcement tests.
Cross-org discovery stays a deliberate scoped host operation. Test separate login roles,
pooled scope reuse, nullable binding, legitimate platform flows, own-schema DML and refusal
on foreign-schema objects. These policies are a tenant backstop beneath the existing
application checks.

## Phases and exit criteria

1. **Phase 4a, scope audit.** Keep the integration assertion with RLS dark. Take the complete
   main report, group observed exceptions by owning entry point, and fix product boundaries
   before fixture callers. Work in waves through identity/config/catalog, runs/conversations/
   outbox, automations/background/devices/gateway, then remaining surfaces. Scope request and
   worker entry points, isolate platform discovery, seed intentional privileged fixtures
   explicitly, and include org in cache keys where results depend on it. Every batch removes
   corresponding entries, keeps the check enabled, and compares against current main. Remove
   the temporary allowlist, ratchet and reporting artifacts once the whole suite passes with
   an empty list. Keep the unscoped query failure.
2. **Phase 4b, schema and identity prerequisites.** Add the event expansion, the tenant-schema
   inventory test and test role bootstrap. A container test compares current
   `information_schema.columns` against the actual table interfaces in
   `db/kernel-schema.ts`, with both directions checked and the nullable org column types
   checked. Query `pg_catalog` separately for policy coverage and flags. Prove the comparison
   fails on an omitted table, a spurious org column and a nullability mismatch before enabling
   its CI gate. Stage deployment roles and plugin prerequisites with policies dark. Verify both
   fresh compose and rolling layout with the previous replica version operational.
3. **Phase 4c, enforcing tests.** After scope audit and plugin readiness, the integration and
   container projects set `db.rls: enforce`, enable and force actual policies in the disposable
   databases, and use real production-equivalent non-owner runtime logins. Exercise core and
   extension policies, existing queue payloads, tenant boundary writes, platform reads,
   independent pool lifetimes and two-replica activation/rolling traffic. Establish the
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
- Multi-replica discipline governs org entry points, persisted ownership and the reuse of
  existing queue/outbox payloads. Activation keeps the existing migration lock and package digest.
- Write new numbered migrations, leave applied migrations immutable, and add an org policy in
  the same migration as any new `org_id` column.
- Extension code remains in-process and trusted. The database role and RLS limits apply to its
  SQL connections and migration files. This design updates the extension schema decision in
  the earlier RLS spec.
- Add container coverage to the checked-in test list and keep every exception ratchet shrinking.
- Config fields stay in `KernelConfigSchema` with deployment metadata and regenerated docs.
  Use English for code, tests and documentation. Published packages changed by implementation
  receive changesets.
