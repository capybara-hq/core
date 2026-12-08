# Extension permission model implementation plan

**Status:** Phase 1 is complete; `rc.181` (1.5a enforcing cutover), `rc.182`, and `rc.183` (kernel
`rc.155`) are released, and prod has been running `rc.183` since 2026-12-07. Phase 2 prerequisites
are complete — #1622 (silent tool invocation moved to a reviewed permission, T1–T11, approved on
prod `rc.185`) and #1627 (the `runc` 1.1.x swap race, fixed in #1678); Wave 2.1 starts on
2026-12-08. This plan implements two specs, both approved by the maintainer on 2026-12-04:
- the [extension permission model](../specs/2026-12-04-extension-permission-model-design.md) (#1373);
- the [isolation capacity](../specs/2026-12-04-isolation-capacity-design.md) design (#1385,
  decisions D1–D4).

Rework issue: [#1367](https://github.com/capybara-hq/core/issues/1367).

Execution follows the `wave-planned-subagent-development` skill:
- Tasks in one wave touch disjoint files and run in parallel.
- A `high` task is reviewed alone on the most capable model.
- `normal` tasks in a wave share one batched review.
- The next wave starts only after the current wave's Important findings are fixed.

## Conventions

- **Risk.** `high` covers a trust boundary (authorization, grants, code execution, secrets,
  egress), a data migration, multi-replica concurrency or a cross-tenant rule. Everything else is
  `normal`.
- **Executor** (suggested):
  - **Claude:** kernel authorization, grants, the full-access path, cross-process context,
    extension-point protocols, capacity and lanes.
  - **Codex:** UI pages, docs, lints, CI jobs, plugin moves and migrations of moderate risk.
  - **Antigravity:** small mechanical items such as manifest purpose text and pin bumps.
- **Files.** The paths in a task are the ones it owns, and it stages only those. Each shared file
  has exactly one owner per wave, named in that wave's **Shared files** line. Other tasks hand
  that owner their lines. The shared files are:
  - `packages/kernel/test/unit-tests.json` and `container-tests.json`, and the testing package's
    list;
  - `packages/plugin-sdk/src/permission-catalog.ts`;
  - `packages/kernel/src/config/schema.ts` together with `docs/config.md`;
  - the `gen:package-schemas` and `gen:agent-docs` outputs;
  - the SDK API report and `apps/web/messages/*.json`;
  - `packages/kernel/src/platform/ops/extensions-admin.ops.ts` and `platform/exclusions.ts`.
- **Generated outputs** are never deferred. Each PR regenerates the API reports, package schemas
  and agent docs when it rebases onto its predecessor, because the output is deterministic. A wave
  whose tasks all touch one generated output lands as one stacked PR instead.
- **Migrations** take the next free number at merge (`NNNN` below). A table with `org_id` ships its
  `org_scope` RLS policy in the same file. Destructive statements carry the exemption comment the
  writing-migrations skill requires.
- **Every PR:**
  - runs `pnpm verify --fast` and the touched tests;
  - adds new unit and container tests to their lists through the wave's list owner;
  - includes changesets;
  - runs `pnpm check:platform-ops` and the platform parity test when routes change.
- **Plugins repository** tasks (prefix `P`) land in `capybara-hq/plugins` and release revisions
  with provenance before core bumps the pins.

## Rollout fence: shadow mode until 1.5a

Main releases continuously, and existing deployments such as prod have installed revisions without
purposes. So, from the grant store (1.2a) until the enforcing cutover (1.5a), the
new admission paths run in **shadow mode**:
- They write grants and compute every decision (per-revision grant, execution realm, full access
  for `host.no-isolation`, start-gate result).
- They show the decision in the inventory and in `capybara bootstrap review`.
- They **never refuse** a start, registration, load or call on account of the new rules.
- The existing approval path keeps governing admission in shadow mode.

Task 1.5a turns enforcement on and deletes the shadow switch and the old path in the same change.
This is a one-time rollout fence, not a compatibility layer: it has no setting, and nothing remains
of it after 1.5a. Purposes stay optional in manifests until 1.5a: lint warns, review shows the
missing rows, and the inventory reports **Republish with purposes**. After 1.5a they are required.

## Release trains

A contract change ships as **one train**: SDK release candidate, then plugins republish against
it, then core bumps the pins and cuts the kernel release. Core cuts no release candidate between
the SDK rc and the pin bump for that contract. Each codec task names its train. Capacity-only
changes (C2–C4) ship in ordinary kernel releases.

Trains are **batched**: one SDK release candidate and one plugin republish per phase where the
contracts allow it, not one train per point.

## No compatibility, milestone upgrades (maintainer decision 2026-12-06)

Capybara has never been publicly released and prod is a demo deployment. This plan therefore does
no work only to carry existing deployments across a change. Where a row below says otherwise, this
section wins:
- **Breaking, one-step changes.** Legacy tables, columns, paths and switches are deleted directly:
  no archive, no rename to fail old images closed, no rollback-image tests, no rollback notes beyond
  "restore the pre-upgrade backup".
- **No prod-only preparation steps.** A train is not split so that prod can take an intermediate
  release first. Prod upgrades at a milestone (the phase 1 enforcing cutover, then each phase's
  end) and is fixed on the spot if needed; intermediate releases are verified on CI and locally.
- **1.5a, simplified:** the private-endpoint declarations ship with the enforcing release (SDK rc →
  plugins republish → one kernel release carrying the pin bumps and enforcement; no separate core
  release and no prod import before it). The init-stage preflight is dropped: the start gate
  already refuses a missing required grant and prints the command. The migration drops the legacy
  approval relation and its columns. The remaining legacy approval surfaces (CLI and routes),
  compatibility branches for earlier installs and the lint warnings that were to become errors are
  deleted or made errors in the same release. Details (coordinator rulings 2026-12-06, #1519):
  - **One-time stop-the-world upgrade.** The enforcing release drops the legacy relation, which
    replicas of the previous image still read, so this one upgrade stops every replica, runs
    `capybara migrate`, then starts the new image (Compose `init` already runs before the serving
    roles). This is an exception for this release only: multi-replica, no-restart upgrades and
    expand-then-contract extension migrations stay requirements for every other release.
  - **Prod's manual steps** are a short runbook in `docs/deploy/release.md` (Permission-model
    rollout), run by the maintainer in a downtime window the maintainer schedules: the published
    preseed hash does not match prod (the batch hash binds prod's earlier grants), so the start
    gate refuses the required pins until `capybara bootstrap review` and
    `capybara bootstrap approve --review-hash <hash>` run; a plugin that is not a bootstrap plugin
    and needs full access is approved again on its permission page.
  - **Undeclared aliases** (an alias that lists a plugin which does not declare it) are reported
    by the start log and the admin health overview (#1523); no preflight refuses them.
  - **The migration's PR** also removes every other reader of the legacy relation: erasure's
    `approved_by` cleanup, the approved-permissions seam's legacy implementation (re-implemented on
    grants) and `extensions/approvals.ts`. The tables and columns it drops are listed to the
    coordinator before that PR opens.
  - **Before the lint warnings become errors,** `capybara-plugin check` runs clean on the plugins
    repository.
- **Mark tasks (2.5, 3.3, 4.4, phase 5):** marking a point isolatable moves the existing full-access
  grants of its providers to pending review; an administrator approves the isolated placement once.
  There is no automatic drain, no automatic retirement of full-access grants and no "unmark"
  rollback path. The evidence gates themselves stay (P2.1/P2.2, the 4.3 hard gate, the S3 proof):
  they prove correctness, they are not compatibility.
- **Phase 5 storage:** switch the required pin directly once the S3 startup and recovery proof
  passes; no period with the previous pin and grant kept alongside.
- **Kept, because they are product requirements and not compatibility:** multi-replica, no-restart
  upgrades (including expand-then-contract extension migrations), fail-closed authority, evidence
  before marking a point isolatable, and full access with acknowledgement on hosts without
  isolation.

## Every plugin isolated, high concurrency (maintainer decision 2026-12-08)

On 2026-12-08 the maintainer confirmed that two goals stand: every plugin eventually runs isolated,
and the architecture serves high concurrency on multiple replicas. Two plan changes follow
(coordinator, #1519):
- **Policy hooks and model providers register from isolation.** Phase 1 left them in process only
  under server full access (AGENTS.md **Extensions**: "only in-process revisions (server full
  access granted) register policy hooks or model providers"). Their codecs now carry the
  fail-closed guarantee instead (#1373, "Every plugin isolated"): 4.1c for policy hooks, 4.2a for
  model providers. The AGENTS.md line and the writing-extensions skill's **Rules from AGENTS.md**
  change in the PR that lands each task, not earlier, since until then the rule describes the
  code. The replacement keeps AGENTS.md within its line budget.
- **The ramp moves to the end of phase 2.** The `capacity` and `scale` profiles (formerly 4.1e) are
  built as 2.7a once C2 has landed, and run once on reference-class hardware as an advisory
  baseline (#1385 §9). Problems surface before phases 3 and 4 build on the lane model. The hard
  gate (4.3a/4.3b) is unchanged and reruns on the release candidate.

## Roadmap mapping

| Phase | #1373 roadmap step | #1385 step | Exit gate | Rollback |
| --- | --- | --- | --- | --- |
| 1 | 1: vocabulary, review, revision grants, bootstrap approvals, provenance, point removal, #1371, #1368 | C1: **grant epoch first**, capacity config, metrics, usage counters, `ci` harness | The enforcing release (1.5a) passes CI; prod upgrades to it at the phase 1 milestone and the inventory shows nothing pending | Restore the pre-upgrade backup (no compatibility, 2026-12-06) |
| 2 | 2: scoped secrets, CSS-only clients, single-response codecs | C2: lane groups, classes, fair queuing, scaling, prewarm, socket transport, config by version; at its end the `capacity` and `scale` profiles and an advisory baseline run (2.7a) | P2.1 verifies sign-in isolated, then 2.5a marks identity isolatable; the 2.7a baseline is recorded on #1519 and its misses have fix tasks | Restore the pre-upgrade backup (no unmark path, 2026-12-06) |
| 3 | 3: egress upgrades, secret references, HTTP routes, embeds, connectors, web-fetch | C3: PostgreSQL multiplexer, guard per node, node budget | Slack/Lark long connections validated; connectors and search providers qualify and are marked isolatable | Restore the pre-upgrade backup (no unmark path, 2026-12-06) |
| 4 | 4: device controls and dial-in, fail-closed policy RPC, model and channel streams | C4: coalescing, batched credit, pooled `auto` groups, the gate runs of the `capacity` and `scale` profiles | **Hard gate (D4, amended 2026-12-05): 4.3a single-node capacity and 4.3b linear scaling on reference-class hardware, with the 4.3c sizing table, on the RC and attached to the release PR, before 4.4a/4.4b mark models and channels isolatable** | Restore the pre-upgrade backup (no unmark path, 2026-12-06) |
| 5 | 5: remote rendering (own plan), device-provider streams, storage startup, conversation-target, device access | — | S3 startup and recovery proof before the required pin switch | Restore the pre-upgrade backup (direct switch, 2026-12-06) |
| Parallel | Supervisor availability ([#1347](https://github.com/capybara-hq/core/issues/1347)) | — | Inventory keeps unsupported hosts and affected providers visible | — |

**Isolatable is marked per point, on evidence.** A codec landing never moves a provider by itself.
The capability catalog keeps every provider contract as the `unsupported provider contract`
forcing key until that point's **mark task** flips it, gated on evidence. Without the flip, the
spec's "drain when an isolated form is available" never triggers. Until then the harness and
plugins CI force isolation through test config, never through the catalog.

## Phase 1: permissions, grants and the grant epoch

### Wave 1.1

**Shared files:** test lists → 1.1a. `config/schema.ts` and `docs/config.md` → 1.1a.
`permission-catalog.ts`, package schemas and agent docs → 1.1b.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 1.1a | **Grant epoch (C1, first; PR #1391).** <ul><li>`extension_grant_epoch` (deployment-wide, no `org_id`).</li><li>Deferred constraint triggers on every table the grant check reads bump it at commit, once per transaction, so every existing and future revoking writer bumps it in its own transaction (audit-only updates skip; TRUNCATE has a statement trigger). A guard test compiles the check and fails on a read table without the trigger. Tasks 1.2b, 1.3b and 1.3e get their bumps through the same triggers; a new table they add to the check needs the trigger.</li><li>Each replica reads the epoch once per second, unscoped (no `org_id`), on its own one-connection pool with server-side timeouts. A cached grant is valid only at the current epoch and while the last read is younger than `grantEpochMaxAgeMs` (3 s); otherwise admission fails closed. In-flight grants are fenced within 5 s of a revocation or of the last successful read.</li><li>`GRANT_TTL_MS` is removed, with a 5 min backstop revalidation.</li><li>An LRU grant cache keyed by extension instance and org with `grantCacheEntries` (10,000).</li></ul> | migration `0234_extension_grant_epoch.sql`; `extensions/isolated/authorization.ts`; new `extensions/grant-epoch.ts`; `erasure/org-catalog.ts` fingerprint; config fields | Writer tests: each existing revoking writer bumps once, rollback and audit-only updates do not. Stale epoch fails closed. Dual-replica: drop the hint on the sibling, revoke, refusal and in-flight abort within 5 s; an unaffected org keeps serving; an epoch outage fences within 5 s | high | Claude |
| 1.1b | **Permission catalog (SDK) and repo fixtures.** <ul><li>Inline `purpose: { zh, en }` per declaration or enumerated family, optional until 1.5a (lint warning).</li><li>A versioned capability catalog shared by the SDK, plugin-tools and the kernel: canonical keys from `permissionKeys`, exactly one risk per family, separate families for policy mounts and the four Sensitive observe mounts.</li><li>Every provider contract carries the `unsupported provider contract` forcing key.</li><li>Kernel risk sentences.</li><li>Add purposes to `plugins/model-fake` and to every fixture manifest under `packages/testing/fixtures/extensions/*`.</li></ul> | `plugin-sdk/src/permissions.ts`, `permission-catalog.ts` (owner), `plugin-manifest.ts`; `kernel/src/extensions/permission-set.ts`, `permission-view.ts`; `plugins/model-fake/**/plugin.json`; `packages/testing/fixtures/extensions/*/…plugin.json`; SDK API report, package schemas, agent docs (owner) | Exhaustive family-to-risk test; overlapping purposes rejected; escaped display; all fixtures validate | high | Claude |
| 1.1c | **Egress lint (ctx.net bypass).** <ul><li>Fail direct global fetch, socket/HTTP/upgrade libraries, child-process egress and vendor SDK default transports outside approved broker adapters, in server code and bundled dependency paths.</li><li>An exception becomes a full-access declaration (`permissions.fullAccess.rawEgress` with a purpose).</li><li>**Plugin repository findings are warnings until 1.5a**, which flips them to errors. Core reports errors throughout. P1.2b must have routed or declared every official plugin before then.</li><li>Owns the `tools/checks/README.md` row for both new guards; 1.2e adds no row.</li></ul> | new `plugin-tools/src/check/egress.ts` and fixtures; `plugin-tools/src/check/run.ts`; `tools/checks/README.md` | Red fixture per forbidden form, then a clean fixture | normal | Codex |
| 1.1d | **Isolation-load harness, `ci` profile (C1).** <ul><li>Real replicas, supervisor and guard, with today's per-lane gate as the baseline.</li><li>model-fake, a fixture channel and a fixture connector.</li><li>Zipf principals and an in-process control arm.</li><li>Isolation forced through test config.</li></ul> **The sibling-replica revocation check needs 1.1a.** Develop against 1.1a's branch, or merge after it and enable that check then. | new `packages/testing/src/isolation-load/**`; fixtures `packages/testing/fixtures/extensions/isolation-load-*` | Self-test reports p50/p95/p99, cold-wait, rejections and sibling revocation (hands its container-list line to 1.1a) | high | Claude |

### Wave 1.2

**Shared files:** test lists → 1.2b. `config/schema.ts` and `docs/config.md` → 1.2c (it folds
1.1a's capacity fields into the presets). SDK API report, package schemas and agent docs → 1.2d.
`permission-catalog.ts` → 1.2e.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 1.2a | **Grant store migration (PR #1395).** <ul><li>`extension_revision_grants` keyed `(plugin, version, sha512, generation)` (hex sha512 of the archive; a new review after revocation or retirement is the next generation, at most one live per revision): keys, purposes digest, per-key bilingual rows, full-access realms with forcing keys (each realm also a revocable `execution.full-access:<realm>` key), review hash, state, revoked and retired keys, retired forcing keys per realm, approver, approval scope (`named` orgs in `extension_revision_grant_orgs`, RLS), source and the authority exercised (continuity carries its source's), verified publisher, continuity source.</li><li>`extension_installs.approved_version/sha512/generation` (foreign key to a grant) and `candidate_version/sha512` (no grant needed); empty on inherited databases. `extension_packages.sha512` (nullable; written by 1.2b).</li><li>The grant store module `ExtensionRevisionGrants`. Every write bumps the grant epoch through the 0234 triggers.</li><li>Account and org erasure rules and the schema fingerprint.</li></ul> | migration `NNNN_extension_revision_grants.sql`; new `extensions/revision-grants.ts`; `extensions/state.module.ts`; `erasure/account-batches.ts`, `account-residual.ts`, `org-rules.ts`, `org-catalog.ts` | Store and query round trip; state transitions and re-review; per-realm revocation and retirement; concurrent recording; epoch bumps; erasure; RLS on the named scope; inherited and fresh databases | high | Claude |
| 1.2b | **Shadow revision approvals (PR pending).** <ul><li>Each installed revision resolves against its own live grant (no `isOlder`): `granted`, `partially_revoked` (with the refused keys), `missing_grant`, `missing_purposes` (Republish with purposes) or `unknown_digest`, next to the legacy decision, which keeps governing; nothing refuses. No grant is minted from a legacy snapshot approval: first grants come from 1.3a and 1.3c, so every revision shows `missing_grant` until then.</li><li>`ExtensionRevisionApprovals`: `decisions()` and `startGate()` for the inventory and 1.3c's review; `promote()` promotes under the revision's own grant (a rollback rechecks its own), or records a continuity grant under the store rules in the same transaction before promoting, or leaves the revision as the candidate.</li><li>The start-gate facts ("missing required approval", "register only after the grant") are logged after the start and after each install convergence, never refused.</li><li>`extension_packages.sha512` written at ingest (`blobs.ts`) and backfilled by the idempotent `extension-package-sha512-backfill` worker job.</li><li>Grant revocations bump the epoch through the 0235 triggers. The legacy `planApprovals` and its `isOlder` stay until 1.5a deletes the old path.</li></ul> | new `extensions/revision-approvals.ts`, `extensions/package-digest.job.ts`; `extensions/blobs.ts` (sha512 at ingest), `revision-grants.ts` (`continuityProblem`), `state.module.ts`, `host.ts` (shadow report), `roles/worker.module.ts`; test lists (owner) | Decision matrix (own grant, partial, missing grant or purposes, unknown digest, no inheritance across versions); ingest digest and backfill; start gate; promotion with continuity, refusal and rollback; epoch bump | high | Claude |
| 1.2c | **Capacity config, metrics, usage counters (C1).** <ul><li>The `extensionHost.capacity` presets, absorbing 1.1a's fields.</li><li>§7 metrics.</li><li>`extension_usage` with RLS and a 10 s flush.</li></ul> | `config/schema.ts`, `docs/config.md` (owner); new `extensions/isolated/metrics.ts`, `usage.ts`; migration `NNNN_extension_usage.sql` | Preset resolution; flush increments; label cardinality | high | Claude |
| 1.2d | **Remove `config-source@1`, `secret-store@1` and extension-side `ctx.extensionPoints.get` / `list`.** SDK release train: SDK rc, plugins republish without them, then core. | `plugin-sdk/src/extension-point.ts`, `ctx.ts`, `agent-docs/extension-points/{config-source,secret-store}.md`, `kernel/src/extensions/registry.ts`; SDK API report, package schemas, agent docs (owner) | `check:sdk-api`; the registry rejects the removed names | normal | Codex |
| 1.2e | **Execution-realm and provenance primitives (PR pending)** (needed by 1.3a's reviewHash, 1.3b's tier and 1.3c's batch hash). <ul><li>Catalog: `PERMISSION_REALM_FIT` says where each family runs (isolated, server, browser, device, an extension point, or kernel-generated); `ISOLATED_EXTENSION_POINTS` lists the points marked isolatable (today `trigger-source@1`, flipped only by mark tasks); `ISOLATED_CLIENT_REALM_AVAILABLE` stays false until the remote-rendering bridge exists, so every client entry needs browser full access. `config-source` and `secret-store` leave the custodian list.</li><li>`extensions/execution-realm.ts`: the pure decision per spec row (declarative, isolated, full access per server, browser and device realm with forcing keys, `host.no-isolation`, isolation unavailable when the supervisor fails, a config schema outside the isolated subset forcing the server realm; unknown keys fail closed), with a parity test against today's isolated admission and the `execution.full-access:<realm>` keys a grant carries.</li><li>`catalog/provenance.ts`: normalization of a verified GitHub Actions identity (issuer, identity, repository and its ids, workflow, and a ref class: a branch exactly, every release tag as one class; the exact ref and commit are shown, not compared) and the evidence classification (`verified`, `pin_only`, `none`, refused for an integrity mismatch or an official revision without official proof under `require`; an official revision signed by anyone else is never anchored). `verifyPublisher` in `packages/official-publisher.ts` verifies any GitHub Actions publisher; `verifyOfficialPublisher` adds the official identity.</li><li>`extensions/review-hash.ts`: the canonical reviewed display (rows with risk and change against what the previous grant still serves, `regranted` for a revoked key, the previous grant's revocation state, the kernel-written warnings rows and one fixed full-access sentence per realm, realms, scope, authority, publisher evidence, previous approval, catalog and contract versions) and `review:v1:<sha256>`.</li><li>Manifest lint (`plugin-tools/src/check/permission-review.ts`, run by the plugin-pack check, the plugin bootstrap check and core's `check:bootstrap --network` as `bootstrap-permissions`): purposes not matching a declaration, unknown scopes, full access without a purpose and an unreviewable extension fail; missing purposes warn until 1.5a; the execution fit and forcing keys are always printed.</li></ul> | new `extensions/execution-realm.ts`, `catalog/provenance.ts`, `extensions/review-hash.ts`, `plugin-tools/src/check/permission-review.ts`; `packages/official-publisher.ts`; `plugin-tools/src/check/plugin-pack.ts`, `plugin-tools/src/bootstrap/check.ts`; `permission-catalog.ts` (owner) | Decision table per spec row; provenance on real attestations and normalization cases; hash stability and binding; red lint fixtures | high | Claude |

### Wave 1.3

**Shared files:** test lists → 1.3a. `config/schema.ts` and `docs/config.md` → 1.3c
(`bootstrap.approvedReviews` and `extensionPermissions.autoApprove`). `extensions-admin.ops.ts`
and `exclusions.ts` → none this wave.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 1.3a | **Review, upgrade and provenance (#1368).** <ul><li>Prepare and confirm bind `reviewHash` (1.2e) to identity, the permission and purpose display, the previous approval and diff, org scope, approver authority, risk contract version, provenance and realms.</li><li>Re-consent rules.</li><li>Grants bind the purpose rows of `purposeRowsOf` (1.2b), including the kernel-written row of each `migration.warnings:` digest key, so a changed warnings digest needs review.</li><li>Continuity: same verified publisher, subset of keys, identical retained purposes; carries authority forward; records `extension.full_access_continued`.</li><li>**#1368:** a pin-only, digest-valid revision gets the same review and decision with no publisher continuity.</li><li>Note from #1458 (1.3c): once `REVIEWED_GRANTS` is provided, switch the extra-manifest pin path (#1371, `installedExtensionTier`'s `extraPins` parameter, today the plain grant store filtered to live human grants in `kernel-lifecycle.ts`) to the same reviewed-grant interface. Done in 1.3a: `kernel-lifecycle.ts` passes `REVIEWED_GRANTS` for both.</li><li>**Shipped (PR pending):** `extensions/revision-review.ts` builds the review at prepare (`review.extension.revision`: the 1.2e display and hash with the prepared scope, the consent `granted` / `continuity` / `review` with its reason, the realms to acknowledge, a block for missing purposes or unknown keys) and rechecks it at confirm in the commit transaction (any drift is `plugin.review_stale`); a person's confirm records a `review` grant for the scope chosen, or a `continuity` grant carrying the approved grant's authority with `extension.full_access_continued`; a confirm without a person records none. Publisher evidence comes from the npm and marketplace paths (official require: the official identity; official pin-only: `pin_only`; other npm: any verified publisher, else `none`). `ExtensionAdminOps.install` promotes the install's approved revision or records the candidate (a downgrade is a rollback). Shadow statuses `awaiting_acknowledgement`, `scope_exceeds_grant` and `realm_uncovered` (1.3b's `uncoveredForcing`). `ExtensionRevisionApprovals` implements 1.3b's `ReviewedGrants` (`REVIEWED_GRANTS`) so its tier admits a reviewed pin-only official revision. The host isolation state comes from 1.4j's per-replica isolation status (`IsolationStatusReader`; `provisionalHostIsolation` is removed).</li></ul> | `catalog/plugin-import.ts`, `plugin-upgrade.ts`, `platform-import-update.ts`, `marketplaces.service.ts` | Re-consent matrix; continuity rules; #1368 acceptance; an integrity mismatch always refuses | high | Claude |
| 1.3b | **Full-access realms (shadow).** <ul><li>Wire 1.2e's decision into `tier.ts` and `admission.ts`: `assertIsolatedSection` reads `ISOLATED_EXTENSION_POINTS` instead of its hardcoded `trigger-source@1`, and admits an isolated server beside an in-page client entry under a browser full-access grant (the one divergence the 1.2e parity test records).</li><li>`host.no-isolation` requires a covering grant. In shadow mode this is computed and shown, never refused.</li><li>A configured but failing supervisor fails closed. That is today's behaviour, so it stays enforced.</li><li>When the supervisor becomes available: fence, drain and retire host-reason grants, with an epoch bump.</li></ul> | `extensions/isolated/tier.ts`, `admission.ts`, `extensions/lifecycle.ts` (generation swap) | Shadow decisions per spec row; retirement path; epoch bump test | high | Claude |
| 1.3c | **Bootstrap review and approve, start gate (shadow), #1371, testing and Compose.** <ul><li>`capybara bootstrap review [--print-review]` and `approve --review-hash` in the migrate init stage.</li><li>One transaction exchanges the batch hash for the grants.</li><li>The `bootstrap.approvedReviews` preseed is audited as operator (config).</li><li>The start gate computes "missing required approval" and, in shadow mode, logs it and shows it in review without refusing.</li><li>Config-declared extensions (no stored package, so no recorded sha512 for 1.2b's decisions): record the sha512 of their captured archive and resolve their revision grants in the same review and start gate.</li><li>**#1371:** the Google extra-manifest pin follows the marketplace activation path.</li><li>`extensionPermissions.autoApprove` outside production only, with a banner and source `auto`; refused in official images (a build marker in `docker/`) and with `NODE_ENV=production`.</li><li>Testing helpers that seed approvals and grants (`packages/testing/src/kernel-helpers.ts` and the app factory).</li><li>Host profile (from 1.4j): the bootstrap review computes realms for a host whose isolation is configured as available and otherwise not configured, offline and before any replica probes; it does not read the live per-replica isolation status, so the batch hash is the same on the operator's machine and at runtime.</li></ul> Compose and the quickstart move to 1.3f. | `apps/capybara/src/commands/bootstrap.ts`, `start.ts`; `extensions/bootstrap.ts`, `bootstrap-extra.ts`, `bootstrap-manifest.ts`, `bootstrap-packages.ts`, `bootstrap-defaults.ts`; `config/schema.ts`, `docs/config.md` (owner); `packages/testing/src/kernel-helpers.ts`, app factory | Stale hash rejected; offline approval; preseed audit; shadow gate never refuses; autoApprove refusal in official and production modes; #1371 acceptance | high | Claude |
| 1.3f | **Compose quickstart guarantee** (maintainer decision 2026-12-04). <ul><li>The official Compose quickstart preseeds `bootstrap.approvedReviews` with the batch review hash for that release's pins. The release workflow generates and publishes it with P1.3's hashes, and Claude reviews them.</li><li>Compose init runs `bootstrap approve` from the preseed, for the quickstart, dev and smoke stacks.</li><li>An e2e test: a fresh `docker compose up -d` from the quickstart files gives a usable deployment (sign in, start a conversation, plugins serving) with no manual approval step.</li><li>It holds in shadow mode and after 1.5a.</li><li>The batch hash binds each revision's previous approval (the live grant of the install's earlier approved revision; 1.3c). A published preseed hash therefore matches only deployments with no live grant on an earlier approved revision of a pinned plugin (fresh installs). Others recompute it with `capybara bootstrap review --print-review` (P1.4).</li><li>Host profile (from 1.4j): the bootstrap review computes realms for a host whose isolation is configured as available and otherwise not configured, offline and before any replica probes; it does not read the live per-replica isolation status, so the batch hash is the same on the operator's machine and at runtime.</li></ul> | `docker/compose*.yaml` (init), the quickstart files and their release-time preseed generation (`tools/release/**`), `docker/smoke/**` (the fresh-up e2e) | Fresh-up smoke on CI with no approval command; preseed hash matches the release's pins; a stale preseed is rejected and the start gate names the command | high | Claude |
| 1.3d | **Server-side full-access acknowledgement.** Confirming a revision with full access requires one explicit acknowledgement per affected realm, bound to the `reviewHash` and checked by the kernel, never only by the UI or the CLI. | `catalog/plugin-import.ts` confirm path — owned by 1.3a. **So 1.3d is a sub-task of 1.3a** (same implementer, separate commit and review), recorded as its own ID | A confirm without the per-realm acknowledgement is refused; an acknowledgement for another hash is refused | high | Claude |
| 1.3e | **Revocation and leases (shadow).** <ul><li>State and audit in one transaction, plus an epoch bump.</li><li>A local fence after commit and a fan-out hint.</li><li>Registration keys withdraw registrations. Capability keys refuse `ctx` with `ExtensionPermissionError` and close handles and gates. Full-access revocation unloads the generation and starts an isolated one when the remaining grants fit.</li><li>Leases revalidate within 5 s; **Partially revoked**.</li><li>In shadow mode the leases compute and report the decision only (coordinator ruling on #1424); 1.5a enforces it.</li></ul> | new `extensions/revocation.ts`; `ctx/create-ctx.ts` | Dual-replica: hint dropped, refusal by 5 s, unaffected permissions serve; partial revocation; epoch bump test | high | Claude |

### Wave 1.4

**Shared files:** test lists → 1.4a. `extensions-admin.ops.ts` and `exclusions.ts` → 1.4a.
`apps/web/messages/*.json` → 1.4d.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 1.4a | **Kernel routes and Platform operations.** <ul><li>New review, approve, revoke and inventory routes on shared schemas. Review returns a handoff card. Approval, including full access, gets the `human security consent` exclusion and is refused unattended.</li><li>It **replaces** `POST /api/v1/admin/extensions/:name/approve` and its exclusion ("Approves an extension's permission manifest, a trust decision"), and the `capybara extensions review/approve` CLI pair. The catalog import confirm routes (`admin-catalog.controller.ts` import and update confirm) move onto the new reviewHash and acknowledgement contract (the optional `fullAccessAcknowledgement` field of 1.3d is already there). The catalog scope edit route shows when a wider scope exceeds the live grant's approval scope and hands off to a review for it (refused at 1.5a). The paired operations and exclusions are removed or rewritten with the routes.</li><li>**Shipped (#1474):** `extensions/permissions.schemas.ts` (the shared contract), `permissions.controller.ts` and `permissions.service.ts`: `GET /api/v1/admin/extension-permissions` (inventory with shadow decisions, grants with serving and withdrawn keys, approved and candidate revisions, per-replica shadow placements), `GET …/:name/review`, `POST …/:name/approve` (the super admin re-checked, the revision grant and, until 1.5a, the legacy snapshot in one transaction; a human security consent exclusion, no operation), `POST …/:name/revoke` (`enforced: false` until 1.5a). Operations `extensions.permission-inventory`, `extensions.permission-review` (handoff to the extension's admin page, `permissionConfirmUrl`, which 1.4d points at its confirm page), `extensions.revoke-permissions`, `extensions.isolation-status`. `capybara extensions review/approve` print the operator review; `approve` writes the legacy approval as before and, with `--review-hash` (and `--acknowledge-full-access`), records an `operator_cli` grant. From 1.5a `--review-hash` becomes required (update the docs and the compose smoke then). The catalog scope preview shows `grantScope` when a target exceeds the approved grant; `plugins.set-scope` and token writes only narrow (`plugin.scope_widening_not_allowed`, handoff to the plugin page). The org catalog item read carries `fullAccessDisclosure` for org admins. The legacy `POST /api/v1/admin/extensions/:name/approve` stays until 1.4d switches the web (maintainer decision 2026-12-05, option A).</li></ul> | new `extensions/permissions.controller.ts`, `permissions.schemas.ts`; `extensions/admin-ops.ts`; `catalog/admin-catalog.controller.ts`; `platform/ops/extensions-admin.ops.ts`, `exclusions.ts` (owner); `apps/capybara/src/commands/extensions.ts` | Parity; unattended approval refused; super admin only | high | Claude |
| 1.4c | **Audit in affected orgs (cross-tenant).** <ul><li>Full-access approval, continuity and revocation, enablement of an optional full-access plugin, and browser kill go to the deployment audit.</li><li>Each is surfaced in every affected org's audit view.</li><li>No secret values, session material or payloads.</li></ul> | `audit/**` (event registry and org surfacing), the emit sites in `revocation.ts` and `revision-grants.ts`, and the event type for browser kill (emitted by 1.5b) | An org sees exactly the events that affect it, not another org's; payload redaction | high | Claude |
| 1.4d | **Confirm page and upgrade diff.** <ul><li>Grouped by risk.</li><li>A full-access warning per realm with separate unchecked controls, sending the 1.3d acknowledgements: `fullAccessAcknowledgement: { reviewHash, realms }` on both confirm routes, `reviewHash` being `review.extension.revision.hash` and `realms` exactly `review.extension.revision.acknowledge`. Until this ships, a web confirm records no revision grant (shadow); from 1.5a it is refused.</li><li>Upgrade diff ordering.</li><li>The `host.no-isolation` notice links to the isolation guidance and the host check command shown on the 1.4k status card.</li><li>Removing the legacy `POST /api/v1/admin/extensions/:name/approve` (with its exclusion) also removes the web approval of config-declared extensions' legacy snapshots: those are approved with `capybara extensions approve` until 1.5a (their revision grants come from 1.3c's bootstrap approval).</li></ul> | `apps/web/src/app/(app)/admin/plugins/import/**`, `apps/web/src/components/plugins/review/**`, `apps/web/messages/*.json` (owner) | States at three widths, en/zh; visual baselines via `visual-update` | normal | Codex |
| 1.4e | **Inventory and partial revocation pages.** The admin inventory: pending, **Republish with purposes**, unsupported hosts, shadow decisions (the execution realms from 1.3b's `ExtensionHost.shadowExecutions()`: placement, uncovered forcing keys, a retired host reason), and the Partially revoked rows with the withdrawn keys. | new `apps/web/src/app/(app)/admin/plugins/inventory/**`, `admin/plugins/pending/**` | States at three widths (messages via 1.4d) | normal | Codex |
| 1.4j | **Isolation status projection** (maintainer decision 2026-12-04). A super-admin read route and Platform operation return the isolation state: <ul><li>**Configured** (`extensionHost.isolation` set): the exact result of the kernel's existing supervisor preflight and readiness, either enabled or the check that failed (Engine runtime requirements, guard reachability, image, PostgreSQL socket), plus the plugins paused because of it.</li><li>**Not configured:** only `not_configured`. The kernel does no guessing or partial detection of host capabilities from inside its container.</li><li>**Private endpoints (note):** the admin health overview already reports `privateEndpointGaps` (a brokered pin's private platform endpoint without an alias). This card or a later task can also list the configured `net.privateEndpoints` aliases, their origins and plugins (no admin UI for them beyond config today).</li><li>**Shipped (#1474):** migration 0239 `extension_replica_isolation`: each replica writes its probe (named checks `guard_reachability`, `engine_runtime`, `image`, `postgres_socket` from `probeExtensionSandboxChecks`) and its 1.3b shadow placements after each convergence, pruned by heartbeat and removed on a clean stop; a replica without the supervisor records `not_configured` and probes nothing. `IsolationStatusReader` (`extensions/isolated/status.ts`) gives the deployment state (failing if any live replica fails, available only if all pass, unknown before any probed, which the shadow decisions treat as failing), the paused plugins and the per-plugin placements. Permission reviews bind only the host profile (configured counts as available, as in the bootstrap review): available and failing need the same grants, so a flapping probe never makes a review stale; the review view shows the live state beside it; `GET /api/v1/admin/extension-isolation` adds the deployment's private endpoint gaps (`readDeploymentPrivateEndpointGaps`, shared with the admin health). Bootstrap review keeps its offline host profile (configured counts as available) because its batch hash is computed before any replica probes.</li></ul> | new `extensions/isolated/status.ts`, a route on `extensions/permissions.controller.ts` (owned by 1.4a; 1.4j adds its handler in the same PR as a stacked commit, or 1.4a takes the route line and 1.4j the service) | Configured-enabled, configured-failed (each check) and not-configured shapes; super admin only; no host probing when not configured | high | Claude |
| 1.4k | **Isolation status card** in the platform admin console. <ul><li>Configured: shows the enabled state, or the failed check with the paused plugins.</li><li>Not configured: shows only "未开启隔离 / Isolation not enabled" and a copyable host check command (2.6a's `capybara doctor isolation` host form), linking to `docs/deploy` "Host preflight".</li></ul> | admin console overview card (`apps/web/src/app/(app)/admin/**` overview), messages via 1.4d | Three states at three widths, en/zh; the copy button | normal | Codex |
| 1.4f | **Org disclosure and CLI.** <ul><li>The org read-only disclosure when enabling an optional full-access plugin.</li><li>CLI prepare/confirm rendering with an explicit full-access acknowledgement, sent as 1.3d's `fullAccessAcknowledgement` (required from 1.5a).</li></ul> | `apps/web/src/app/(app)/plugins/[itemId]/**` disclosure part; `apps/capybara/src/commands/plugins.ts` | Disclosure for org admins only; CLI acknowledgement | normal | Codex |
| 1.4g | **Harness CI job and guard registration in CI.** <ul><li>`ci` profile on PRs touching `extensions/isolated` and nightly on `main`; misses are advisory benchmark alerts.</li><li>Affected-plan entries for the guards. No README row; 1.1c owns it.</li></ul> | `tools/ci/src/affected.ts`, `tools/ci/README.md`, one `ci.yml` job | Affected-plan tests | normal | Codex |
| 1.4h | **Docs and rules.** <ul><li>AGENTS.md lines from both specs.</li><li>The writing-extensions, writing-plugins, adding-config and writing-kernel-api skills.</li><li>`docs/deploy/release.md`: publishing bootstrap review hashes and preseeds.</li></ul> | `AGENTS.md`, `.agents/skills/**/SKILL.md`, `docs/deploy/release.md`, `docs/deploy/README.md` | `check:agent-docs`, `check:english-comments` | normal | Codex |
| 1.4i | **Org uploads stay declarative-only.** Admission refuses server or client code in an org-owned upload, under both shadow and enforcing modes. | test only, plus the upload admission check if a gap is found (`catalog/owned-items.ts`) | A test with an org upload containing a server entry and a client entry: refused | high | Claude |

### Phase 1 plugin migration and the upgrade runbook

| Task | Deliverable | Risk | Executor |
| --- | --- | --- | --- |
| P1.1 | An inventory script over each released official revision and required pin, run from the shipped archive. It reports derived keys, destinations, provider contracts, browser realm, isolated fit and forcing keys. | normal | Codex |
| P1.2 | Add bilingual purposes to every official manifest, one plugin per item. Mark full-access declarations where no isolated contract exists yet. | normal | Antigravity (per plugin), Codex lead |
| P1.2b | **Route official plugin egress through `ctx.net`** (found by the 1.1c review: 17 of 27 official plugins use raw egress). Route each through `ctx.net`, using the SDK's custom fetch or handler where it has one. A plugin that genuinely can't declares `permissions.fullAccess.rawEgress` with a purpose, revisited when 3.1c adds brokered WebSocket and HTTP upgrades. Each plugin and its route is listed in the P1.2b table below. **It must finish before 1.5a.** <ul><li>**Prerequisite, landed:** the minimal `net.privateEndpoints` (pulled forward from 3.1c, `net/private-endpoints.ts`). An org-overridable URL uses `configUrlFetch(ctx.net, { url, platform, orgId })` **with `platform`**: the SDK sends the platform's own URL through `ctx.net` without `orgId` (org-bound calls of an org with no override included), so a super admin's alias can admit it, and an org-overridden URL keeps `orgId` and the org's allowances. A platform-only URL calls `ctx.net.fetch` without `orgId`.</li><li>A platform endpoint that may be private needs an operator alias, documented in `docs/deploy/upgrade.md#private-endpoints-for-plugin-egress`: object-store-s3 (`object-store`, shipped in the compose files), the model providers' base URL, device-e2b's and telegram's custom endpoints.</li><li>object-store-s3 is a required pin. The P1.3 pin bump to its `ctx.net` build sets `ctxNetFrom` in `BROKERED_ENDPOINT_PINS` (`net/private-endpoint-preflight.ts`). That turns the bootstrap preflight's warning into a refusal before anything is installed.</li></ul> | normal | Codex |
| P1.3 | Release the revised plugins with provenance, compute the bootstrap batch review hashes, publish the preseed entries and bump the core pins. The object-store-s3 bump to its `ctx.net` build also sets that version as `ctxNetFrom` in `BROKERED_ENDPOINT_PINS` (see P1.2b). **Claude reviews the hashes and the pin diff.** | high | Codex, Claude review |
| P1.4 | **Upgrade runbook for existing deployments (prod first)**, written in `docs/deploy/release.md` and executed on prod with the maintainer: <ol><li>Deploy the shadow release (≥ the image containing 1.2b/1.3c).</li><li>Import the P1.3 revisions and upgrade the installs.</li><li>`capybara bootstrap approve --review-hash …` for the required batch.</li><li>Approve each plugin in the UI. Prod needs full access for `host.no-isolation`.</li><li>Confirm the inventory shows nothing pending and no shadow refusal.</li><li>Configure the isolation supervisor only to keep it: once it stays ready (1.3b's stability window) `host.no-isolation` is retired from every live grant, and losing isolation later strands those revisions as pending review until they are reviewed again.</li><li>Deploy the enforcing image (1.5a).</li></ol> Published release preseed hashes do not apply here: the batch hash binds this deployment's previous grants, so step 3 uses the hash `capybara bootstrap review` prints on prod. An official-image deployment with `extensionPermissions.autoApprove` on no longer starts (1.3c): remove the setting before upgrading. | high | Codex (doc), maintainer (prod) |

#### P1.2b plugin routes

Scanned from `capybara-hq/plugins` main (server code, excluding tests and client bundles). The 1.1c
review counted 17. The scan lists 18 candidates, because `example-board` must be confirmed as
server code first.

| Plugin | Raw egress today | Route |
| --- | --- | --- |
| anthropic | `@anthropic-ai/sdk` default transport | SDK `fetch` option → `ctx.net.fetch` |
| openai | `openai` SDK | SDK `fetch` option → `ctx.net.fetch` |
| openai-compatible | `openai` SDK | SDK `fetch` option → `ctx.net.fetch` |
| deepseek | `openai` SDK, a direct `fetch` | SDK `fetch` option and direct calls → `ctx.net.fetch` |
| ark | `openai` SDK, direct `fetch` | SDK `fetch` option and direct calls → `ctx.net.fetch` |
| bailian | direct `fetch` | `ctx.net.fetch` |
| jina | direct `fetch` | `ctx.net.fetch` |
| google | direct `fetch` (OAuth token and profile) | `ctx.net.fetch` (2.3a later moves the exchange behind the identity codec) |
| connector-mcp | MCP SDK `StreamableHTTPClientTransport` and its SSE fallback | transport `fetch` option → `ctx.net.fetch` for both |
| object-store-s3 | `@aws-sdk/*` default request handler | a `requestHandler` backed by `ctx.net` (a fetch handler with `ctx.net.fetch`) |
| device-e2b | direct `fetch` (E2B API) | `ctx.net.fetch` |
| device-docker | `node:http` to the Docker Engine | `permissions.fullAccess.rawEgress` with a purpose until 3.1c's named device-engine broker; then a `net.privateEndpoints` alias |
| push-fcm | direct `fetch` | `ctx.net.fetch` |
| push-jpush | direct `fetch` | `ctx.net.fetch` |
| telegram | direct `fetch` | `ctx.net.fetch` |
| lark | `@larksuiteoapi/node-sdk` HTTP client, its WebSocket long connection, direct `fetch` | the SDK's `httpInstance` → an adapter over `ctx.net.fetch`; direct calls → `ctx.net.fetch`; the long-connection WebSocket declares `rawEgress` until 3.1c brokered upgrades |
| slack | `@slack/web-api` (axios, no custom fetch), `@slack/socket-mode` WebSocket, direct `fetch` | Web API calls → `ctx.net.fetch` against the Slack Web API (small surface, replacing the `WebClient` transport); Socket Mode declares `rawEgress` until 3.1c |
| example-board | direct `fetch` | confirm it's server code; if so, `ctx.net.fetch` |

### Wave 1.5: enforcing cutover

**Shared files:** test lists → 1.5a.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 1.5b | **Browser kill switch** (needs 1.4c's audit event type; runs in parallel with 1.5a on disjoint files). <ul><li>A scoped, revision-bound event on the existing client SSE path, bound to plugin, digest and generation.</li><li>Admission is invalidated and the page reloads.</li><li>Reconnect and navigation recheck the grant.</li><li>A host that can't renew fences the bridge within 5 s.</li></ul> | `kernel/src/client/client-access.service.ts`, `kernel/src/ui/views.controller.ts`; web `ClientHost` | Kill reload; revoked code not reloaded; reconnect recheck; the kill audit appears in the affected orgs | high | Claude |
| 1.5c | **Abort in-flight work of a withdrawn registration** (follow-up of 1.3e, the spec's revocation table; runs with 1.5a, which enables withdrawal). 1.3e withdraws a revoked registration from new dispatch and fires the registry's change listener, whose HTTP dispatcher aborts every in-flight request of the plugin (broader than the revoked route). Make it exact: abort only the in-flight route requests, tool calls (through the instance's `InflightTracker`), provider calls and hook calls of the revoked registration, and close its streams, keeping the plugin's other in-flight work. | `extensions/inflight.ts`, `http/plugin-dispatch.ts`, `ctx/create-ctx.ts` (`withdraw`), `extensions/registry.ts` | Dual-replica: revoke one tool key and one route key while a call of each and of an unaffected tool and route is in flight; only the revoked ones abort, within 5 s | high | Claude |
| 1.5a | **Enforcing cutover.** <ul><li>**Init-stage preflight:** refuse to apply the enforcing migration while any required pin lacks a live grant. An install whose package `sha512` is still NULL counts as a missing grant and is refused. Config-declared extensions are checked against their grants (1.3c) like installs. Print the missing pins and the `bootstrap approve` command, and list the optional plugins that will go pending.</li><li>**Migration:** mark legacy snapshot rows unusable, archive their audit history, and rename the legacy approval relation, revoking the runtime role's privileges on it so old binaries cannot read or write approvals and fail closed. Exemption comments on the destructive statements.</li><li>**Code:** turn enforcement on in 1.2b, 1.3b, 1.3c and 1.3e (revocation, `revocation-leases.ts`: set `REVOCATION_ENFORCED`, which turns on `PermissionLease.check` refusing revoked keys and failing closed when a granted or never-confirmed revision's state cannot be confirmed, the per-key and `fenced` handle aborts in `apply` and `fenceIfStale`, `withdraw` in `create-ctx.ts` through `onRefused` and `sealTools` (registrations, policy hooks to deny, bus / queue / lock handles), the unload and converge after a whole-grant or server full-access revocation and the reload after a restored key (`host.ts` `onUnload` / `onRestored`), and `afterRevocation` in `tierOf`, which also performs 1.3b's in-process → isolated swap after a retired `host.no-isolation`; make the 1.3b shadow execution decision (`isolated/tier.ts` `shadowExecution`) govern placement: refuse an uncovered `host.no-isolation` or other forcing key, and fail closed when the supervisor fails for a revision that would run isolated (1.3b retires `host.no-isolation` once the supervisor stays ready, and a later loss of isolation never restores it, so from here such revisions are stranded as pending review until a new review on that host: say so in the release notes); remove the leases' `enforce` option and the `REVOCATION_ENFORCEMENT` test seam), and delete the shadow switch and the old approval path (the legacy `planApprovals` with its `isOlder`); admission follows `ExtensionRevisionApprovals` decisions. **Automatic grants are never production authority:** whenever `autoApproveRefusal(...)` applies (an official image, `NODE_ENV=production`), admission and the start gate ignore and report a live grant with source `auto` (a database that once ran with `extensionPermissions.autoApprove`, then started in production, still holds them), and the inventory shows it as **Granted automatically, needs review**, not granted (#1554 review M1). Make plugin repository egress findings errors. **Private endpoint grants:** an alias admits a plugin only when its manifest declares it, as `permissions.net.privateEndpoints: [{ alias, purpose: { zh, en } }]`, and the revision grant holds that key. The config's `plugins` list remains the operator's side of the decision. The declaration ships first as its own train (coordinator decision D3, tracked in #1519: #1523, then the plugins republish and the pin bump): the SDK manifest field, JSON schema and permission catalog key `permissions.net.privateendpoints:<alias>` (catalog keys are lower-case before the colon; catalog version 3), shown in review with the alias's origin (not hashed) and with the aliases that list the plugin without its declaring them (`undeclared`, also an admin health gap). Shadow mode admits any listed plugin; 1.5a enforces the key, and its preflight reports undeclared aliases of required plugins. The approved-permissions read seam (`extensions/approved-permissions.ts`, #1525; every kernel consumer outside the approval path reads approvals there) is re-implemented on revision grants and the install's approved revision, its callers unchanged, with equivalence tests on the seam; this includes erasure's opaque extension history check (`everApprovedDataCapability`), which reads the granted data capabilities of `extension_revision_grants` instead of the archived snapshots.</li><li>**Confirm and scope (from 1.3a/1.3d):** a catalog confirm whose review needs full access and carries no per-realm acknowledgement is refused as a whole (`plugin.full_access_ack_invalid`), instead of completing the legacy import without a grant. Widening a catalog item's org scope beyond its live grant's approval scope needs a new review: the catalog scope edit path (`catalog-scope.service.ts` `setScope`, the scope routes of 1.4a) refuses it until a review grants the wider scope, and the shadow status `scope_exceeds_grant` becomes not serving in the added orgs.</li><li>**Oldest rollback image:** the shadow release (the first image with 1.2b). It reads the grants. Earlier images fail closed against the renamed relation.</li><li>Note from 1.3f: Compose init runs migrate → bootstrap → `bootstrap approve` (preseed), so the bootstrap pins are installed and granted only after migrate. The preflight must therefore let a fresh database through (no installs, no grants to check) and, on an upgrade that moves pins, check the revisions installed now rather than the new pins, or init must split into expand migrate → bootstrap → approve → enforcing migrate. Either keeps the quickstart guarantee after the cutover.</li></ul> | migration `NNNN_enforce_revision_grants.sql`; `apps/capybara/src/commands/migrate.ts` (preflight); `extensions/approved-permissions.ts` (seam on grants); `extensions/approvals.ts`, `host.ts`, `isolated/tier.ts`, `admission.ts`, `bootstrap.ts`, `start.ts`, `revocation-leases.ts` (remove shadow); `extensions/revision-review.ts` (missing acknowledgement refuses); `catalog/catalog-scope.service.ts` (scope widening) | Preflight refuses with a missing required grant. A confirm without the acknowledgement is refused; a scope widened beyond the grant is refused until reviewed. On a copy of a current prod-like schema: a pre-shadow binary's approval read and write fail, and a grant-aware rollback serves an exact live grant. Multi-replica start with fail-closed required policy. Inherited and fresh databases | high | Claude |

#### Phase 1 close-out

Three fixes landed for the isolated runtime as part of Phase 1 close-out: #1617 (lazy `ctx.db`),
`capybara-hq/plugins#465`, and the #1631 stopgap (downgrading isolated tools' `allow` default
policy to `ask` and relaxing the tool input schema subset). Two follow-up items are prerequisites
before entering Phase 2: #1622 (Option C: making silent tool invocation a reviewed permission,
which removes the #1631 stopgap) and #1627 (root cause of the sandbox self-check exiting with
status 78). Both are now complete (#1622 closed, #1678 merged). Phase 2 isolation marking waits
until both #1622 and #1627 are complete.

## Phase 2: codecs, secrets and lane groups

### Wave 2.1 (C2 core)

**Shared files:** test lists → 2.1a. `config/schema.ts` and `docs/config.md` → 2.1a (lane class and
scaling fields).

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 2.1a | **Lane groups, classes and scaling.** <ul><li>Groups keyed `(revision, mode, org)` with the role on the invocation; `standard` and `stream` classes.</li><li>Scale up and down; never evict a busy lane.</li><li>Control lanes: registration plus a setup group (max 2, 10 s).</li><li>Class-sized frame budgets charged per extension per replica (lives in `lanes.ts`, so it's here, not in 2.1c).</li></ul> | `extensions/isolated/lanes.ts`, new `lane-groups.ts`; config (owner) | Scale-up/down; no busy eviction; budgets per class | high | Claude |
| 2.1b | **Config by version.** Config is sent once per `(org, configVersion)`, and callbacks reuse it. | `isolated/child-session.ts`, `child-protocol.ts`, `extensions/effective-config.ts` | No resolution on the callback path; version bump | high | Claude |

### Wave 2.2

**Shared files:** test lists → 2.2a. SDK API report → 2.2c. `extensions-admin.ops.ts` → 2.2e.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 2.2a | **Fair queuing.** <ul><li>Hierarchical DRR: org (weight, `maxShare`), then principal (caps), then conversation.</li><li>Deadline-bound waits; typed `overloaded` with `retryAfterMs`.</li></ul> | new `isolated/fair-queue.ts`; the admission call in `lane-groups.ts` | Overload typing. **Merge gate (maintainer decision 2026-12-08, option A)**, on the `ci` profile: <ul><li>(a) The principal cap holds: deferrals > 0 and the heavy principal's peak in-flight equals its cap. The members' p95 of the fair-queue wait and of reservation → send each rise by at most 1 ms, or 20% of the baseline, whichever is larger.</li><li>(b) On two consecutive runs of the same head, isolated rise − control rise ≤ 20 percentage points. (b) is reported as PASS or MISS even when the control rise exceeds 20% (coordinator decision 2026-12-08).</li><li>(c) A run whose control rise exceeds 20% reports its absolute fairness budget line as "invalid: host/harness saturated", not as a miss. Only that line is invalid; (a) and (b) keep their PASS or MISS.</li><li>(d) The absolute ≤ 20% member rise is recorded by 2.7a on reference-class hardware at sustainable load; a miss gets a fix task before phase 3 starts. 4.3b stays the hard gate.</li></ul> | high | Claude |
| 2.2b | **Per-lane Unix socket transport, parse once, binary frames, pipelining (§6.1, §6.6).** Attach stays only for start, stderr and exit. | `isolated/sandbox.ts`, `engine-binds.ts`, `rpc.ts`, `rpc-frame.ts` | Transport parity; single parse; pipelined unary up to the lane limit | high | Claude |
| 2.2c | **Codec framework.** Owns `extensions/isolated/codecs/index.ts`: registry, deadlines, Control and Credit framing, handles and callback IDs. No point is marked isolatable. SDK train: codec SDK types rc. | new `isolated/codecs/index.ts`, `codecs/framing.ts`; SDK API report (owner) | Framing limits; handle expiry; callback scoping | high | Claude |
| 2.2d | **Scoped secrets and references.** <ul><li>References bound to revision, invocation, namespace, org, destination and use.</li><li>Injection before egress; no cross-origin redirect reuse.</li><li>Header stripping and redaction.</li><li>The raw-read permission.</li></ul> | `ctx/secrets.ts`, `isolated/broker.ts`, `ctx/net.ts` | Redirect refusal; no enumeration; no cross-org access; redaction | high | Claude |
| 2.2e | **Capacity overrides.** `extension_capacity_overrides` with RLS; routes and Platform operations; fallback to the preset. | migration `NNNN_extension_capacity_overrides.sql`; new `isolated/capacity-overrides.{ts,controller.ts,schemas.ts}`; `extensions-admin.ops.ts` (owner) | Parity; invalidation; fallback | high | Claude |

### Wave 2.3

**Shared files:** test lists → 2.3a. SDK API report → 2.3a (stacked PR for the wave's SDK
changes). `permission-catalog.ts` → 2.3f, then 2.3g (new delivery and credential-placement
keys; codecs still mark no points). `isolated/lanes.ts`
(`Invocation`, `invoke`, `sendInvoke`) → whichever of 2.3a and 2.3b starts first.

**Codec deadline wiring (from the #1687 review).** 2.2c's `CodecInvocation` gives the remaining
budget (`remainingMs()`) and the cancellation signal, but the lane does not use them yet:
`IsolatedLanes.invoke` sets a fixed `AbortSignal.timeout(60_000)`, `Invocation` has no deadline,
and `sendInvoke` passes no `timeoutMs` to `rpc.call`. The first of 2.3a and 2.3b to start owns
this wiring, and the other rebases on it:
- `Invocation` gains an absolute monotonic `deadline` set by the codec adapter. The adapter
  constructs its `CodecInvocation` before lane admission, so queueing and lane starts spend the
  budget instead of restarting it.
- `sendInvoke` passes `timeoutMs: remainingMs()` to `rpc.call` and keeps 2.1b's awaited prepare
  inside that budget. With a deadline set, the fixed 60 s signal is dropped; without one (callers
  not yet on a codec), it stays.
- The RPC ceiling stays at 60 s in this wave: a deadline beyond it is clamped to 60 s here. Calls
  that need longer are 3.2e's and 4.2a's stream leases.
- Tests: a call queued before dispatch reaches the child with the remaining budget, not a fresh
  one; a deadline reached in the queue refuses without dispatch; a call without a deadline keeps
  60 s.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 2.3a | **`identity-source@1` codec.** Wires 2.2c's codec deadline if it starts before 2.3b (see the codec deadline wiring above). <ul><li>A kernel-held OAuth transaction; async `authorizeUrl`.</li><li>`callback` exchange through `ctx.net` by reference.</li><li>Kernel verification before linking; no session minting.</li></ul> Train: SDK rc → plugins (Google, SSO sources) → core pins. Lark sign-in is deferred to phase 4, see 4.2b. | `codecs/identity-source.ts`, `identity/sso/**`, SDK identity types; SDK API report (owner) | Isolated sign-in with test-config isolation; arbitrary claims never link; replayed state refused | high | Claude |
| 2.3b | **Single-response codecs.** `push-provider@1`, `trigger-source@1`, `context@1`, `counter@1` (new `report`). Train per point as above. Wires 2.2c's codec deadline if it starts before 2.3a (see the codec deadline wiring above). | `codecs/{push-provider,trigger-source,context,counter}.ts`, their SDK type files; `isolated/lanes.ts` if it owns the deadline wiring | Caps and deadlines; trigger subset | high | Claude |
| 2.3c | **More single-response codecs.** `directory@1`, `web-search@1`, `file-preview@1` render. | `codecs/{directory,web-search,file-preview}.ts`, their SDK type files | Paging limits; complete-scan removals; preview handle | high | Claude |
| 2.3d | **CSS-only clients and `client.realm`.** Train: SDK rc → themes republish → core. | `kernel/src/client/**` admission, `plugin-sdk/src/plugin-manifest.ts` (client realm), `plugin-tools/src/check/client.ts` | Realm validation; CSS-only theme without a process | high | Claude |
| 2.2f | **Prewarm and demand record (§3).** <ul><li>`extension_lane_demand` with `GREATEST` upserts each minute (advisory).</li><li>`minWarm` from p95 demand.</li><li>Revision cutover prewarms to the old lane count.</li><li>A replica starts with its share of the floor.</li></ul> It sits in wave 2.3 because 2.2a also edits `lane-groups.ts`. | migration `NNNN_extension_lane_demand.sql`; new `isolated/demand.ts`; the prewarm hook in `lane-groups.ts` | Cold-wait ≤ 0.1% in the harness; cutover with no cold path | high | Claude |
| 2.3e | **Identity rich fields and personal-token enforcement.** <ul><li>The kernel enforces approved identity fields beyond the opaque account ID, org scope, credential audience and acting account for actions with a person's token.</li><li>Delegated use is audited without exposing the credential.</li></ul> | `ctx/people.ts` (identity projection), `tools/oauth/**` delegated-use audit | Unapproved fields are absent; the wrong audience is refused; the audit has no credential | high | Claude |
| 2.3f | **Push delivery broker** (spec: "Brokered credential placement and push delivery", with the coordinator decisions of 2026-12-08). <ul><li>Manifest declarations for delivery endpoints: origin, method, token placement (one path segment or one JSON Pointer) and credential scheme with its secret config fields. One sensitive catalog key per endpoint; a catalog version bump.</li><li>The kernel validates the provider's delivery template, substitutes the registration token, attaches the credential and sends with redirects refused. It strips auth headers and removes the token and credential from the response before returning it.</li><li>Schemes `bearer`, `basic`, `apns-provider-token` (kernel ES256 signing, cached at most 40 min) and `google-service-account` (kernel RS256 JWT-bearer exchange, token cached), on the deployment worker lane, bound to the delivery job's registration.</li><li>A pinned, reusable HTTP/2 client per revision and origin (connection checks repeated on DNS change, closed when idle and on revocation). Signing and access-token caches are in-process per replica, keyed by revision and config fingerprint, and cleared on config change, revocation and revision retirement.</li><li>A token or credential echoed in a response is rewritten out, counted in a metric and logged without its value.</li><li>Replaces 2.3b's fail-closed `pushBroker` with this broker.</li></ul> Train: SDK rc → push-apns, push-fcm and push-jpush republish → core pins. | `isolated/codecs/push-provider.ts`, new `isolated/push-broker.ts`, `net/` (pooled HTTP/2 client), `push/**` delivery adapter, SDK manifest and permission catalog (catalog owner for the wave), SDK API report | A template with a wrong origin, extra placeholder, misplaced token or auth header is refused before any credential is read; a token or credential echoed in the response is removed; redirects refused; signing caches dropped on config change and revocation; no token or credential in child frames, logs or audit | high | Claude |
| 2.3g | **Config-field references and credential placements for `directory@1` and `web-search@1`** (spec: the coverage table under "Brokered credential placement and push delivery"). <ul><li>Secret config fields as a reference source.</li><li>The `credential-exchange` scheme (Lark `tenant_access_token`, with a reviewed exchange endpoint) and the `named-header` and `body-field` placements.</li><li>The destination rule: a platform secret goes only to a reviewed origin or a platform-only config URL, never to an org-overridable URL.</li></ul> Shares the placement and scheme code with 2.3f; whichever lands first owns it. | `ctx/net.ts`, `ctx/secrets.ts` (config-field source), the 2.3f broker modules, SDK manifest and catalog | Slack, Lark and Jina fixture flows isolated without raw reads; an org-overridable URL with a platform secret refused | high | Claude |
| 2.3h | **`ctx.net` connection reuse** (maintainer decision 2026-12-08; a performance task, not part of 2.2a). Extend 2.3f's pinned, reusable HTTP/2 client per revision and origin to all `ctx.net` requests, in place of a new undici `Agent` per request. Recheck the policy and route on every request, drain routes when DNS returns a different address set, close idle clients, and destroy clients immediately on revocation. The first part covers serving extension traffic and the push adapter. The second part covers standalone kernel callers such as catalog and package downloads, Git, discovery, and CLI. Starts after 2.3f. | `net/safe-fetch.ts`, `ctx/net.ts`, the 2.3f client pool | Connection reuse under load; DNS change rechecks; revocation closes the client; refusals unchanged; isolation-load connector latency before and after | high | Claude |

### Wave 2.4: plugins and evidence

| Task | Deliverable | Risk | Executor |
| --- | --- | --- | --- |
| P2.1 | **Isolated plugins CI job.** Real isolated tier, dedicated PG identity, denied direct egress, and a failure if a fixture gets full access. Covers registration, fencing, timeouts, permission denial, repeated migration and two-replica revocation. Starts with todo, Google, the themes and push. | normal | Codex |
| P2.2 | **Google identity isolated.** Republish Google on the 2.3a train, verify sign-in isolated end to end in P2.1 (test-config isolation), and record the evidence. | high | Claude |
| P2.3 | Republish todo, the themes and push on their trains. Before marking web search isolatable, republish Jina with brokered credentials and a `platformOnly` search URL or a reviewed fixed origin for platform keys. | normal | Codex |

### Wave 2.6: host doctor

| Task | Deliverable | Risk | Executor |
| --- | --- | --- | --- |
| 2.6a | **`capybara doctor isolation`** (maintainer decision 2026-12-04). It runs the full "Host preflight" from `docs/deploy/README.md` and prints a plain English pass or fail per item, with the next step for each failure. **It runs on the host**, not in a container: <ul><li>A container shares the kernel but not the host's cgroup view, Docker contexts, the dedicated Engine socket or the state directory mount, so `docker compose run --rm init …` cannot see what the preflight checks.</li><li>The checks ship as a self-contained POSIX script published with each release next to the Compose files (no Node needed on the host).</li><li>`capybara doctor isolation` on a host checkout runs the same script.</li><li>Run inside a container, the command detects that and prints the host command instead of guessing.</li><li>The 1.4k card copies the host form.</li></ul> Files: `apps/capybara/src/commands/doctor.ts`, the release script `docker/doctor/isolation-preflight.sh`, `tools/release/**` (publish), and `docs/deploy/README.md` (point the preflight section at it). Tests: script unit tests against fixture `docker info` and `findmnt` outputs for each failing item; the container detection. | normal | Codex |

### Wave 2.5: mark tasks (evidence-gated)

| Task | Deliverable | Gate | Risk | Executor |
| --- | --- | --- | --- | --- |
| 2.5a | Mark `identity-source@1` isolatable in the catalog. This triggers the drain to the isolated form and retires the full-access grants. Note from #1458 (1.3c): an extra-manifest pin admitted in process under its full-access grant (#1371) keeps that tier while the grant stays live, so retirement must cover its `execution.provider.unsupported:identity-source@1` forcing key too (until then such a pin stays in process after the point becomes isolatable). | P2.2 evidence | high | Claude |
| 2.5b | Mark push, trigger-source, context, counter, directory, web-search and file-preview isolatable, one commit per point. **Push depends on 2.3f** (until then its isolated send path is fail closed); **directory and web-search depend on 2.3g** for providers whose credentials 2.2d's Bearer reference does not cover (Slack, Lark, Jina). | P2.1/P2.3 fixture evidence per point; for push, 2.3f landed and push-apns, push-fcm and push-jpush republished on it; for web-search, Jina supports a reviewed fixed origin or a platform-only search URL for platform credentials | high | Claude |

### Wave 2.7: ramp profiles and baseline (end of phase 2)

Moved from 4.1e (maintainer decision 2026-12-08). It starts once C2 (2.1a, 2.1b, 2.2a, 2.2b, 2.2f)
is on `main`, and runs beside the 2.5 marks (disjoint files). 2.7a-0 lands first, because 2.7a's
`scale` runs need the per-process topology. Then 2.7a-1 and 2.7a-2 run in parallel, and 2.2g
follows 2.7a-1 (coordinator decision 2026-12-08, from the #1713 evidence). 2.7a's baseline runs
start only after 2.7a-1, 2.7a-2, 2.7a-3, 2.2g and 2.2f are on `main`. Until then, every absolute
fairness result on a shared runner is "invalid: host/harness saturated". **Shared files:** the
testing package's test list → 2.7a-0, then 2.7a-1, then 2.7a. `isolated/lane-groups.ts` → 2.2g.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 2.7a-0 | **Harness topology** (maintainer decision 2026-12-08; #1689 found that both replicas, the driver and the fake upstreams shared one Node event loop, so a heavy principal on one replica slowed the other and the in-process control alike). <ul><li>Each kernel replica runs in its own process. The fake upstreams run in a separate process. The driver stays in the parent.</li><li>Every process reports its event-loop delay (`monitorEventLoopDelay`: p50, p99 and max) and its own CPU, and the report shows them per phase.</li><li>Rerun the `ci` fairness phase and confirm that the replica without the heavy principal is essentially unaffected.</li><li>If the remaining rise on the heavy principal's replica is confirmed to be one principal saturating that replica's kernel event loop, open a task to limit broker callbacks per principal in the kernel (today the limit is 32 per extension and replica).</li></ul> | `packages/testing/src/isolation-load/**` (arm, infra, monitor, report) | Self-test: replicas and upstreams in separate processes; event-loop metrics present; a load on one replica leaves the other's event-loop delay unchanged | high | Claude |
| 2.7a-1 | **Harness stage breakdown and shared-resource diagnostics** (coordinator decision 2026-12-08; #1713 found that the unloaded replica still rose, with the increase inside the child handler while its lane and event loop stayed flat, and that the in-process control's unloaded replica rose too). <ul><li>Per replica and phase, the p95 of the driver round trip minus the in-replica latency: IPC plus queueing in the replica's event loop before the call starts.</li><li>The full member breakdown: kernel dispatch, kernel → child transport, child handler, and inside the handler the upstream round trip.</li><li>The fake upstreams time each request on the server side and count the HTTP requests per connector call.</li><li>CPU pressure: the host's `/proc/pressure/cpu`, each lane cgroup's `cpu.pressure`, and the run-queue wait of each process (`/proc/<pid>/schedstat`), per phase.</li><li>Client-side Redis command and PostgreSQL query latency samples per replica and phase, and PostgreSQL wait events during the heavy phase.</li><li>A switch that sends the heavy principal to its own upstream process, or gives each replica its own upstream process.</li><li>The report drops the stale shared-process text, and the lifecycle tests cover a replica exiting mid-run, a request timeout, and the reaping of a killed replica's sandbox lanes.</li></ul> | `packages/testing/src/isolation-load/**`, the fake servers in `packages/testing/src` | Self-test: every new field is present per replica and phase; the upstream switch starts the extra processes; a replica exit fails the run and leaves no lane process | medium | Claude |
| 2.7a-2 | **Kernel CPU per isolated call** (coordinator decision 2026-12-08). In #1713 the replica carrying the heavy principal spent about 0.58 main-thread cores on about 204 heavy calls/s, roughly 2.8 ms of kernel CPU per brokered call (more than the 1.3 ms the handler used in the child), with event-loop pauses of 357–455 ms. <ul><li>Capture a CPU profile (`--cpu-prof`) and a GC trace of that replica during the `ci` heavy phase.</li><li>Attribute the per-call cost (broker, codec, frames, admission, diagnostics, OpenTelemetry) and the long pauses.</li><li>Fix what is clearly waste in the same task; post the profile summary and the before/after cost per call on #1519, and open a task for anything larger.</li></ul> | `packages/testing/src/isolation-load/**` (profiling switch); kernel files only where a fix lands | The profile summary on #1519; any fix keeps the isolation tests green and lowers the measured cost per call | medium | Claude |
| 2.7a-3 | **Attribute long kernel pauses** (coordinator decision 2026-12-08, following 2.7a-2 and #1723). On the #1713 topology, align timer gaps, Linux scheduler time, major GC, and broker and response cancellation lifetimes under fixed `ci` load. Track the live heap across major collections and investigate the 524 ms GC and the 797/602 ms gaps without recorded GC overlap. Fix confirmed waste and compare before and after at matched load. Report larger changes for a maintainer decision. | `packages/testing/src/isolation-load/**` and the Linux workflow; kernel files only for measured fixes | Workflow evidence on #1519 with attributed and unresolved time, retained heap, and matched-load CPU, GC, timer gap and member p95/p99 comparisons for each fix | high | Claude |
| 2.2g | **Lane placement** (coordinator decision 2026-12-08; it keeps the 2.2 number because it extends fair queuing and lane selection). In #1713 the members and the heavy principal shared one 0.5-core lane on the loaded replica: the lane was throttled in 7.5% of CFS periods and the members' child-handler p95 roughly doubled, while fair-queue admission still passed. Slot-level fairness does not isolate a lane's CPU. <ul><li>A per-principal cap on the share of one lane's unary slots while other principals have work in the same lane group (for example at most 50%). A principal over the cap goes to another lane of the group or triggers a new one.</li><li>Members pick a lane by load (in-flight calls, recent CPU and throttling), not by slot count or rotation.</li><li>The scale-out signal adds the lane's throttled-period ratio and CPU use against its quota, within the org and platform ceilings.</li></ul> Consider fencing only the revoked org's lanes during a staged cutover, so the other admitted orgs keep serving until the replacement is ready. Starts after 2.7a-1, whose breakdown confirms the lane's share of the rise. | `isolated/lane-groups.ts`, `isolated/fair-queue.ts`, `isolated/lanes.ts` | One heavy principal filling a lane: members are placed on another lane or a new lane starts; the per-lane cap holds; throttling raises the scale-out signal; the `ci` run shows the loaded replica's member handler p95 back within 20% of its baseline | high | Claude |
| 2.7a | **`capacity` and `scale` harness profiles (spec §8) and the baseline run.** <ul><li>A ramp mode in `isolation-load`: load rises in steps (5 min steady each, then a 3% burst step) per workload mix (the §1 reference mix plus model-, channel- and connector-heavy ×3 mixes) until a §1 budget is missed; it reports the last passing step as the sustainable load.</li><li>The report: sustainable concurrent calls and streams, invocations/s, callbacks/s, lanes, memory per lane and per node, kernel CPU, PostgreSQL backends, the members under the 2% / 3% model, and the host description (vCPU, GiB, PostgreSQL and Redis sizes, versions).</li><li>`capacity`: one replica on one host. `scale`: N replicas on N hosts (N = 2, 3), the same ramp for the reference mix, then 30 min steady at the sustainable load with a burst, a rolling upgrade, a revision cutover, a revocation timed on every replica, an epoch outage and a heavy principal and org; it computes the ratio to N × the `capacity` result.</li><li>The declared and refused `full` profile (`profiles/full.ts`) is removed; `capacity` and `scale` replace it.</li><li>**Baseline (advisory):** runs only after 2.7a-1, 2.7a-2, 2.7a-3, 2.2g and 2.2f are on `main` (coordinator decision 2026-12-08). One `capacity` run per mix on a reference-class host and one `scale` run on 2 and 3 hosts where they exist, against `main`, started from the harness CLI (the manual workflows are 4.1f). The results and host description are posted on #1519. A §1 budget miss or a scaling ratio below 0.8 becomes a fix task scheduled before phase 3; it is not a gate failure.</li><li>Fairness (maintainer decision 2026-12-08): record the members' p95 rise under a heavy principal at sustainable load. A rise above 20% gets a fix task before phase 3 starts; 4.3b is the hard gate.</li><li>Until 4.2a/4.2b, the model- and channel-heavy mixes drive the tool-shaped fixtures `isolation-load-model` and `isolation-load-channel`; those tasks move the fixtures onto their codecs for the 4.3 runs.</li></ul> | `packages/testing/src/isolation-load/ramp.ts`, `profiles/capacity.ts`, `profiles/scale.ts`, `profiles/index.ts`, remove `profiles/full.ts`, the report writer | Small-scale self-test of both profiles on one machine (ramp stops at an injected budget miss; the ratio and the members mapping are computed right) | high | Claude (operator for the baseline: maintainer) |

## Phase 3: egress, HTTP, connectors and the multiplexer

### Wave 3.1

**Shared files:** test lists → 3.1a. `config/schema.ts` and `docs/config.md` → 3.1c. SDK API
report → 3.1a (child Kysely driver).

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 3.1a | **PostgreSQL multiplexer (C3).** <ul><li>A transaction-mode pool per replica and login, with a per-lane socket.</li><li>Invocation lease tokens; per-transaction org scope; `DISCARD ALL`.</li><li>Refuses named Parse, LISTEN, session SET and advisory session locks.</li><li>Watchdogs.</li><li>Replaces `postgres-gate.ts`.</li></ul> | new `isolated/pg-multiplexer.ts`, remove `postgres-gate.ts`; SDK child Kysely driver; `docs/deploy/README.md` sizing | Org scope per transaction under enforce; refusals; cancellation; dual-replica | high | Claude |
| 3.1b | **Guard per node (C3).** Launch fair share, `maxSandboxes` from the node budget, class resources, node budget reporting. | `isolated/engine-proxy.ts`, `engine-proxy-main.ts`, `engine-vaults.ts`, `engine-policy.ts` | Prewarm doesn't block a cold start; budget refusal | high | Claude |
| 3.1c | **Brokered egress upgrades.** WebSocket and HTTP upgrades with DNS and connect checks, redirects and caps per plan, invocation and extension; a named device-engine broker. **The minimal `net.privateEndpoints` landed early** as a P1.2b prerequisite: `ctx.net.fetch` for no-org requests, with origin, path prefix, methods, plugins and `allowLoopback`. It bypasses the proxy, never reaches the isolation Engine, and has the bootstrap preflight and health gaps. 3.1c still adds aliases for WebSocket and HTTP upgrades, alias use under per-plan caps, and the device-engine broker served through an alias (device-docker drops `rawEgress`). Note: an alias may not use the isolation Engine API's port on any host (both runtime and config refuse it), so a device engine on the same port (2375 in the compose stack) needs the named broker's own identity check, not a plain alias. | `ctx/net.ts`, `net/safe-fetch.ts`, `net/proxy.ts`; config (owner) | Undeclared upgrade refused; alias enforcement; caps | high | Claude |

### Wave 3.2

**Shared files:** test lists → 3.2a. SDK API report → 3.2a (stacked PR with 3.2c and 3.2e SDK
changes). `docs/deploy/**` → 3.2f.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 3.2a | **Declared HTTP routes: table and auth.** <ul><li>A `registerRouter`-style SDK over declared method, path, access, schema and purpose.</li><li>A kernel table under `/plugins/<name>/…`.</li><li>Default-deny auth; verified context fields.</li><li>Ambiguous patterns, path escapes and privileged headers rejected; cookie strip; CSP and frame policy.</li></ul> Train: SDK rc → Browser, board/counter → core. | new `extensions/routes/table.ts`, `routes/auth.ts`; `extensions/host.ts` (mount); SDK router API; SDK API report (owner) | Existing matching semantics preserved; rejections; cookie strip | high | Claude |
| 3.2b | **Declared HTTP routes: streaming, upgrades and rate limits.** <ul><li>Kernel-owned streaming and WebSocket upgrades with credit, cancellation and deadlines.</li><li>Rate limits keyed by plugin, route and verified account or client IP; lower manifest ceilings only.</li></ul> | new `extensions/routes/streams.ts`, `routes/rate-limits.ts` | Backpressure; deadline cancel; per-key limits; higher ceilings rejected | high | Claude |
| 3.2c | **Embeds:** surface-scoped tickets with no `/api` authority. | `ui/embed-tickets.ts`, `ui/views.controller.ts` | A ticket is refused on `/api` | high | Claude |
| 3.2d | **`connector@1` protocol.** Session handles, `auth` as a broker reference, async `onToolsChanged`, callback IDs, paged catalogs. Train: SDK rc → connector-mcp/openapi → core. | `tools/connectors*.ts` adapter, `codecs/connector.ts`, SDK connector types | Single refresh; elicitation resume; no credential in the child | high | Claude |
| 3.2e | **`web-fetch@1` codec.** A stream lease bounded by the WebFetch deadline, beyond the 60 s unary ceiling; broker checks per request and redirect. Train per point. **Stream lease beyond 60 s** (with 4.2a, whichever lands first): `IsolatedRpcPeer` checks `timeoutMs` against `limits.timeoutMs` (60 s) on both ends, in `call` and in the request decode, so the kernel and child peers both raise that ceiling for stream leases only (the codec deadline bounds them); unary calls keep 60 s. | `codecs/web-fetch.ts`, SDK type file; `isolated/rpc.ts`, `rpc-frame.ts`, `child.ts` if it lands before 4.2a | Deadline beyond 60 s on both peers; a unary call still refused above 60 s; per-frame limits; redirect checks | high | Claude |
| 3.2f | **Compose and Kubernetes docs (C3).** | `docs/deploy/**`, `docker/compose*.yaml` (comments and profile) | Compose smoke | normal | Codex |

### Wave 3.3: plugins and marks

| Task | Deliverable | Gate | Risk | Executor |
| --- | --- | --- | --- | --- |
| P3.1 | Validate Slack and Lark long connections with gateway ownership (current realm). | — | normal | Codex |
| P3.2 | Republish Browser, board/counter, file preview, connector MCP/OpenAPI, search and fetch on their trains, with plugins CI fixtures. | — | normal | Codex |
| 3.3a | Mark connector, web-fetch and the HTTP/embed surfaces isolatable, per point. | P3.2 fixture evidence per point | high | Claude |

## Phase 4: streams, policy and the hard gate

### Wave 4.1

**Shared files:** test lists → 4.1a. `config/schema.ts` and `docs/config.md` → 4.1b.
`permission-catalog.ts` and the SDK API report → 4.1c.

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 4.1a | **Stream coalescing and batched credit (C4).** One frame per 16 ms or 8 KiB, with early flushes; credit in 64 KiB / 64-event batches; lossless. | `isolated/child-streams.ts`, `rpc.ts` credit paths | Lossless order and usage; ≤ 5% throughput loss | high | Claude |
| 4.1b | **Pooled `auto` groups.** Kernel-computed eligibility, per-invocation binding, per-org fence, recycle on revision revoke. | `lane-groups.ts`, new `isolated/pool-eligibility.ts`; config (owner) | An org-owned revision is never pooled; fence; recycle | high | Claude |
| 4.1c | **Fail-closed policy RPC; isolated revisions register policy hooks** (decision 2026-12-08). <ul><li>Missing, revoked, late or malformed decisions deny; so do a lane that cannot be admitted, a lease that cannot be confirmed and a child that exits mid-decision. A 16 KiB inline ceiling; measure the no-op chain against 5 ms added p95.</li><li>`PERMISSION_REALM_FIT` puts `permissions.hooks.policy` in the isolated realm, and `assertIsolatedSection` stops refusing `policyHooks` (SDK changeset: the catalog is shared with plugin-tools). As with a mark task, a live full-access grant that only this key forced moves to pending review, and an administrator approves the isolated placement once.</li><li>The same PR replaces the policy-hook half of the AGENTS.md **Extensions** rule ("only in-process revisions … register policy hooks or model providers") and the writing-extensions skill's rules section: an isolated revision registers policy hooks, and the codec fails closed.</li></ul> | `extensions/hooks.ts`, `codecs/hooks.ts`, `isolated/admission.ts`, `permission-catalog.ts` (owner), SDK API report (owner), `AGENTS.md`, `.agents/skills/writing-extensions/SKILL.md` | Fail-closed per case, from an isolated fixture that registers a policy hook; the realm decision places a policy-hook-only revision isolated; measurement recorded | high | Claude |
| 4.1d | **Rolling upgrade readiness and drains (§5).** <ul><li>A new replica reports ready only after prewarming from the demand record.</li><li>A draining replica cancels leftover work after `drainSeconds` with a typed `draining` error.</li><li>Revision drains on the generation fence.</li><li>An install upgrade switches in two phases: prewarm the new revision's lanes as staged, then publish the install pointer. 2.2f found that the exact install SHA gate refuses the new revision until the pointer moves, so today an install upgrade cannot switch without a cold path; 2.2f covers only the switch in which the old revision is still admitted (coordinator decision 2026-12-08).</li></ul> | `extensions/lifecycle.ts`, `start` readiness probe, `isolated/demand.ts` (from 2.x) | Readiness waits for prewarm; `draining` typing; no capacity dip in the harness upgrade run | high | Claude |
| 4.1e | Moved to 2.7a (maintainer decision 2026-12-08). | — | — | — | — |
| 4.1f | The `capacity` and `scale` workflows (running 2.7a's profiles), `docs/deploy/isolation-capacity.md` (the reference class, how to run the profiles, the sizing table layout and the sizing method with the 100k + 4 × 5k and 4 × 5k worked examples), plus the §7 alert examples. | `.github/workflows/isolation-load-capacity.yml`, `.github/workflows/isolation-load-scale.yml`, `docs/deploy/isolation-capacity.md`, `docs/deploy/alerts/*.yaml` | Workflow lint | normal | Codex |

### Wave 4.2: stream and device protocols

**Shared files:** test lists → 4.2a. SDK API report → 4.2a (stacked PR for the wave).

| Task | Deliverable | Files | Tests | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 4.2a | **`model-provider@2` over RPC.** Train: SDK rc → model plugins → core (not marked). <ul><li>A stream without a terminal status, a malformed or out-of-order delta, a missed deadline or a lost lane ends the call with a typed model error, never a partial success.</li><li>The harness fixture `isolation-load-model` becomes a model provider on this codec, so the 4.3 runs measure it.</li><li>**Stream lease beyond 60 s** (with 3.2e, whichever lands first): a `stream` call runs past the 60 s RPC ceiling under a lease bounded by the codec deadline (the parent deadline and the per-model idle limit). Both `IsolatedRpcPeer` ends raise `limits.timeoutMs` for stream leases only; unary calls keep 60 s.</li><li>The same PR replaces the model-provider half of the AGENTS.md **Extensions** rule and the writing-extensions skill's rules section (decision 2026-12-08): an isolated revision registers a model provider once the point is marked (4.4a).</li></ul> | `codecs/model-provider.ts`, `models/**` adapter, SDK types, `isolated/rpc.ts`, `rpc-frame.ts`, `child.ts` if it lands before 3.2e, `packages/testing/fixtures/extensions/isolation-load-model`, `AGENTS.md`, `.agents/skills/writing-extensions/SKILL.md` | Conformance in isolation (test config); deadlines; media; replay; each fault case is a typed model error | high | Claude |
| 4.2b | **`channel@1` over RPC.** Train as above. The harness fixture `isolation-load-channel` becomes a channel on this codec. <ul><li>**Lark sign-in (`identity-source@1`) moves here with Lark's channel isolation** (coordinator decision 2026-12-09). Lark's `channel@1` runs with full access until this task, so the two are isolated together. The same-tenant check needs a second reviewed operation in the identity policy, an auxiliary exchange the kernel runs: with the sign-in app's `tenant_access_token`, call `tenant/v2/tenant/query` and read `tenant_key`. The plugin adds no config. The plugin batch session found that the Lark admin console does not show `tenant_key`, and that the "企业编号" it shows is `display_id`, a different value, so an admin cannot enter it.</li></ul> | `codecs/channel.ts`, `channels/**` adapter, SDK types, `packages/testing/fixtures/extensions/isolation-load-channel` | Callback reuse refused; gateway lease; dual-replica | high | Claude |
| 4.2c | **Device controls and dial-in.** Async `onClose`, async `requestSiteAccess`. | `codecs/device-controls.ts`, `devices/dial-in/**` | Handoff and approval preserved; no machine credential | high | Claude |
| 4.2d | **Saturation views (§7).** Per-org saturation in the admin console from `extension_usage`. | admin capacity page (`apps/web/src/app/(app)/admin/**`), kernel read route + Platform operation | Super admin only; role-gated | normal | Codex (UI), Claude (route review) |

### Wave 4.3: hard gate (D4, amended 2026-12-05)

The gate is derived from hardware. Reference class: 4 vCPU / 16 GiB per kernel and sandbox node
(a host within 10% of either figure counts); smaller hosts (such as 4 vCPU / 7 GiB) run only the
`ci` profile and self-tests. Every run is on the release candidate and attached to the release PR.

| Task | Deliverable | Risk | Executor |
| --- | --- | --- | --- |
| 4.3a | **Single-node capacity.** A `capacity` run on one reference-class host for each workload mix (the model and channel mixes on the 4.2a/4.2b codecs): ramp until a §1 budget is missed; record the sustainable concurrent calls and streams, lanes, memory per lane and the members that maps to under the 2% / 3% model (the smaller is the rating). Lanes and memory per lane within 20% of §4, or §4 updated in the same PR; zero `overloaded` rejections at the sustainable load. If the warm path misses 5 ms below the §1 planning load, the profile decides the next step; the budget changes only by maintainer ruling. | high | Claude (operator: maintainer) |
| 4.3b | **Linear scaling.** A `scale` run on 2 and on 3 reference-class hosts: sustainable load ≥ 0.8 × N × the 4.3a result for the reference mix. At that load: revocation ≤ 5 s after commit on every replica, the epoch fence through an epoch outage, fair queuing (a heavy principal or org raises others' p95 by at most 20%), every §1 latency budget, zero `overloaded` rejections, and no capacity dip across the rolling upgrade and the revision cutover. | high | Claude (operator: maintainer) |
| 4.3c | **Sizing table and extrapolation.** Publish the 4.3a/4.3b results in `docs/deploy/isolation-capacity.md`: members per vCPU and per GiB per mix, the scaling ratios, and the PostgreSQL and Redis sizes used; size the reference large deployment (one 100k org plus four 5k orgs) and a 4 × 5k deployment from it as "N hosts of class X". | normal | Claude |
| 4.3d | *Optional:* a literal run at 100k members, only when a customer needs that size and provides the environment; its result is added to the table as a validation row. Not part of the gate. | normal | Claude (operator: customer environment) |

### Wave 4.4: after 4.3a and 4.3b pass (4.3c publishes their table)

| Task | Deliverable | Gate | Risk | Executor |
| --- | --- | --- | --- | --- |
| P4.1 | Move the model SDK transports off global fetch to `ctx.net`, including platform endpoints, and compare deadlines, first delta, throughput and cancellation. | 4.3a + 4.3b | normal | Codex |
| P4.2 | Republish the channel gateways (Slack, Lark, Telegram) and the Device Local controls. | 4.3a + 4.3b | normal | Codex |
| 4.4a | Mark `model-provider@2` isolatable. | 4.3a + 4.3b + P4.1 evidence | high | Claude |
| 4.4b | Mark `channel@1` and the device controls isolatable. | 4.3a + 4.3b + P4.2 evidence | high | Claude |

## Phase 5: device streams, storage, conversation targets

| Wave | Task | Deliverable | Files | Risk | Executor |
| --- | --- | --- | --- | --- | --- |
| 5.1 | 5.1a | **Remote client rendering bridge: a separate plan.** It is written after phase 4, against #1373's bridge tables. This plan only reserves the slot. | — | — | — |
| 5.1 | 5.1b | Full `device-provider@1` streams (exec, file, metadata, background, service, stream handles). Train per point. | `codecs/device-provider.ts`, `sandbox/**` adapter | high | Claude |
| 5.1 | 5.1c | `object-store@1` codec and startup ordering (start before consumers, presign instruction handles, async `uri`). | `codecs/object-store.ts`, `storage/**`, start-gate ordering | high | Claude |
| 5.1 | 5.1d | `conversation-target@1` codec (scoped device handles, ordered delivery, async `streamExternalText`). | `codecs/conversation-target.ts`, `conversations/external/**` | high | Claude |
| 5.1 | 5.1e | Device-access controls (`ensureService`, host services, loopback and site grants) as kernel actions and handles. | `codecs/device-access.ts`, `devices/access/**` | high | Claude |
| 5.2 | P5.1 | Docker and E2B engine operations, conversation targets (Local Agents) and device access on their trains, with fixtures. | plugins repo | normal | Codex |
| 5.2 | P5.2 | Object Store S3 startup and recovery proof on multiple replicas, then the required pin switch. | plugins repo, `bootstrap.json` | high | Claude (proof), Antigravity (pin) |
| 5.3 | 5.3a | Mark device-provider, object-store, conversation-target and device access isolatable, per point. | — (gate: P5.1/P5.2 evidence) | high | Claude |

## Spec items explicitly placed

| Spec item | Task |
| --- | --- |
| `web-fetch@1` | 3.2e, marked in 3.3a |
| `conversation-target@1` | 5.1d, marked in 5.3a |
| Device-access controls | 5.1e, marked in 5.3a |
| Full-access, enablement and browser-kill audit in affected orgs | 1.4c |
| Server-side per-realm full-access acknowledgement bound to `reviewHash` | 1.3d |
| Rich identity fields, personal token enforcement, delegated-use audit | 2.3e |
| Org uploads stay declarative-only | 1.4i |
| Capacity §6.6 (parse once, binary frames, pipelining) | 2.2b |
| Capacity §5 (readiness after prewarm, typed `draining`) | 4.1d |
| Capacity §7 (alerts, saturation views) | 4.1f, 4.2d |
| Isolation status card, host doctor, quickstart guarantee (maintainer decisions 2026-12-04) | 1.4j/1.4k, 2.6a, 1.3f |
| Remote client rendering bridge | 5.1a: its own plan, deferred because its contract sits on top of the phase 2–4 framework and the plugin-client package |

## Folded-in defects

| Defect | Task | Acceptance |
| --- | --- | --- |
| [#1371](https://github.com/capybara-hq/core/issues/1371) Google in extraManifest | 1.3c | Same activation path from extraManifest and marketplace; provenance at pin authoring; offline approval; isolated sign-in (after 2.5a) or explicit full access |
| [#1368](https://github.com/capybara-hq/core/issues/1368) official pin-only refusal | 1.3a | A digest-valid revision without publisher proof reaches the same review and decision, with no continuity |

## AGENTS.md rules touched

- None by this plan itself. The implementation tasks apply the rules named in the two specs, and
  task 1.4h writes those AGENTS.md changes.
- **Extensions** (decision 2026-12-08): "only in-process revisions (server full access granted)
  register policy hooks or model providers" is replaced by registration from isolation with
  fail-closed codecs, in the PRs of 4.1c (policy hooks) and 4.2a (model providers).
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
