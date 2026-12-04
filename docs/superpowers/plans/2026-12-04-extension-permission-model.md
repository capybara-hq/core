# Extension permission model implementation plan

**Status:** Draft. It tracks the [extension permission model](../specs/2026-12-04-extension-permission-model-design.md)
spec (PR #1373 at `fdc60cd4f`, still in maintainer review) and the approved
[isolation capacity](../specs/2026-12-04-isolation-capacity-design.md) spec (PR #1385 at `4410ea778`,
decisions D1–D4). When #1373 changes, this plan changes with it. Rework issue:
[#1367](https://github.com/capybara-hq/core/issues/1367).

Execution follows the `wave-planned-subagent-development` skill. Within a wave, tasks touch
disjoint files and run in parallel. A `high` task is reviewed alone on the most capable model.
`normal` tasks in a wave share one batched review. The next wave starts only after the current
wave's Important findings are fixed.

## Conventions

- **Risk.** `high` covers a trust boundary (authorization, grants, code execution, secrets,
  egress), a data migration, multi-replica concurrency or a cross-tenant rule. Everything else is
  `normal`.
- **Executor** (suggested):
  - **Claude:** kernel authorization, grants, the full-access path, cross-process context,
    extension-point protocols, capacity and lanes.
  - **Codex:** UI pages, docs, lints, CI jobs and migrations of moderate risk.
  - **Antigravity:** small mechanical items (manifest purpose text, pin bumps, renames).
- **Files.** The paths named are the ones the task owns. A task stages only its own paths. Shared
  generated files (the SDK API report, `docs/config.md`, `apps/web/messages/*.json`) belong to the
  one task in the wave that the table says owns them. Other tasks hand that owner their lines.
- **Migrations** take the next free number when they merge (`0234…` today). A table with `org_id`
  ships its `org_scope` RLS policy in the same file.
- **Every PR:**
  - runs `pnpm verify --fast` and the touched tests;
  - adds new unit and container tests to their checked-in lists;
  - carries changesets for published packages;
  - runs `pnpm gen:sdk-api` or `pnpm gen:plugin-client` when a public API changes;
  - when routes change, runs `pnpm check:platform-ops` and the platform parity test.
- **Plugins repository** tasks (prefixed `P`) land in `capybara-hq/plugins` and release revisions
  with provenance before core bumps the pins.

## Roadmap mapping

| Phase | #1373 roadmap step | #1385 capacity step | Exit gate |
| --- | --- | --- | --- |
| 1 | 1: vocabulary, review, revision grants, bootstrap approvals, provenance, point removal, #1371, #1368 | C1: **grant epoch first**, capacity config, metrics, usage counters, `ci` harness | Enforcing cutover after approved official revisions and required pins exist (task 1.5a) |
| 2 | 2: scoped secrets, CSS-only clients, request/response codecs (identity first) | C2: lane groups, classes, fair queuing, scaling, prewarm, socket transport, config by version | todo, Google, themes and push fixtures pass in isolation; official identity sign-in verified isolated |
| 3 | 3: brokered egress upgrades, secret references, declared HTTP routes, embeds, connectors | C3: PostgreSQL multiplexer, guard per node, node budget | Slack/Lark long connections validated with gateway ownership; connectors and search qualify |
| 4 | 4: device controls and dial-in, fail-closed policy RPC, model and channel streams | C4: stream coalescing, batched credit, pooled `auto` groups, `full` harness | **Hard gate (D4):** a passing `full` run of the reference large deployment on the RC, attached to the release PR, **before** any model or channel provider moves to isolation |
| 5 | 5: remote client rendering, full device-provider streams, storage provider startup | — | Object Store S3 startup and recovery proof before switching the required pin |
| Parallel | Supervisor availability and release gates ([#1347](https://github.com/capybara-hq/core/issues/1347)) | — | Inventory keeps unsupported hosts and affected providers visible |

The review guards (manifest lint, egress lint, isolated plugins CI) land in phase 1. The plugins CI
job grows a fixture per migrated point in phases 2–5.

## Phase 1: permissions, grants and the grant epoch

### Wave 1.1

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 1.1a | **Grant epoch (C1, first).** <ul><li>The `extension_grant_epoch` table (deployment-wide, no `org_id`), bumped in the transaction of every revocation, partial revocation, retirement and org disable that affects a grant.</li><li>Each replica reads the epoch once per second under `asPlatform` (org-filter marker). Cached grants are valid only while the last read is younger than `grantEpochMaxAgeMs` (3 s); a stale epoch fails closed.</li><li>`GRANT_TTL_MS` is removed. A 5 min full revalidation stays as a backstop.</li><li>The grant cache becomes an LRU keyed `(revision, mode, org)` with `grantCacheEntries` (10,000).</li></ul> | migration `NNNN_extension_grant_epoch.sql`; `extensions/isolated/authorization.ts`; new `extensions/grant-epoch.ts`; config fields under `extensionHost.capacity` (this task owns `config/schema.ts` and `docs/config.md` in this wave) | Unit: epoch staleness fails closed. Dual-replica container test: drop the hint on the sibling, revoke, assert refusal there within 5 s while an unaffected org keeps serving | high | Claude |
| 1.1b | **Permission catalog (SDK).** <ul><li>Inline `purpose: { zh, en }` on every declaration or enumerated family.</li><li>A versioned capability catalog shared by the SDK, plugin-tools and the kernel: canonical keys from `permissionKeys`, exactly one risk per family, separate families for policy mounts and the four Sensitive observe mounts.</li><li>Kernel-owned risk sentences and reason codes.</li><li>An empty declaration set is valid.</li></ul> | `plugin-sdk/src/permissions.ts`, new `plugin-sdk/src/permission-catalog.ts`, `plugin-sdk/src/plugin-manifest.ts`; `kernel/src/extensions/permission-set.ts`, `permission-view.ts` | Exhaustive test: every `permissionKeys` family maps to exactly one risk row. Duplicate or overlapping purposes are rejected. Escaped display. No API report regeneration here (1.2c owns it) | high | Claude |
| 1.1c | **Egress lint.** <ul><li>Fail direct global fetch, socket/HTTP/upgrade libraries, child-process egress and vendor SDK default transports outside approved broker adapters, in server code and bundled dependency paths.</li><li>A justified exception must be a reviewed full-access declaration.</li></ul> | new `plugin-tools/src/check/egress.ts`, its fixtures, `plugin-tools/src/check/run.ts` registration, `tools/checks/README.md` row | Red violating fixtures first (each forbidden form), then a clean fixture | normal | Codex |
| 1.1d | **Isolation-load harness, `ci` profile (C1).** <ul><li>`packages/testing` `isolation-load` driving real replicas, supervisor, guard and the current per-lane gate.</li><li>model-fake, a fixture channel and a fixture connector.</li><li>Zipf principals and an in-process control arm.</li><li>Today's limits are the baseline.</li></ul> | new `packages/testing/src/isolation-load/**`, fixture plugins under `packages/testing/fixtures/extensions/isolation-load-*` | The harness self-test reports p50/p95/p99, cold-wait, rejections and revocation on the sibling. Joins the container list | high | Claude |

### Wave 1.2

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 1.2a | **Revision grants.** <ul><li>`extension_revision_grants` keyed `(plugin, version, sha512)`, with keys, purposes digest, per-key bilingual rows, realms with forcing keys, review hash, state (approved, partially revoked, revoked, retired), approver, approval scope and approver authority, and verified publisher.</li><li>`extension_installs.approved_revision` and `candidate_revision`.</li><li>`planApprovals` resolves each revision against its own grant, and `isOlder` is removed.</li><li>A `review-hash.ts` module (canonical encoding of the reviewed display) that 1.3a and 1.3b use.</li><li>Registration only after the committed grant is visible.</li></ul> | migration `NNNN_extension_revision_grants.sql`; `extensions/approvals.ts`, `installs.ts`, `deployed-snapshots.ts`, new `extensions/revision-grants.ts`, new `extensions/review-hash.ts`; host admission hooks in `extensions/host.ts` (grant check only) | Grant resolution per revision; continuity creates a grant transactionally before promotion; rollback rechecks its own grant; canonical hash stability | high | Claude |
| 1.2b | **Capacity config, metrics, usage counters (C1).** <ul><li>The `extensionHost.capacity` preset object (`dev`, `standard`, `large`) and its fields with today's values.</li><li>The §7 metrics.</li><li>`extension_usage` hourly buckets flushed every 10 s, with RLS.</li></ul> | `config/schema.ts` (owner this wave), `docs/config.md`; new `extensions/isolated/metrics.ts`, `extensions/isolated/usage.ts`; migration `NNNN_extension_usage.sql` | Preset resolution, explicit field wins; flush upsert increments; metrics cardinality (`metrics.orgLabelMinMembers`) | high (migration) | Claude |
| 1.2c | **Remove `config-source@1`, `secret-store@1`, and extension-side `ctx.extensionPoints.get` / `list`** from the SDK, registry, schemas, tooling and agent docs. Regenerate the SDK API report, which this task owns this wave, and include 1.1b's changes. | `plugin-sdk/src/extension-point.ts`, `plugin-sdk/src/ctx.ts`, `plugin-sdk/agent-docs/extension-points/{config-source,secret-store}.md`, `kernel/src/extensions/registry.ts`, SDK API report, changeset | `check:sdk-api`; registry rejects the removed names | normal | Codex |
| 1.2d | **Manifest lint** in `capybara-plugin check`, on the shared catalog. <ul><li>Fail missing purposes, mismatched runtime registration, unsupported or unknown scopes and unreviewed full-access declarations.</li><li>Print the isolated fit and the forcing declarations.</li><li>Run at publication and in bootstrap pin review.</li></ul> | `plugin-tools/src/check/plugin-permissions.ts`, its fixtures, `plugin-tools/src/bootstrap/check.ts` | Red fixtures per failure; all registered points and checked-in fixtures validate against the catalog | normal | Codex |

### Wave 1.3

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 1.3a | **Review, upgrade and provenance.** <ul><li>Prepare and confirm bind `reviewHash` to identity, permission and purpose display, the previous approval and diff, org scope, approver authority, risk contract version, provenance and realms.</li><li>Upgrade re-consent rules: new or broadened keys, any changed purpose string, a widened scope.</li><li>Continuity requires the same verified publisher, a subset of keys and identical retained purposes; it carries forward approver authority and records `extension.full_access_continued`.</li><li>Attestation normalization.</li><li>**#1368:** a pin-only, digest-valid revision reaches the same review and execution decision with no publisher continuity.</li></ul> | `catalog/plugin-import.ts`, `plugin-upgrade.ts`, `platform-import-update.ts`, `marketplaces.service.ts` (provenance path), new `catalog/provenance.ts` | Re-consent matrix; continuity subset and purpose equality; publisher change forces review; #1368 acceptance; a byte-integrity mismatch always refuses | high | Claude |
| 1.3b | **Execution decision and full-access realms.** <ul><li>Tier selection from the catalog: declarative, isolated, or full access per server, browser and device realm.</li><li>The kernel-generated `execution.full-access` with forcing keys, and `host.no-isolation` on hosts configured without isolation.</li><li>A configured but failing supervisor fails closed.</li><li>When the supervisor becomes available: fence, drain and retire host-reason grants.</li><li>`extensionPermissions.autoApprove` outside production only, with a banner and source `auto`, refused in official images (build-time marker) and with `NODE_ENV=production`.</li></ul> | `extensions/isolated/tier.ts`, `extensions/isolated/admission.ts`, new `extensions/execution-realm.ts`, `extensions/bootstrap-defaults.ts` (autoApprove), the image build marker in `docker/` | Decision table per row of the spec; fail-closed supervisor; host-reason retirement; autoApprove refusal in official and production modes | high | Claude |
| 1.3c | **Bootstrap review and approve (#1371).** <ul><li>`capybara bootstrap review [--print-review]` and `approve --review-hash`, run in the migrate init stage against shared PostgreSQL.</li><li>One transaction exchanges the batch hash for per-revision grants.</li><li>The `bootstrap.approvedReviews` preseed is audited as operator (config).</li><li>The start gate refuses a missing required approval and prints the hash and command.</li><li>Optional unapproved revisions report health.</li><li>**#1371:** the Google extra-manifest pin follows the same activation path as marketplace.</li></ul> | `apps/capybara/src/commands/bootstrap.ts`, `extensions/bootstrap.ts`, `bootstrap-extra.ts`, `bootstrap-manifest.ts`, `bootstrap-packages.ts`, start gate in `apps/capybara/src/commands/start.ts` | Stale hash rejected; offline approval; preseed audit; missing required approval blocks start; #1371 acceptance (extraManifest = marketplace activation, provenance at pin authoring) | high | Claude |
| 1.3d | **Revocation and leases.** <ul><li>Revocation state and audit in one transaction; a local fence after commit; a fan-out hint plus an epoch bump (1.1a).</li><li>Registration keys withdraw registrations. Capability keys refuse `ctx` with `ExtensionPermissionError` and close the handles and PG gates. Full-access revocation unloads the privileged generation and, if the remaining grants fit, starts an isolated one.</li><li>Permission leases expire or revalidate within 5 s.</li><li>The **Partially revoked** state.</li></ul> | new `extensions/revocation.ts`, `extensions/lifecycle.ts` (fence hooks), `ctx/create-ctx.ts` (permission refusal), audit event registration | Dual-replica: block or drop the hint, refusal by 5 s on the sibling, unaffected permissions still serve; partial revocation keeps independent registrations | high | Claude |

### Wave 1.4

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 1.4a | **Kernel routes and Platform operations.** <ul><li>Review, approve, revoke and inventory routes on shared schemas.</li><li>Review operations return a handoff link card.</li><li>Approval, including full access, gets the `human security consent` exclusion and is refused unattended.</li><li>The inventory lists revisions missing purposes (**Republish with purposes**) and unsupported hosts.</li></ul> | new `extensions/permissions.controller.ts`, `permissions.schemas.ts`; `platform/ops/extensions-admin.ops.ts`, `platform/exclusions.ts` | Platform parity; unattended approval refused; authorization (super admin only) | high | Claude |
| 1.4b | **Browser kill switch.** A scoped, revision-bound kill event on the existing client SSE path. Hosts invalidate module admission and reload; navigation and reconnect recheck the grant; a host that can't renew fences the bridge within the lease bound. | `kernel/src/client/client-access.service.ts`, `kernel/src/ui/views.controller.ts` (event), web `ClientHost` code | Kill event reloads and blocks reload of revoked code; reconnect rechecks | high | Claude |
| 1.4c | **Web review UI.** <ul><li>A confirm page grouped by risk: full-access warning per realm with separate unchecked controls; upgrade diff ordering (additions and broadenings first).</li><li>Partially revoked status rows and the inventory page.</li><li>The org read-only disclosure for optional full-access plugins.</li><li>The CLI prepare/confirm output mirrors the page.</li></ul> | `apps/web/src/app/(app)/admin/plugins/{import,pending}/**`, new admin inventory page, `apps/web/src/components/plugins/**` (review parts), `apps/web/messages/*.json` (owner), `apps/capybara/src/commands/plugins.ts` (CLI rendering) | Web tests per state at three widths, en/zh; CLI requires the explicit full-access acknowledgement; visual baselines via `visual-update` | normal | Codex |
| 1.4d | **Harness CI job and guard registration.** <ul><li>The `ci` profile runs on PRs touching `extensions/isolated` and nightly on `main`; misses are advisory benchmark alerts.</li><li>Register the egress and manifest checks in `tools/checks/README.md` and `tools/ci/affected.ts`, with full-vs-diff reasons.</li></ul> | `tools/ci/src/affected.ts`, `tools/ci/README.md`, a new workflow or `ci.yml` job (one edit), `tools/checks/README.md` | Affected-plan tests | normal | Codex |
| 1.4e | **Docs and rules.** <ul><li>AGENTS.md lines from #1373 and #1385 "AGENTS.md rules touched".</li><li>The writing-extensions, writing-plugins, adding-config and writing-kernel-api skills.</li><li>`docs/deploy/release.md`: publishing bootstrap review hashes and preseed entries per release.</li></ul> | `AGENTS.md`, `.agents/skills/{writing-extensions,writing-plugins,adding-config,writing-kernel-api}/SKILL.md`, `docs/deploy/release.md`, `docs/deploy/README.md` | `check:agent-docs`, `check:english-comments` | normal | Codex |

### Official plugin migration for phase 1 (plugins repository)

| Task | Deliverable | Risk | Executor |
| --- | --- | --- | --- |
| P1.1 | An inventory script that runs on each released official revision and required pin from its shipped archive. It reports the derived keys, destinations, provider contracts, browser realm, isolated fit and forcing declarations (manifest lint 1.2d in report mode). | normal | Codex |
| P1.2 | Add bilingual purposes to every official manifest, one plugin per item. Mark full-access declarations where the codec is still missing, so those providers keep serving under explicit full-access review. | normal | Antigravity (per plugin), Codex lead |
| P1.3 | Release the revised plugins with provenance. Stage bootstrap approvals from static diffs. Bump the core pins (`packages/kernel/bootstrap.json`, extra manifests). | normal | Antigravity |

### Wave 1.5: enforcing cutover

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 1.5a | **Enforcing migration and cutover.** <ul><li>Mark legacy snapshot rows unusable, archive their audit history, and remove them from the relation old binaries read.</li><li>Fence the old write path and old serving replicas.</li><li>A rollback uses a grant-aware image or fails closed, including the old bootstrap and autoApprove paths.</li><li>It runs only after P1.3 pins and approved grants exist.</li></ul> | migration `NNNN_enforce_revision_grants.sql`; `extensions/approvals.ts` (legacy path removal); `docs/deploy/release.md` cutover steps | A legacy reader or writer cannot restore privileges; an exact live grant works under a grant-aware rollback; inherited and fresh databases; multi-replica startup with fail-closed required policy | high | Claude |

## Phase 2: codecs, secrets and lane groups

### Wave 2.1 (C2 core)

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 2.1a | **Lane groups and fair queuing.** <ul><li>Groups keyed `(revision, mode, org)`, with the role carried on the invocation.</li><li>`standard` and `stream` classes.</li><li>Hierarchical deficit round robin by org (weight, `maxShare`), then principal (caps), then conversation.</li><li>Deadline-bound waits returning typed `overloaded` with `retryAfterMs`.</li><li>Scale up and down; never evict a busy lane.</li><li>Control lanes: registration plus a setup-check group (max 2, 10 s wait).</li></ul> | `extensions/isolated/lanes.ts`, new `extensions/isolated/fair-queue.ts`, `extensions/isolated/lane-groups.ts` | Fairness: a heavy principal doesn't raise others' p95 by more than 20% in the harness; no busy-lane eviction; overload typing | high | Claude |
| 2.1b | **Per-lane Unix socket transport.** RPC over a bound stage-directory socket. Attach stays only for start, stderr and exit. Frame budgets are sized by class and charged per extension per replica. | `extensions/isolated/sandbox.ts`, `engine-binds.ts`, `rpc.ts`, `rpc-frame.ts` | Transport parity suite; frame budget per class; the guard's bind rules are unchanged | high | Claude |
| 2.1c | **Config by version.** Effective config is sent once per `(org, configVersion)` and the invocation carries only the version. Callbacks reuse the invocation's config with no re-resolution. Bumped by the existing hint. | `extensions/isolated/child-session.ts`, `child-protocol.ts`, `extensions/effective-config.ts` | Callback path makes no config resolution; version bump on change; a bounded child map | high | Claude |

### Wave 2.2

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 2.2a | **Prewarm and demand record.** <ul><li>`extension_lane_demand` with `GREATEST` upserts each minute (advisory).</li><li>`minWarm` from p95 demand.</li><li>Revision cutover prewarms to the old lane count.</li><li>A replica starts with its share of the floor.</li></ul> | migration `NNNN_extension_lane_demand.sql`; new `extensions/isolated/demand.ts`; `lane-groups.ts` (prewarm hook) | Cold-wait ratio ≤ 0.1% in the harness; cutover with no cold path | high | Claude |
| 2.2b | **Scoped secrets and secret references.** <ul><li>Opaque references bound to revision, invocation, namespace, org, destination and use.</li><li>Broker injection just before egress, with no reuse across a cross-origin redirect.</li><li>Stripped reflected auth headers and redacted telemetry.</li><li>A separately reviewed raw-read permission.</li></ul> | `ctx/secrets.ts`, `extensions/isolated/broker.ts`, `ctx/net.ts` (injection point) | Cross-origin redirect refusal; no enumeration; no cross-org read or write; telemetry redaction | high | Claude |
| 2.2c | **Capacity overrides.** <ul><li>`extension_capacity_overrides` with RLS.</li><li>Super-admin routes with Platform operations.</li><li>Invalid overrides fall back to the preset.</li></ul> | migration `NNNN_extension_capacity_overrides.sql`; new `extensions/isolated/capacity-overrides.{ts,controller.ts,schemas.ts}`; `platform/ops/extensions-admin.ops.ts` (owner this wave) | Parity; invalidation hint after commit; fallback | high | Claude |

### Wave 2.3: codecs (one task per point; disjoint codec modules)

Each codec task edits only its own point's SDK type file. If the point types share
`plugin-sdk/src/extension-point.ts`, the codec tasks hand their type changes to 2.3e, which owns
that file and the API report in this wave.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 2.3a | **Codec framework, plus `identity-source@1`.** <ul><li>The kernel creates and consumes the OAuth transaction.</li><li>`authorizeUrl` becomes async.</li><li>`callback` exchanges through `ctx.net`, with client secret and verifier by reference.</li><li>The kernel verifies issuer, audience, subject, nonce and claims before linking.</li><li>The plugin cannot mint a session.</li></ul> | new `extensions/isolated/codecs/{index,identity-source}.ts`; `identity/sso/**` (kernel-held state); SDK identity types | Sign-in end to end in isolation; arbitrary claims never link; stale or replayed state refused | high | Claude |
| 2.3b | `push-provider@1`, `trigger-source@1`, `context@1`, `counter@1` (new `report`). | `codecs/{push-provider,trigger-source,context,counter}.ts`, SDK types | Per-codec deadline and size caps; returned IDs are a subset (trigger) | high | Claude |
| 2.3c | `directory@1`, `web-search@1`, `file-preview@1` render path. | `codecs/{directory,web-search,file-preview}.ts`, SDK types | Paging limits; absence removals only after a complete scan; preview read handle | high | Claude |
| 2.3d | **CSS-only clients and `client.realm`.** `client.realm: isolated | inPage` is required whenever a client entry exists; `inPage` forces browser full access. Sanitized CSS and themes are Informational. | `kernel/src/client/**` admission, `plugin-sdk/src/plugin-manifest.ts` (client realm; this task owns it this wave), `plugin-tools/src/check/client.ts` | Realm validation; CSS-only theme without a client process | high | Claude |
| 2.3e | **SDK API report and changeset** for 2.3a–2.3d. | SDK API report, changesets | `check:sdk-api`, `check:api-changeset` | normal | Antigravity |

### Phase 2 plugin migration

| Task | Deliverable | Risk | Executor |
| --- | --- | --- | --- |
| P2.1 | Isolated plugins CI job: real isolated tier, dedicated PG identity, denied direct egress. It fails if a fixture gets full access. It covers registration, org/role fencing, timeouts, permission-denied cases, repeated migration and two-replica revocation. Start with todo, Google, CSS-only themes and push. | normal | Codex |
| P2.2 | Move todo, Google (identity), the themes and push to isolated codecs. Verify sign-in before moving the official identity sources. Release, then bump the pins. | normal | Codex |

## Phase 3: egress, HTTP, connectors and the multiplexer

### Wave 3.1

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 3.1a | **PostgreSQL multiplexer (C3).** <ul><li>Replaces per-lane gates: a transaction-mode pool per replica and login, with a per-lane socket.</li><li>Invocation-bound lease tokens; `set_config('capybara.org_id', …, true)` per transaction; `DISCARD ALL`.</li><li>Refuses named `Parse`, `LISTEN`, session `SET` and advisory session locks.</li><li>Watchdogs for statement and idle-in-transaction.</li><li>`CONNECTION LIMIT` sizing.</li></ul> | new `extensions/isolated/pg-multiplexer.ts`, remove `postgres-gate.ts`; SDK child Kysely driver (unnamed statements); `docs/deploy/README.md` sizing section | Cross-org scope per transaction under `db.rls=enforce`; refusals; cancellation; dual-replica | high | Claude |
| 3.1b | **Guard per node (C3).** <ul><li>`maxConcurrentLaunches` with a fair share per owner.</li><li>`maxSandboxes` from the node budget, with an owner floor.</li><li>Resources by lane class within a guard ceiling.</li><li>Node budget reporting that scale-up checks.</li></ul> | `extensions/isolated/engine-proxy.ts`, `engine-proxy-main.ts`, `engine-vaults.ts`, `engine-policy.ts` | One owner's prewarm doesn't block another's cold start; budget refusal | high | Claude |
| 3.1c | **Brokered egress upgrades.** <ul><li>WebSocket and HTTP upgrades through `ctx.net` with DNS and connect-time checks, validated redirects and caps per plan, invocation and extension.</li><li>Platform-only `net.privateEndpoints` aliases next to `net.allowPrivateHosts`.</li><li>A named device-engine broker.</li></ul> | `ctx/net.ts`, `net/safe-fetch.ts`, `net/proxy.ts`, `config/schema.ts` (owner this wave), `docs/config.md` | Upgrade refusal for undeclared origins; private alias enforcement; plan caps | high | Claude |

### Wave 3.2

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 3.2a | **Declared HTTP routes.** <ul><li>A `registerRouter`-style SDK binding over declared method, path, access, schema and purpose.</li><li>A kernel-owned table under `/plugins/<name>/…`.</li><li>Default-deny auth.</li><li>Rate limits keyed by plugin, route and verified account or client IP.</li><li>Lower manifest ceilings only.</li><li>Streaming and upgrades owned by the kernel, with credit.</li><li>Host cookies stripped; kernel CSP and frame policy.</li></ul> | `extensions/routes/**` (new), `extensions/host.ts` (route mount; owner this wave), SDK router API | Existing route matching semantics preserved; ambiguous patterns, path escapes and privileged headers rejected; cookie strip | high | Claude |
| 3.2b | **Embeds:** surface-scoped tickets with no kernel API authority. | `ui/embed-tickets.ts`, `ui/views.controller.ts` | A ticket is refused on `/api`; scope binding | high | Claude |
| 3.2c | **`connector@1` protocol.** <ul><li>Session handles.</li><li>`auth` returns a broker reference.</li><li>`onToolsChanged` becomes async.</li><li>Callback IDs for `onUnauthorized` and `onElicit`.</li><li>Paged catalogs and streamed results.</li></ul> | `tools/connectors*.ts` (adapter), new `extensions/isolated/codecs/connector.ts`, SDK connector types | Single unauthorized refresh; elicitation resume; credential never in the child | high | Claude |
| 3.2d | **Compose and Kubernetes docs (C3):** guard DaemonSet, rootless Engine, node labels; the Compose `extension-engine-proxy` profile. | `docs/deploy/**`, `docker/compose*.yaml` (comments and profile only) | Compose smoke | normal | Codex |

### Phase 3 plugin migration

| Task | Deliverable | Risk | Executor |
| --- | --- | --- | --- |
| P3.1 | Validate Slack and Lark long connections with gateway ownership, still in their current realm until phase 4's channel protocol. | normal | Codex |
| P3.2 | Move Browser, board/counter and file preview HTTP and embed surfaces. Move connector MCP and OpenAPI, and the search providers, as their egress paths qualify. Add plugins CI fixtures per surface. | normal | Codex |

## Phase 4: streams, policy and the hard gate

### Wave 4.1

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 4.1a | **Stream coalescing and batched credit (C4):** one frame per 16 ms or 8 KiB, with early flush at tool calls and the terminal frame; credit in 64 KiB / 64-event batches renewed at half use. Ordering, usage and the terminal status stay lossless. | `extensions/isolated/child-streams.ts`, `rpc.ts` credit paths | Lossless ordering and usage; throughput loss ≤ 5% | high | Claude |
| 4.1b | **Pooled groups for eligible revisions (`lanes.mode: auto`).** Eligibility is computed by the kernel: platform-owned, platform-scope approval, no raw-secret read, no full access. Per-invocation org binding and a per-org fence; revocation recycles the whole pooled group. | `lane-groups.ts`, new `extensions/isolated/pool-eligibility.ts` | An org-owned revision is never pooled; a revoked org is fenced while others serve; a recycled group on revision revoke | high | Claude |
| 4.1c | **Fail-closed policy RPC.** Approved mounts with bounded payloads. Missing, revoked, late or malformed decisions deny. A 16 KiB inline ceiling with handles above it. Measure the no-op chain against 5 ms added p95. | `extensions/hooks.ts`, new `codecs/hooks.ts` | Fail-closed on each failure; observers keep drop behaviour; latency measurement recorded | high | Claude |
| 4.1d | **`full` harness profile:** reference hardware docs, 2/4/8/16 replicas, the reference large deployment, steady plus burst, a rolling upgrade and a revision cutover; a manual workflow. | `packages/testing/src/isolation-load/profiles/full.ts`; `.github/workflows/isolation-load-full.yml` (Codex can own the workflow file as 4.1e) | Self-test at small scale | high | Claude |
| 4.1e | The workflow file and its docs for 4.1d. | `.github/workflows/isolation-load-full.yml`, `docs/deploy/isolation-capacity.md` | Workflow lint | normal | Codex |

### Wave 4.2: point protocols for streams and devices

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 4.2a | **`model-provider@2` over RPC.** `listModels` is credit-paged; `stream` carries deltas under credit; `embed` and `generateImage` run with handles. The vendor API key goes by reference. | `codecs/model-provider.ts`, `models/**` adapter, SDK types | Conformance suite in isolation; deadlines; media limits; replay unchanged | high | Claude |
| 4.2b | **`channel@1` over RPC:** brokered long connections and webhooks, callback IDs for inbound with acknowledgement only after durable admission, send, update and sendFile. | `codecs/channel.ts`, `channels/**` adapter, SDK types | A copied callback ID can't authorize a second connection; gateway lease; dual-replica | high | Claude |
| 4.2c | **Device controls and dial-in:** `ctx.dialIn` and `ctx.devices` handles, the `dialIn.*` callbacks (async `onClose`), and `requestSiteAccess` as an async kernel action. | `codecs/device-controls.ts`, `devices/dial-in/**` adapter | The handoff and approval behaviour preserved; no machine credential in the child | high | Claude |

### Wave 4.3: the hard gate (D4)

| Task | Deliverable | Risk | Executor |
| --- | --- | --- | --- |
| 4.3a | Run the `full` profile for the reference large deployment (one 100k org plus four 5k orgs) on the release candidate. Attach the report to the release PR. Every §1 budget, scaling within 15%, lanes and memory within 20% of §4, and zero `overloaded` rejections at target load. **Nothing in P4 starts until this passes.** If the warm path misses 5 ms, the profile decides the next step; the budget changes only with a maintainer ruling. | high | Claude (operator: maintainer) |

### Phase 4 plugin migration (after 4.3a only)

| Task | Deliverable | Risk | Executor |
| --- | --- | --- | --- |
| P4.1 | Migrate the model SDK transports off global fetch to `ctx.net`, including platform endpoints. Compare matched deadlines, first delta, throughput and cancellation. Move the model providers to isolation. | normal | Codex |
| P4.2 | Move the channel gateways (Slack, Lark, Telegram) and the Device Local controls. | normal | Codex |

## Phase 5: remote rendering, device streams, storage

| Wave | Task | Deliverable | Files | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 5.1 | 5.1a | **Remote client rendering bridge:** a separate asset origin, a MessagePort per revision and view, declarative nodes from the approved catalog, callback IDs, async `ClientStorage` and `useNavigate`, teardown on revoke. | `packages/plugin-client/src/**`, web `ClientHost` and bridge, `kernel/src/client/**` | high | Claude |
| 5.1 | 5.1b | **Full `device-provider@1` streams:** exec, file, metadata, background, service and stream handles under credit. | `codecs/device-provider.ts`, `sandbox/**` adapter | high | Claude |
| 5.1 | 5.1c | **`object-store@1` codec and startup ordering:** start before consumers; presign returns kernel-validated instruction handles; `uri` becomes async. | `codecs/object-store.ts`, `storage/**` adapter, start-gate ordering | high | Claude |
| 5.2 | 5.2a | Plugin-client docs, `gen:plugin-client`, web copy and changesets. | `packages/plugin-client` API report, docs | normal | Codex |
| 5.2 | P5.1 | Move the Collab, Memory and Local Agents client bundles where the bridge fits, then the Docker and E2B engine operations. | plugins repo | normal | Codex |
| 5.2 | P5.2 | **Object Store S3:** a startup and recovery proof on multiple replicas, then switch the required pin. | plugins repo + `packages/kernel/bootstrap.json` | high | Claude (proof), Antigravity (pin bump) |

## Remaining spec surfaces

The per-point tables in #1373 also cover `web-fetch@1` (stream lease beyond the 60 s unary RPC
ceiling), `conversation-target@1` and the device-access controls (`ensureService`, loopback and
site grants). These join phase 3 (`web-fetch`) and phase 5 (`conversation-target`, device access)
as additional codec tasks, following the same pattern as 2.3b/2.3c: one task per point, Claude,
high risk.

## Folded-in defects

| Defect | Task | Acceptance (from #1373) |
| --- | --- | --- |
| [#1371](https://github.com/capybara-hq/core/issues/1371) Google in extraManifest | 1.3c | The reviewed Google revision follows the same activation path from extraManifest and marketplace; provenance at pin authoring; offline approval and isolated sign-in or explicit full access |
| [#1368](https://github.com/capybara-hq/core/issues/1368) official pin-only refusal | 1.3a | A digest-valid revision with no publisher proof reaches the same review and execution decision, with no verified-publisher continuity |

## Open items while #1373 is in review

- Task boundaries follow #1373's roadmap at `fdc60cd4f`. If the maintainer changes the step
  order, the realm table or the revision grant schema, revisit phase 1 first, because 1.2a and
  1.3a–1.3d depend on it.
- #1385 is approved. C1–C4 are fixed. Only the load model numbers could move, and only by a
  maintainer ruling.
- The migration numbers are placeholders until merge.

## AGENTS.md rules touched

- None by this plan itself. The implementation tasks apply the rules named in the two specs'
  sections, and task 1.4e writes those AGENTS.md changes.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
