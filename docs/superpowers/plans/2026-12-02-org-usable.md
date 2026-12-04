# Batch 5 implementation plan

This plan follows the [org enablement design](../specs/2026-12-02-org-usable-design.md).
Start implementation after design approval. The maintainer selected the single-column
controls-first layout. This design PR delivers the spec, plan and rendered mockups.

## Sequence and common gates

Use a fresh worktree via `pnpm wt:new <branch> --from origin/main` for each PR. Fetch and
recheck code and migration numbering. Land A before B. A changes the schema, readers, writers
and work delivery together. B consolidates management and preserves member requests in pickers.
Keep route schemas, web mirrors and Platform parity in the same PR as their routes.

Use Conventional Commits and changesets for affected published packages. Run
`pnpm verify --fast` and `pnpm exec vitest run <changed files>`. Add new unit or container
tests to the checked-in portfolio. Run the affected dual-replica suites. Register a new static
check in `tools/checks/README.md` and demonstrate a red violating fixture first.

## A. Intent, scope writes and effects

### A1. Establish the intent cases

- [ ] Extend `scope.test.ts`, `component-scope.test.ts`, `admin-scope.test.ts` and current
  extension and client access tests. Cover optional opt-in, non-builtin all opt-out and named
  scope, request-only, deletion, disable, owner/share, follow/defaultOff, own scope, required
  and builtin locking, zero/multiple sources and dependency diamonds, cycles and blocked roots.
  Use the same fixtures for point, set and projected preview reads.
- [ ] Assert extension-only stop preserves bundle, sibling components, credentials and config.
  Check idempotent bundle enable, upgrades and platform scope loss and restore preserve the
  explicit stop. Assert that only the org's bundle-off transaction clears its extension row
  and a subsequent enable follows the default. Include concurrent bundle-off and extension
  toggles and shared-source behavior.
- [ ] Add visibility tests on direct icon, guide and client routes. Check normal execution,
  readiness and configuration policy boundaries in models, tools, hooks, channels and client UI.

### A2. Unify the evaluator and writer

- [ ] Replace independent enablement in `scope.ts`, `component-state.ts`, `extensions/enabled.ts`
  and `client/client-access.service.ts` with projections of one evaluator. Use `orgSees` for
  catalog lists and the `extensions/plugin-icons.ts`/guide paths. Retire enabled and live-install
  membership reads. Keep effect ownership queries and existing execution gates.
- [ ] Create and backfill the deployment dependency projection (`0229_catalog_dependency_edges.sql`).
  Keep range resolution in the catalog SemVer resolver. Publish the edges with selected
  catalog versions and index the target version for reverse traversal. Verify declared and
  implied providers, version changes, and denial of blocked paths without install rows.
- [ ] Measure the narrow per-call boolean before review. Attest to one indexed query, p95 ≤ 3 ms
  and p99 ≤ 10 ms on the warmed PG fixture in the spec. Save query plans and report timings.
  Use query-shape and query-count assertions in CI. Run the opt-in benchmark with
  for the point read and the deployment-wide enabled-org counts:
  `CAPYBARA_BENCH_ORG_USABLE=1 pnpm exec vitest run --disableConsoleIntercept packages/kernel/test/extensions/org-usable-benchmark.test.ts`.
- [ ] Route `catalog-scope.service.ts` and `component-scope.service.ts` through one typed
  command pipeline, including extension switches, import, upgrades, ownership, org creation and
  Platform. Preserve previews, impact hash, collision checks, role recheck, audit, lock order
  and existing sensitive handoffs. Store extension switches in `component_org_switches`.
  Keep site-grant revocation and connector effects owed in the appropriate transaction.
- [ ] Apply the extension switch cutover in A2 (provisional migration
  `0228_extension_org_switches.sql`). Widen the existing kind CHECK, copy eligible switches
  using the approved rules, and activate the new reader and writer together. Test inherited
  and fresh databases. Stop all kernel roles and other writers, take a full `pg_dump`,
  migrate, then start the new roles together. Keep the unused column until A4.
- [ ] Check every path in `plugin-install.ts` and `plugin-upgrade.ts` that formerly toggled
  the extension or read install status for intent. Effects never overwrite an extension switch.

### A3. Deliver one row and one job per affected pair

- [ ] Add `plugin_effect_work` with the keys, pending index and RLS from the spec. Change
  `plugin_installs.status` to `on` or `install_failed` with the specified `error` and
  applied version. Reuse the install components relation for owned resources.
- [ ] Convert the existing install ledger and re-owe legacy queue work in A3, so the
  new uniqueness constraint, worker and stored data take effect together. Use the
  split-role maintenance window below with the migration owner URL. A4 contracts
  the unused column and failure table.
- [ ] In the writer transaction, use one set-based insert/upsert of affected pairs and one
  outbox row per returned pair through `OutboxService`. Serialize org creation and scope writes
  before selecting candidates. Reuse the current job payload fields and use
  `<itemId>-<orgId>-<generation>` for the ID. Replace the old job registry and consumers.
  Workers use the existing org lock, compare generation, apply effects and settle atomically.
- [ ] Add one worker-only recovery tick for work pending without an update for two minutes.
  Use the pending partial index, owe the same job ID and update its recovery timestamp in
  the same transaction. Settle an install with `catalog.not_deployed` if the extension is
  missing on the worker and no live replica has loaded the desired revision, or if the pending
  generation has reached five minutes. Surface settled errors in Plugins and the existing
  admin inbox.
