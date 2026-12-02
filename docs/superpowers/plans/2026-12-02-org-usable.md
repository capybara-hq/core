# Batch 5 implementation plan

This plan follows the [org enablement design](../specs/2026-12-02-org-usable-design.md).
Start implementation after the maintainer approves the spec, plan and layout. This PR delivers
those documents and the mockups. The implementation steps below are for later PRs.

## Sequence and common gates

Use a fresh worktree via `pnpm wt:new <branch> --from origin/main` for each PR. Fetch and
recheck current code and migration numbering as each slice starts. Land A, B and C in order.
D contracts the retired column in a subsequent release once old writers are retired.
Keep A's SQL, runtime readers, writer switch and work cutover in one change. There is no
release in which old and new authorities both write org intent.

Each implementation PR uses a Conventional Commit, changesets for affected published packages
and the existing issue-linked workflow. Run `pnpm verify --fast` and targeted
`pnpm exec vitest run <changed files>`. Add new unit or container tests to the checked-in
portfolio. Run the affected dual-replica suites before Ready. Register any new static check in
`tools/checks/README.md` and demonstrate a red violating fixture first. Keep finalized DTOs, web
mirrors and Platform operations or exclusions in the same PR as their routes.

## A. Intent, scope writes and work delivery

### A1. Freeze the behavior with fixtures

- [ ] Extend `packages/kernel/test/catalog/scope.test.ts`, `component-scope.test.ts`,
  `admin-scope.test.ts` and the current extension switch and client access tests. First capture
  the current switch contract from #1217: stop keeps siblings, config, connector credentials and
  install effects, upgrade keeps the stop, a fresh enable resets it, and a repeated on
  does not. Test required/builtin, zero and multiple sources, and each owner/share case.
- [ ] Add a failing table of expected `orgUsable` results for point, set and proposed change
  queries. Cover optional opt-in, all opt-out, named outside scope, request-only, deleted and
  disabled items, follow/defaultOff, own scope, and dependency diamond, cycle, blocked and shared
  roots. Add direct icon, guide and client asset requests for a hidden item. Assert membership
  from the route and runtime query uses the same fixture expectations.
- [ ] Capture old and new read-only membership from the same SQL migration fixture and define
  expected deltas explicitly. Seed old false rows from enabled bundles and prior uninstalls,
  missing rows, disabled or deleted sources, mixed sources and builtin locks, config-only
  switches, failed installs, and applied connector ownership.

### A2. Add the single evaluator and writer

- [ ] Add the relational evaluator and `orgSees` projection in the catalog's shared query layer.
  Evaluate current and proposed facts with the same expression. Use indexed candidate joins;
  compare query plans on realistic catalog/org counts. Remove the logic in `scope.ts`,
  `component-state.ts`, `extensions/enabled.ts`, and
  `client/client-access.service.ts` that computes enablement independently. Replace icon and
  guide visibility from `extensions/plugin-icons.ts`, catalog list and direct route checks,
  and setup projections. Inventory direct reads of `extension_org_configs`,
  `plugin_installs`, `visibleTo`, `componentOffered` and `liveInstalledItems` before deletion.
  Keep effect ownership queries and explicit runtime gates only where they answer those facts.
- [ ] Replace the writers in `catalog-scope.service.ts` and `component-scope.service.ts` with one
  typed command pipeline. Wire org/admin catalog, extension switches, upgrades, import,
  unshare, ownership transfers, org creation and Platform through it. Preserve platform
  reset of independently scoped components, collision rejection, audit, lock order and
  preview hash invalidation. Rename or remove types and injection providers in the same change.
- [ ] Replace the extension switch column with new component switch storage. Keep permissions
  and readiness checks under the right org lock. Move connector and site-grant work to the
  transaction that owes it. Check install, update and uninstall in
  `plugin-install.ts` and `plugin-upgrade.ts` for extension enablement calls that can overwrite
  admin intent. Verify blocked capability calls through model, tool, hook, channel and client
  paths. Include the security policy test for disabled provider/tool keys.

### A3. Make effect work durable and targeted

- [ ] Replace `scope-sync.ts`, `scope-jobs.ts`, `scope-sync-workers.ts` and their registry
  entries with the plan/page/one-pair processing described in the spec. Keep existing required
  payload fields and generate IDs from committed work identities and wake sequence. Under the
  existing worker and org scope conventions, persist claims, progress, terminal attempts and
  effect ownership. Reuse the open failure/dead-letter admin actions. Add the bounded recovery
  tick in the worker role. Delete the legacy item/chunk fan-out logic and final-attempt fallback.
- [ ] In `scope-sync.test.ts` and `scope-sync.dual.test.ts`, assert work count for an optional
  item across many unrelated orgs, including zero for a new item with no opt-ins or effects.
  Test `named` list removal, `all` to `optional`, dependency changes and concurrent org
  creation plus scope edit. Test death between planning pages, exhaustion during a pair,
  a final-attempt kill before recording failure, lease loss, stale generations and operator
  retry. Assert the last error survives a retry, and applied version and credentials survive
  failed upgrades and removals. Check old queued job envelopes using real outbox delivery.
