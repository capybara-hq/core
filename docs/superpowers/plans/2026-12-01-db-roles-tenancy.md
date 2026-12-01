# Database roles and tenant isolation implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Status.** Draft for maintainer approval. Start implementation only after the
[design](../specs/2026-12-01-db-roles-tenancy-design.md) and this plan are approved.
[#1190](https://github.com/capybara-hq/core/pull/1190) merged at `d1562ebd0`.
Track exit criteria in [#1175](https://github.com/capybara-hq/core/issues/1175).
Use separate worktrees and mergeable PRs for the slices below. Allocate migration numbers
against current `origin/main` immediately before merge.

**Goal:** Enforce database identity and tenant row boundaries for kernel and extension access.

**Architecture:** Keep the owner login in the one-shot migrator, give the kernel a non-owner
runtime login, and provision a separate login and pool for each extension. Finish the scope audit
and event ownership migration before enabling RLS in tests and production.

**Tech Stack:** PostgreSQL 15/17, Kysely, NestJS, Docker Compose, Vitest and Testcontainers.

**Spec:** [Database roles and tenant isolation](../specs/2026-12-01-db-roles-tenancy-design.md).

## Global Constraints

- The integration scope exception list only shrinks. Keep the scope assertion after it is empty.
- Keep applied SQL immutable and assign new migration numbers against current main.
- Derive org scope from existing durable identifiers. Keep queued BullMQ and outbox payloads valid.
- Authenticate extension and kernel sessions as their own PostgreSQL login roles.
- Keep the migration owner credential out of serving processes. Use production-equivalent logins
  to verify enforcement.

## 1. Finish the integration scope audit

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
`packages/kernel/test/infra`, `packages/kernel/test/container-tests.json`,
`tools/checks/src/org-filter.ts`, and `tools/checks/README.md`.

- [ ] Add a container test against a freshly fully migrated database. Extract the full
      `KernelDatabase` table mapping and the org-column shape from source with the TypeScript
      compiler, and diff base table and org-column sets in both directions against
      `information_schema`. Compare org-column type and nullability. Account explicitly for
      migration bookkeeping and non-table relations. Report stable, sorted missing, extra and
      mismatched entries. Exercise deliberate omitted/extra table and org-column/nullability
      differences before relying on it. Inspect policies and enforcement flags via `pg_catalog`.
      Keep `check:org-filter` as the cheap full-tree check.
- [ ] Add a migration test against the previous applied schema. Seed multiple orgs with old
      events and data used by replay. Apply the expand migration for nullable `org_id`, the
      parent-derived invariant, and the dark `org_scope` policy in one transaction. Exercise a
      mixed-version insert that omits `org_id` before running the backfill.
- [ ] Backfill from the persisted conversation, verify missing and mismatched org count is zero,
      then validate and require `NOT NULL` in the consecutive migration(s). Benchmark realistic
      histories and record lock, WAL and replication costs before picking batch size. Add an
      inventory failure and foreign-org write assertion for an incorrect event owner.
- [ ] Update the event table type and static filter sites. Keep the one transactional event
      append path, sequence ordering, hashes and public contract. Audit raw/event stream/replay
      entry points before changing defaults. Run changed event and replay tests and the
      replay-evals zero-drift checks before and after any model-visible change.

## 3. Split PostgreSQL credentials and provision extension identities

**Files.** `docker/compose.yaml`, `docker/compose.dev.yaml`, `docker/.env.example`,
`docker/test/compose-smoke.sh`, `docs/deploy/README.md`, Docker/CLI deployment entry points,
`packages/kernel/src/{config,db,lifecycle,extensions,ctx}`, and
`apps/capybara/src/commands/migrate.ts`.

- [ ] Add role bootstrap tests for PostgreSQL 15 and 17. Start from the compose superuser layout
      and from a fresh database. Assert the runtime role can do needed core DML and advisory locks
      but cannot issue DDL, create roles/database, bypass row policies or access plugin contents.
      Assert default privileges on a core object created by the owner after initial setup.
- [ ] Separate one-shot owner login from runtime URL and process environment. Change serving
      startup to verify the core migration head read-only. Point CLI migrations at owner
      credentials for kernel DDL and bootstrap/admin commands at runtime credentials.
      Wire the Docker init, development and smoke paths. Keep bootstrap administrator secrets
      outside ordinary migration and serving environments. If adding validated db config fields,
      set secret/non-hot metadata and run `pnpm gen:config-docs`.
- [ ] Add the fixed, owner-installed role provisioner and the sealed committed identity record.
      Validate package/snapshot binding for both catalog and config-declared inputs. Commit role,
      schema and sealed record together, then create the helper and journal with the extension
      login under the existing lock. Race provisioning across two replicas and stop one process
      between the transactions. Test idempotent retry, rollback of role creation, name collisions,
      rejected binding changes, absent privilege and denied cross-schema access.
- [ ] Move existing plugin schema and application objects by a validated inventory in the
      one-shot setup. Document the privileges needed for the broker on external PostgreSQL.
      Run a populated-layout test with an already applied migration journal and a subsequent
      unapplied file. Verify checksums and old data survive. Assign credentials per plugin,
      pass the new role directly to the isolated migrator/client and `ctx.db`, and set its safe
      default search path. Use the proper extension session for downgrade journal checks.
- [ ] Wire installed, configured and CLI paths to the same identity service. Keep the existing
      per-plugin migration lock and publish `migrated_sha` only after all files succeed.
      Confirm two replicas can retry after failure, and rolling traffic continues across
      ownership changes. Add a positive same-schema raw SQL probe and negative qualified
      attempts in both the actual context and migration session against disposable test
      schemas. Positive syntax lint and warning behavior remain documented.
- [ ] Manage one bounded runtime pool per loaded extension, plus a short-lived standalone
      migration client. Test drain during reload, failed load, disable and process stop.
      Verify no credential in logs/audits or returned context and no shared-pool role switch.

## 4. Calibrate plugin tenant scope and pgvector

**Files.** Core scoped dialect, extension host and fixture migrations. In
`capybara-hq/plugins`, policy migrations and callback tests for collab, device-local,
example-board, memory and todo. Re-run the schema inventory before finalizing the list.
Keep the official plugin releases and core bootstrap pins ordered with the core rollout.

- [ ] Install the same local policy predicate at provisioning. Connect `ctx.db` with the scoped
      driver. Add host-boundary tests for extension tool, route, queue, gateway/event,
      extension-point and startup callbacks. Check scoped transaction/savepoint behavior and
      connection reuse. Bind the actor org at the entry point and re-enter the owner org after
      platform discovery. Derive it from persisted records for queued work.
- [ ] Add dark policies in new migrations for existing official plugin org tables. Keep
      deployed SQL immutable. For each existing callback test its normal role under enforce.
      The device-local test must cover an authenticated pre-bind null row, binding, same-org
      access and a sibling-org miss. Examine collab sweeps and memory/todo hooks that iterate
      orgs. Prevent readiness with any missing or ineffective policy for an activated plugin.
- [ ] Test the planned pgvector relocation into `plugin_memory`. Pause memory activation
      and drain old memory callers, move under the owner, then verify recall and write with
      the restricted role before resuming memory. Keep other capabilities serving. Validate fresh install,
      absent pgvector, existing populated `vector` and `real[]`, and an installation with a
      foreign dependency that preflight must block. Confirm the existing vector operator and
      encoding yield the same recall results and that the memory role cannot use `public`.
      Reuse current embeddings data and keep installed SQL files intact.
- [ ] Run each changed plugin's official verification and integration paths. Amend its
      database guidance and release changed published packages with changesets. Cover
      unsupported external database features through an actionable activation error.

## 5. Enforce in CI, then production

**Files.** `vitest.config.ts`, `packages/testing/src`,
`packages/kernel/test/helpers/rls.ts`, `packages/kernel/src/infra/database/rls-role.ts`,
`packages/kernel/src/config/schema.ts`, `packages/kernel/src/migrations`,
`tools/dev/rls-measure.ts`, and `docs/deploy/README.md`.

- [ ] With DEFERRED empty, enable/force policies in disposable databases before running the
      whole integration and container projects under enforce. Ensure the app connects as
      the real runtime login while only fixture setup uses the owner. Use two orgs for API,
      worker and gateway boundary tests and two actual extension roles. Keep both scope and
      PostgreSQL checks. Fix root causes without adding new exceptions or retries.
- [ ] Run `pnpm exec vitest run --project kernel-integration --project kernel-container`
      with the enforce harness. Run focused files independently for each implementation PR.
      Verify the inventory and active policy count against real databases. Record p95 and CPU
      comparisons from the original RLS design's measurement plan and verify the documented
      backup/restore procedure with a data-bearing database.
- [ ] Stage an expand release with scope-ready serving roles and inactive policies. Verify
      old and new jobs, mixed replicas, and the old event writer while data expands. Move
      all serving roles and drain old sessions before enabling policy or updating plugins
      that require the new owner. Run the numbered owner migration to enable/force RLS and
      move the config default to enforce only when the prior exit checks pass.
- [ ] Fail enforce readiness on superuser/BYPASSRLS login, unexpected schema ownership or
      missing policy flags. Exercise production-shaped compose start, smoke jobs and backup.
      Confirm scope/settings on API, worker and gateway. After one incident-free release,
      retire the rollback setting and make the predicate enforce unconditionally.

## Review focus

- Cross-schema access must fail through actual grants in both migration and runtime sessions,
  even when the reviewer has acknowledged advisory warnings.
- The privilege bootstrap must cope with simultaneous activations and an existing database,
  with no enclosing admin session on serving processes.
- A mixed-version conversation event writer must produce correct org ownership and event
  history without extending job data, and the migration must refuse a mismatched owner.
- A plugin with nullable pre-bind device data must operate on the trusted platform path
  and deny the sibling org after binding. Test connection reuse through savepoints.
- Preserve existing memory embeddings and prevent a silent capability loss when removing
  permissions from `public`.

Before each implementation PR, run `pnpm verify --fast` and
`pnpm exec vitest run <changed test files>`. Record full integration/container commands and
results for the enforcement and rollout gates. Where a published package changes, add its
changeset. Any new checked-in rule needs a red fixture, registry/README entry and a stated CI
scope. Open each implementation PR as a draft linked to the issue for its approved slice.