- [ ] Extend `scope-sync.test.ts` and `scope-sync.dual.test.ts` for zero work on unrelated orgs,
  named-list removal, all to optional, dependency changes, concurrent org creation and scope
  edit, transaction rollback, duplicate jobs, stale generations and worker loss before
  settlement. Assert applied ownership and the prior error survive until the next result
  commits. Verify off intent cuts access immediately.
- [ ] Bound the extension names evaluated for the platform admin counts to one page, or precompute
  counts per extension name with the same intent semantics. The A2 benchmark measured a 1.45 s
  median for 50 names across 1,000 orgs. Re-run the 1,000-org, 500-item benchmark against the chosen
  path and check that page latency is independent of the total number of extensions. If counts are
  precomputed, verify that committed scope, source and org changes refresh them.

  A3 limits the query to 20 extension names per page. On the 1,000-org fixture, the
  median count query took 511 ms with 500 catalog items and 530 ms with 20 items.
  The list keeps extension metadata for search and capability tabs and fetches counts
  for the selected page. These timings cover the count query. The authenticated HTTP
  benchmark includes `orgsNeedingConfig` for all 20 names. Over seven warm requests on
  the same 1,000-org fixture, the median was 1,129 ms with 500 items and 1,110 ms with
  20 items.

### A4. Contract the retired schema

- [x] Migration 0232 drops `extension_org_configs.enabled` after the A2 conversion and drops
  `plugin_scope_sync_failures` after the A3 conversion. Refuse legacy writes at or after the
  relevant cutover, ownership rows, or old outbox work in the contract transaction. Keep
  active config, credentials, and effect state. Justify both drops with migration exemption comments.
- [x] Confirm the A3 admin count bound and benchmark results before cutover. The maintainer
  accepted the roughly 1.15 s authenticated count at 1,000 orgs and 20 names per page.
- [ ] Exercise inherited and fresh fixtures for interrupted effects, failure, and retained
  ownership. Run schema drift, migration and org-filter checks.
- [x] Release A3 in rc.166 and hold the A4 draft until that release. Ship A4 in rc.167.
  Document the rolling upgrade from rc.166 and the earlier stopped-role cutover with a
  full dump for deployments skipping rc.166. Split-role deployments use the migration
  owner and retain their serving logins. Single-login deployments retain their login.

## B. Plugins management and requests where members use capabilities

Done 2026-12-04, tracked in [#1342](https://github.com/capybara-hq/core/issues/1342).

- [x] Implement layout A with the existing detail nameplate, tabs, `FormSection` and design
  `Switch`. Use the shell's compact back affordance. Implement the Plugins lists with locked
  builtin and failed setup rows, org config and Platform config on the Extension tab.
  Preserve setup, permissions, directory actions and appearance. Retire standalone Extensions
  management routes and update Models, inbox, setup and Platform handoffs.
  (org admin [#1341](https://github.com/capybara-hq/core/pull/1341), Platform [#1352](https://github.com/capybara-hq/core/pull/1352))
- [x] Group the platform nav into four groups. Gate admin routes and prefetch through the
  existing server role checks. Keep normal capability access and contribution pages. Add
  coordinated en/zh messages, with capability language and actionable failure details.
  ([#1352](https://github.com/capybara-hq/core/pull/1352))
- [x] Add Ask to turn on to eligible off entries in connector, agent-template and model
  pickers. Use the point-of-use request DTO, `catalog_requests.detail.target` and pending
  uniqueness from the spec. Convert existing enable requests in the migration for B with
  the next free number. Reuse the org-admin inbox and requester notices. Approval keeps
  the requested target, checks eligibility again and calls the ordinary switch path.
  (migration 0233 [#1335](https://github.com/capybara-hq/core/pull/1335), pickers [#1353](https://github.com/capybara-hq/core/pull/1353))
- [x] Add the picker request HTTP route and `plugins.request-enable` Platform operation over
  the same schema and service. Test normal approval, duplicate requests, stale targets,
  authorization, hidden capability refusal, and exact scope of the switch. Verify request
  visibility for members without management prefetch and test no cross-org access.
  ([#1335](https://github.com/capybara-hq/core/pull/1335))
- [x] Extend current catalog, Models, nav and extension switch tests. Check expanded, medium
  and compact for both admin roles and member picker flow, light/dark and en/zh. Verify
  tab access, stacked rows, compact shell back, keyboard/touch and no horizontal overflow.
  Use the existing visual workflow for baseline changes. Run `pnpm check:web-ui`,
  `pnpm check:i18n`, `pnpm check:web-api-parity`, `pnpm check:platform-ops` and Platform
  parity tests. Update the named AGENTS.md lines and area skills with implementation.
  (all four PRs; visual baselines are zh-only like every responsive page,
  en/zh is covered by the jsdom tests)

## Scheduled right after Part B

- [ ] Account-scoped invalidation stream ([#1336](https://github.com/capybara-hq/core/issues/1336)):
  afterCommit bus hint → per-account SSE → web invalidation; needs a design note (new contract);
  scheduled right after Part B. Until it lands, the picker and request queries use the inbox's
  `live` freshness class and the pickers read their list again when they open (no polling).

Claude Code translation is a separate kernel-internal refactor. [Issue #1269](https://github.com/capybara-hq/core/issues/1269)