- [ ] Check that a failed install gives the affected org an actionable result and stays visible
  to a super admin. Add the scoped setup retry endpoint and `plugins.retry-setup` together.
  Test stale and duplicate retries and a cross-org denial. Retry only the recorded failed work.
  Verify a plugin becomes off for
  request admission immediately on commit even while cleanup is queued or failed.

### A4. Expand and rehearse the cutover

- [ ] Use the next free kernel migration number. Add the org-scoped switch and effect work
  relations with indexes and RLS where required. Convert old switch intent and effect ownership
  once in SQL. Owe any required follow-up through the outbox in the same transaction.
  Check inherited migrate and fresh migrate paths with `scope-migration.test.ts` and the
  new migration test. Verify no difference outside the reviewed intent deltas and no missing
  retained ownership. Test a preexisting dependency, failure and stopped extension.
- [ ] Write the operator steps for stopped writers, full DB backup, old job inventory and drain
  or conversion, new binaries, and rollback. Rehearse against disposable PG and Redis.
  Test record preservation across a cutover that has unfinished and failed scope work.
  Keep the old column physically present until D. The new binary never uses it.
- [ ] Run `pnpm check:migrations`, `pnpm check:org-filter`, `pnpm check:platform-ops`,
  the Platform parity tests and fast verification. Require stable protected route authorization
  and preview/action parity for the modified routes before requesting review.

## B. Put pure Claude translation in the toolchain

- [ ] Pin exact translated files, report bytes, content digest, preview/review hash and refusal
  codes with existing Claude fixtures in `packages/kernel/test/catalog/`. Cover the marketplace
  overlay, entry-only update, malformed inputs, connector checks and secret-safe report output.
- [ ] Move pure translation under the approved toolchain leaf package. Update workspace entry,
  build, release/publish order, Docker dependency closure and dependency checks on purpose.
  Expose only the inputs and outputs the existing import code needs. Keep network and import
  staging in the kernel. Update imports in kernel import and marketplace call sites and
  relocate unit tests. The leaf must not depend on the kernel or the top-level plugin-tools.
- [ ] Exercise packaged kernel and plugin-tools install and import from built artifacts.
  Confirm fixture byte parity, the existing review hashes and the catalog line count reduction.
  Include changesets for the kernel, plugin-tools if affected and the new package. Keep
  the SDK API snapshot unchanged. Update the Claude section of the writing-plugins skill.

## C. One Plugins surface and grouped navigation

- [ ] Implement the selected mockup. Change the workspace and admin Plugins list/detail routes,
  remove the two stand-alone Extensions screen families, and add a canonical Plugins detail
  entry for extensions with no single source. Reuse existing Extension tab config, permission,
  setup, directory actions and appearance controls. Separate bundle and extension commands
  by name and owning tab. Preserve the local Models switch by calling the same mutation and
  confirmation. Wire Platform handoffs, the admin inbox, deep links and setup links.
- [ ] Place the four nav groups in `apps/web/src/components/admin-nav.ts`, keeping contribution
  active selection. Update `components/shell/nav.tsx`, `lib/query/routes.ts`, setup routing and
  server guards. Reject members and guests before prefetch/query execution and for direct URLs.
  Preserve capability access via pickers, allowed projections and unrelated plugin contribution
  pages. Update `apps/web/messages/{en,zh}.json` with paired user-facing copy across any moved
  flow and replace the cited jargon with feature names, permissions or the action to take.
- [ ] Extend the existing catalog, extension switch, unavailable, Models and nav tests in
  `apps/web/test/`. Verify extension off leaves the bundle enabled, unavailable config is
  actionable, failed work can be retried by the right role, and the extension cannot be enabled
  until the parent intent allows it. Test equivalent handoff and decision from Platform and
  HTTP. Check the member and guest shells, deep link denial and cache isolation after an org
  or role change.
- [ ] Register the affected routes in the web size matrix (expanded, medium, compact). Render
  with real design primitives, exercise scrolling and keyboard/touch, inspect light/dark
  and en/zh. Verify no page-wide overflow, stacked data rows, usable tabs, shell-owned compact
  back, and no width branch in a page. Use existing screenshot workflows for any baseline change.
  Run `pnpm check:web-ui`, `pnpm check:i18n`, `pnpm check:web-api-parity` and
  `pnpm check:platform-ops`. Apply the approved spec amendments and update the touched AGENTS.md
  lines and area skills in the corresponding implementation PRs.

## D. Contract retired storage in a later release

- [ ] Confirm every deployment role reads the new switch and effect work relations. Use the
  next free migration number and drop `extension_org_configs.enabled` with the required
  destructive exemption reason. Drop the relation only if it has no remaining consumers and
  its retained metadata is already migrated. Never edit an applied migration. Remove obsolete
  prerequisites or job entries only after the cutover inventory proves there is no owed work.
- [ ] Apply expand and contract in order to a stopped fixture deployment, validate retained
  owner and config data, then run the fresh installation fixture and schema drift check.
  Verify before/after intent and effect outcomes, and test the rollback directions in the
  release notes. Run migration checks, changed tests and fast verification.
