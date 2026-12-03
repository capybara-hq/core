# Database roles and tenant isolation implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Status.** Draft for maintainer approval. Phase 4a is startable now under #1175.
Start the remaining tasks after approval of the [design](../specs/2026-12-01-db-roles-tenancy-design.md)
and this plan. D3 is decided.
[#1190](https://github.com/capybara-hq/core/pull/1190) merged at `d1562ebd0`.
Track exit criteria in [#1175](https://github.com/capybara-hq/core/issues/1175).
Use separate worktrees and mergeable PRs for the slices below. Allocate migration numbers
against current `origin/main` immediately before merge.

**Goal:** Enforce database identity and tenant row boundaries for kernel and extension access.

**Architecture:** Keep the owner login in the one-shot migrator, give the kernel a non-owner
runtime login, and resolve the shared extension login through `ExtensionDbIdentity`. Each
extension keeps its own scoped pool. Finish the scope audit and event ownership migration
before enabling RLS in tests and production.

**Tech Stack:** PostgreSQL 15/17, Kysely, NestJS, Docker Compose, Vitest and Testcontainers.

**Spec:** [Database roles and tenant isolation](../specs/2026-12-01-db-roles-tenancy-design.md).

## Global Constraints

- The integration scope exception list only shrinks. Keep the scope assertion after it is empty.
- Keep applied SQL immutable and assign new migration numbers against current main.
- Derive org scope from existing durable identifiers. Keep queued BullMQ and outbox payloads valid.
- Authenticate extension and kernel sessions as their own PostgreSQL login roles.
- Keep the migration owner credential out of serving processes. Use production-equivalent logins
  to verify enforcement.

## 1. Finish the integration scope audit (phase 4a, startable now)

**Files.** `packages/testing/test/integration-setup.ts`,
`packages/testing/test/integration-scope-exceptions.json`,
`tools/checks/src/cli/integration-scope.ts`, the scoped entry points under
`packages/kernel/src`, and their integration fixtures.

- [ ] Read the current main matrix report and sort remaining observations by production call site.
      Take independent PRs for identity/config/catalog, run/conversation/outbox, and
      automation/background/device/gateway paths. Use another batch for the remaining modules.
- [ ] For each shape, write a failing focused scope assertion. Scope at the production entry point,
      carrying a verified org, or use a reasoned platform lookup followed by an org scope. Make
      test-only seeds and sweeps deliberate. Check tenant-dependent cache keys and results for
      cross-org reuse. After the call site passes, remove only the exceptions owned by that fix.
- [ ] Run focused integration files and the merge-base ratchet. A final full integration run must
      have zero deferred hits and zero teardown failures. Remove the exhausted JSON list and ratchet,
      including its CI hooks and documentation. The integration assertion stays active. Prove an
      unscoped fixture query still fails at teardown when a handler catches its own errors.
- [ ] Enqueue old identifier-only job shapes in the real workers. Verify owner resolution and
      successful processing for run recovery, title/suggestion jobs, channel jobs and outbox
      consumers without adding mandatory data.

## 2. Add event ownership and schema inventory

**Files.** `packages/kernel/src/migrations`, `packages/kernel/src/db/kernel-schema.ts`,
`packages/kernel/src/conversations/event-log.ts`, `packages/kernel/src/evals/run-replay.ts`,
`packages/kernel/test/db/kernel-schema-drift.test.ts`, `packages/kernel/test/infra`,
`packages/kernel/test/container-tests.json`,
`tools/checks/src/org-filter.ts`, and `tools/checks/README.md`.

- [ ] Extend the migrated-database inventory test from #1193 in
      `packages/kernel/test/db/kernel-schema-drift.test.ts`. Keep the source scanner and
      bidirectional table/column comparison against `information_schema`. Compare org-column
      type and nullability. Keep the existing accounting for migration bookkeeping and
      temporarily retained columns. Prove omitted/extra tables and org-column/nullability
      mismatches are detected. Inspect policy presence and enforcement flags through
      `pg_catalog`. Keep the static `check:org-filter` in CI.
- [ ] Add a migration test against the previous applied schema with old events from multiple orgs.
      Expand with nullable `conversation_events.org_id`, the dark policy,
      `conversations UNIQUE (id, org_id)` and the composite foreign key. Assert a valid org
      is accepted, a wrong non-null org is rejected, and an old insert can omit the column.
- [ ] Have the app pass the persisted conversation org in the append and replay insert paths.
      Backfill from conversations and validate the FK. Test an old write after the first backfill.
      Before the next release's `NOT NULL` migration, drain old writers, backfill remaining nulls,
      and assert no orphan, mismatch or null. Benchmark realistic lock, WAL and replication costs.
- [ ] Update the event table type and audit raw, stream and replay call sites. Keep the
      transactional append path, event order and public contract. Run event and replay tests
      and the replay-evals zero-drift checks around any model-visible change.

## 3. Ordered database role and plugin PRs

### PR 3a. Prepare database identities and core migration readiness

**Files.** Docker Compose, init/CLI migrate paths, kernel config and DB startup, deploy README.

- [ ] Test fresh and populated layouts on PostgreSQL 15 and 17. Bootstrap the owner, runtime
      and `capybara_extensions` roles. Give the runtime required DML, sequence and routine
      privileges, including future core objects. Assert it cannot issue DDL, bypass RLS or
      reach plugin tables.
- [ ] Add secret, non-hot `db.migrationUrl` and `db.extensionsUrl` config. Give only the
      one-shot migration step its owner URL. Route bootstrap/admin through the runtime URL.
      Verify migration readiness read-only in serving processes and test compose and CLI startup.
      Prepare the role config before flipping production traffic in PR 3b.
- [ ] Grant the shared extension role database CONNECT and CREATE for its schemas. Revoke CREATE
      on `public` from `PUBLIC` and grant USAGE on `public` to the extension role. Add the
      catalog inventory test and prove it fails on a non-extension member or a non-pgvector
      object accessible through inherited privileges. Verify memory works with and without
      pgvector, including existing vector and array columns.
- [ ] Update the Config line in `AGENTS.md` when the URLs land. Regenerate config docs.

### PR 3b. Move extension migration and runtime connections to the shared login

**Files.** Core DB migrator, extension host, `ctx.db`, scoped dialect, test fixtures,
extension guidance and `AGENTS.md`.

- [ ] Define kernel-internal `ExtensionDbIdentity.resolve(extensionName)` to return login and
      secret connection material. Default to the shared `db.extensionsUrl` identity for every
      canonical extension name. Resolve catalog and config-declared migrations, downgrade
      journal reads and `ctx.db` pools through the interface. Test the same configured login
      for two extensions and ensure each session gets its own search path.
- [ ] In one-shot setup, transfer each known plugin schema, owned objects and migration journal
      to its resolved target login. Test the transfer first to the shared login and then, on a
      disposable database, to two different target logins to prove it can be re-run for
      [Batch 4](https://github.com/capybara-hq/core/issues/1196). Verify that unrelated objects,
      checksums and stored data survive. Keep the migration lock and publish the digest only
      after successful migrations.
- [ ] Use a bounded scoped pool per extension with its schema followed by `public` for pgvector.
      Exercise concurrent activation, failure/retry, reload and shutdown. Verify that schema
      creation and plugin SQL succeed with the shared login. Check that actual migration and
      runtime sessions cannot access kernel objects or non-pgvector objects in `public`.
- [ ] Coordinate the runtime credential flip with the new extension host. Rehearse old and new
      releases with policies dark. Retire the old serving credential after its replicas drain.
      Provide the local policy helper before official plugin migrations need it.
- [ ] Update the Extensions, Migrations and Multi-replica discipline lines in `AGENTS.md`
      as the shared role and scope take effect. Include changesets for published packages.

### PR 3c. Enforce foreign-schema migration lint and release the toolchain

**Files.** `packages/plugin-tools/src/check/migrations.ts` and related tests,
`tools/checks/README.md`, plugin migration guidance.

- [ ] Prove the new rule red with own-schema positive fixtures and foreign read/write/DDL
      cases, including quoted names. Verify aliases and comments do not produce false hits.
      Report violations as errors and keep package-review classification for other sensitive
      SQL. Document CI scope and publish the plugin-tools changeset.
- [ ] Use that toolchain for the official plugin PRs in §4. Publish those migrations before
      changing version and integrity pins in core. Validate all updated pins before enforced CI.

## 4. Land official plugin policies and update bootstrap pins

**Files.** Core extension host and fixtures. In `capybara-hq/plugins`, review policy migrations
and callbacks for collab, device-local, example-board, memory and todo. Re-run the inventory
before finalizing the list.

- [ ] Test host entry scope for tool, route, queue, gateway/event, extension-point and startup
      calls. Bind org scope from verified persisted identities, with reasoned platform scope
      for deployment callbacks. Check scope on checkout and across transaction savepoints.
- [ ] Add dark plugin org policies in new migrations. Verify device-local's null-to-org bind
      and sibling-org refusal, and cover multi-org sweeps and memory/todo callbacks. Verify
      policy presence and scope before activation under enforce.
- [ ] Run the released foreign-schema lint and each affected plugin's verification. Merge and
      publish the plugin policy PRs, then pin the released versions and integrities in core
      `packages/kernel/bootstrap.json`. Test the pinned set before enabling production RLS.

## 5. Enforce in CI, then production

**Files.** `vitest.config.ts`, test harness and roles, kernel RLS readiness, config and migrations,
`tools/dev/rls-measure.ts`, and deploy README.

- [ ] With DEFERRED empty, run `pnpm exec vitest run --project kernel-integration --project kernel-container`
      with real non-owner kernel and shared extension logins and enabled/forced policies in
      disposable databases. Test multiple schema-specific pools, two orgs and mixed-replica
      payloads. Record p95 and CPU comparisons and verify backup/restore against actual data.
- [ ] Before enabling any official plugin's policies in production, run two-organization tests
      with enforcement on and the real scoped extension pools, following device-local's bind
      test. Exercise collab's per-org drain, outbox pruning and notice sweeps, memory's embedding
      worker, context and lifecycle cleanup hooks, and todo's conversation tool and UI hooks
      for current lists and snapshots. Prove expected work completes in each org and an
      operation scoped to one org cannot read, update or clean up the sibling's rows.
- [ ] Before enabling device-local RLS, release and pin a provider that uses the authenticated
      organization from the hello connection metadata in its first connection write. Resolve
      any outstanding unowned rows before forcing the policy, then prove the real handshake
      succeeds and a sibling organization cannot read or update the connection.
- [ ] Resolve indirect ownership before activating RLS: memory's `memory_links` and
      `memory_neighbors`, device-local's `bindings`, and todo's `todos`. For each, either
      add and backfill `org_id` with an RLS policy or document and test how every read and
      write requires the applicable protected parent row. Exercise direct lookup, stale
      parents and sibling-org access in the enforced tests.
- [ ] Stage the credential and scope-ready expansion with dark policies and the nullable event
      column. Drain old event writers, complete the final backfill and apply `NOT NULL` in the
      next release. Check the official plugin migrations and PUBLIC/schema privilege inventory.
- [ ] Apply the owner migration during the normal upgrade with the serving replicas stopped.
      Roll the production enforce config after the upgrade and the credential gates pass.
      Fail readiness on bypass roles, unexpected ownership, null event orgs or missing policies. Preserve the existing rollback mode
      through the initial observation period. After one clean release, retire it as specified.
      Update the Migrations RLS phase line in `AGENTS.md` when production sequencing changes.
      Keep `db.rls` defaulted to `off` during the rollout. Set `enforce` explicitly after the
      role split and verify canaries with both orgs.

## Review Focus

- Kernel access fails for both extension migration and runtime sessions. Lint reports
  foreign-schema references, including other plugin schemas, as errors.
- The shared role and scoped pools work on fresh and existing databases. Serving processes
  never receive the owner URL.
- Old event writers can omit the org through expansion. The FK rejects new mismatches and
  the next release backfills stragglers before enforcing `NOT NULL`.
- A plugin's nullable pre-bind row is platform-scoped. A sibling org cannot read the bound
  row, including after pool and transaction reuse.
- pgvector stays in `public`. PUBLIC cannot create objects there and the inventory rejects
  any object outside an installed PostgreSQL extension.

Before each implementation PR, run `pnpm verify --fast` and
`pnpm exec vitest run <changed test files>`. Record full integration/container commands and
results for the enforcement and rollout gates. Where a published package changes, add its
changeset. New checks need red fixtures, a README entry and stated CI scope. Open issue-linked
drafts for the approved slices.
