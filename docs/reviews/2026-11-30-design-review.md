# Design review 2026-11-30

- core HEAD: 992325853; plugins HEAD: f92dbb755
- previous review: `docs/reviews/2026-11-16-design-review.md` (core e65ccefb1, plugins 85aaf65)
- lanes: runtime, extensions-catalog, tools-environments, tenancy-infra, web-ux, process,
  cross-module (kernel + SDK), cross-module (plugins + device). The repository map grew new kernel
  modules (automations, device-access, push, shares, files, git, handoff, attribution,
  plugin-reads, html, media); they were assigned to the runtime, tools-environments and
  tenancy-infra lanes, and cross-module was split in two because of the window's size.
- window: 14 days, 3,719 core commits (fix 1,044, feat 630, docs 455; 5,876 files, +621.5k /
  −117.5k lines; 559 first-parent merges; 69 migrations, 0137 → 0205) and 785 plugins commits
  (fix 218, feat 121; +136.7k / −5.8k). Kernel src grew from 211k to 297k non-test lines (+41%),
  plugin-sdk src from 14.2k to 25.1k. Feature lines: automations and triggers (replacing scheduled
  tasks), inbox, push, file library and file sharing, device providers as plugins, the dial-in
  channel and `device-local`, device access and browser use, loopback ports, approval-only
  permission profiles (replacing auto mode), idle compaction, collaboration, SSO binding, image
  generation, vision Read, setup checks, org-overridable plugin config, the RLS policies (dark),
  the layered shell and mobile layout.

## Themes

1. **The pre-0.1.0 rule is not holding: every redesign ships its own upgrade machinery.** AGENTS.md
   says "no compatibility layers" before 0.1.0, yet the window added a 1,448-line legacy
   retirement, a permission cutover CLI, a config migrator, legacy settings dual-written "for
   replicas of the previous version", a legacy background-task retirement job, a file-library
   backfill that gates the blob sweep, a template-connector reconcile, a pre-acceptance trigger
   re-dispatch and a kernel branch on the plugin name `device-local`. Explains
   `legacy-compat-layers`, `sandbox-tiers-thrash`, `replay-forces-compat`,
   `template-connectors-three-convergers` (reconcile half), `trigger-sweep-heal-ladders`
   (re-dispatch half), `special-cased-names`, `older-kernel-exemption-expired`. One change: a
   destructive cleanup series ("pre-0.1.0 deployments recreate devices and settings") plus a spec
   gate line, checked by `check:agent-docs`: a format replaced before 0.1.0 gets no reader, job,
   CLI or upgrade note.
2. **Rules hold only where each caller remembers them.** `model.request` is fired by 11 hand-copied
   call sites and the eval judge skips it; org scoping is a per-query predicate with RLS still off;
   an org's tool ask is advisory because a member's profile decides it; an extension stays in its
   own schema only if it uses the query builder, and org-uploaded code is trusted like official code;
   env > file > PG layering and catalog visibility are re-written beside their owners. Explains
   `model-request-hook-fired-by-each-caller`, `tool-policy-not-a-ceiling`, `tenancy-by-convention`,
   `extension-trust-not-tiered`,
   `platform-setting-layering-hand-rolled`, `catalog-visibility-reimplemented`. One change: move
   each rule into the single choke point (the provider wrapper, the DB pool and per-extension DB
   roles, `createDecidePolicy`,
   one layered-setting helper, one `orgSees`) and add a check that nothing reaches around it.
3. **Materialized copies kept in step by heal jobs instead of derived or owed in one
   transaction.** "On in this org" is materialized into installs by scope-sync jobs with a
   last-attempt loss path; template connectors have three convergers; collab built a second outbox
   with a 24 h give-up; a stop is a Redis key with a TTL; the browser daemon keeps a file copy of
   loopback grants; the web derives the network delta and guesses run starts with a 60 s clock.
   Explains `org-enablement-three-layers`, `template-connectors-three-convergers`,
   `collab-reimplements-outbox`, `stop-intent-in-redis`, `trigger-sweep-heal-ladders`,
   `loopback-grant-mirrored-in-daemon`, `collab-agent-state-mirrored`,
   `cloud-network-delta-computed-by-client`, `client-heuristics-for-server-order`,
   `no-member-event-stream`. One change: derive the fact from intent at read time, or owe the
   follow-up in the writer's transaction (expose the outbox to extensions), and delete the sweeps.
4. **Enterprise operations gaps have not moved in five reviews.** No retention or erasure, cost
   recomputed from current prices and no budgets, no metrics, no per-principal rate limits, no
   groups. No commit in the window targets them, while process and visual work grew. Explains
   `no-retention-or-purge`, `cost-recomputed-from-current-prices`, `no-metrics-no-rate-limits`,
   `roles-without-groups`, `run-concurrency-org-only`, `governance-load`. One change: put these
   five on the roadmap ahead of new feature lines (one spec, "operations baseline").
5. **Kernel and SDK surface grow for single consumers.** The kernel grew 41% in 14 days; the SDK
   API report went from 523 to 781 symbols; `ctx.triggers` / `inbox` / `people` / `conversations`
   serve collab only, `deviceAccess` browser only, `dialIn` / `devices` device-local only;
   attention is spread over eight tables. Explains `one-plugin-kernel-contracts`,
   `browser-vocabulary-in-kernel-contract`, `requests-spread-over-tables`,
   `client-extensions-l2-l3-premature`, `usage-report-no-backfill`, `vendor-github-logic-in-kernel`,
   `catalog-size`. One change: single-consumer contracts live under an unstable namespace until a
   second consumer exists, and a new kernel surface needs that consumer named in its spec.
6. **Release and process load scale with commit count, not with product.** About 6 kernel rcs a
   day, 113 image tags, 1,216 consumed changesets, AGENTS.md +38%, skills 942 KB, 71 new specs and
   74 new plans in 14 days, docs drifting behind renames. Explains `governance-load`,
   `release-cadence-unsustainable`, `docs-claims-drift`, `npm-latest-points-at-rc0`,
   `sdk-floor-in-three-places`, `visual-binaries-in-git`. One change: batch releases, budget the
   agent docs, and generate the facts docs restate.

## Findings

### legacy-compat-layers: pre-0.1.0 upgrade machinery keeps growing

- status: recurring (5th time, first seen in 2026-11-12-design-review.md); worse
- severity: high
- lens: stale-dependency / drift
- evidence: added in the window: `kernel/src/sandbox/legacy-retirement.ts` (1,448 lines, 22617f83b,
  extended 11-29 by 829e37b5f with a device journal, the SDK feature `retirementProof` and
  `DeviceProvider.retirement`); `sandbox/cloud-permission-snapshot.ts` (505);
  `infra/cli/permission-cutover.ts` (171) and `apps/capybara/src/commands/permissions.ts`;
  `config/permission-migration.ts` (130) with `LEGACY_PERMISSION_KEYS` (`config/load.ts:75-130`);
  legacy settings dual-written "for replicas of the previous version"
  (`sandbox/device-sandbox-settings.ts:32,370`, 60 `legacy` mentions;
  `orgs/device-network-setting.ts:71-125`; `orgs/settings.service.ts:1127-1179`;
  `identity/settings.ts:1182-1198`; 1efb3e1e5); `background/retire-legacy-tasks.job.ts` (145
  lines, 77 `legacy` mentions across `background/`); `devices/legacy-cleanup.job.ts`;
  `files/library-backfill.ts` gating step 2 of the blob sweep (`files/blob-sweep.job.ts:96-100`);
  `file_shares.object_key` kept "for old replicas" (`shares/liveness.ts:80`,
  `share-objects.ts:47`); the retired `extension_org_configs.config` column and `plugin-config:`
  org secrets kept at rest (`extensions/org-config.ts:154-160`); `tier:` grants
  (`automations/grant-rules.ts:219`); `docs/deploy/upgrade.md` (7 pre-0.1.0 version notes, 377
  lines). 97 non-test src files match legacy|compat|deprecated (was 94).
- impact: the hottest file (`sandbox.service.ts`, 81 commits) gates every lease on retirement
  obligations no 0.1.0 deployment will have, and every device feature must reason about R1 kernels
  and frozen legacy rows.
- fix: one destructive cleanup series: a contract migration fails or deletes the legacy rows
  (`tier:%` grants, legacy `sandboxes`, legacy background tasks), drops `file_shares.object_key`
  and `extension_org_configs.config`, and purges `plugin-config:*` secrets; then delete the
  retirement, snapshot, cutover CLI, config migrator, dual writes, both legacy jobs, the backfill
  and its sweep gate, the SDK `retirementProof` feature and the upgrade notes. Add to the spec
  template and `check:agent-docs`: "a format replaced before 0.1.0 gets no reader, job, CLI or
  upgrade note".
- size: needs a spec (short; destructive), then several direct PRs

### tool-policy-not-a-ceiling: an org's ask is advisory and its deny applies only to unattended runs

- status: recurring (5th time, first seen in 2026-11-12-design-review.md); worse
- severity: high
- lens: design-flaw / security
- evidence: `forbiddenTools` is applied only under `unattended` (`kernel/src/tools/policy.ts:210-218`);
  `sandboxToolPolicy` is allow|ask only (`orgs/settings.service.ts:298`); the extension tool
  switches exclude builtin and connector tools (`catalog/org-tool-switches.ts:56-58`). New: a
  member's Full access profile allows every ask addressed to them, an org-set `ask` included
  (`tools/pipeline.ts:2764-2767`), unconditionally without a device
  (`permission-facts.ts:617-625`), and no org setting limits which profiles members pick.
- impact: an org admin cannot stop a member from running a tool, and an org "ask" is decided by the
  member's own profile.
- fix: one org allow|ask|deny table per tool key for every kind, applied first in
  `createDecidePolicy`; org asks are fixed asks no profile decides; an org `allowedProfiles`
  setting; `forbiddenTools` becomes the table's unattended column.
- size: needs a spec

### model-request-hook-fired-by-each-caller: `model.request` holds only where a caller remembers it

- status: new
- severity: high
- lens: design-flaw / drift
- evidence: `ModelPurposesService.chat` fires no hook, only an optional `beforeSend`
  (`kernel/src/models/purposes.ts:554-582`); the policy and observe step is hand-copied in
  `sandbox/review/classifier.ts`, `tools/builtins/web/extract.ts`,
  `tools/builtins/vision/read-image.ts`, `tools/builtins/image/generate.ts`,
  `conversations/titles.ts`, `conversations/prompt-suggestions.ts`, `models/images.ts`,
  `models/embeddings.ts`, `runtime/model-call.ts`, `runtime/hook-calls.ts`. The eval judge calls
  `purposes.chat(orgId, "eval", …)` with no `beforeSend` (`evals/judge.ts:147-160`), and the
  replay-evals skill states "replays fire no hooks" and judge calls are not reported
  (`SKILL.md:536`).
- impact: AGENTS.md says every kernel model call fires `model.request` and policy hooks fail
  closed; the judge and replays send conversation text to a provider no DLP policy sees, and the
  next new caller can forget the step.
- fix: fire policy and observe inside `ModelPurposesService` and the provider wrapper
  (`runtime/providers.ts`) with a required `purpose`; delete the per-caller copies; the judge and
  replays fire with `purpose: "eval"` (replays may skip observe-only hooks, never policy); a check
  that `provider.stream / embed / generateImage` are reached only through those two places. Amend
  the replay-evals skill.
- size: direct fix

### tenancy-by-convention: org scoping is still a per-query predicate

- status: recurring (5th time, first seen in 2026-11-12-design-review.md); partly fixed
- severity: high
- lens: security
- evidence: landed: `check:org-filter`, `asPlatform` (72 calls), the policies in
  `migrations/0182_rls_policies.sql` (dark). Missing: `db.rls` defaults to `off`
  (`kernel/src/config/schema.ts:387`); the unscoped-query check runs only in
  `test/infra/scoped-entry-points.test.ts`; issue #115 is closed and nothing tracks phases 4–6;
  `conversation_events` has no `org_id`, so no policy can cover message content
  (`migrations/0196_conversation_events_compaction_summary_idx.sql:4`); compose connects as the
  Postgres superuser (`docker/compose.yaml:44,92`); `check:org-filter` finds org tables from the
  hand-written `db/kernel-schema.ts`.
- impact: one missing predicate still leaks another tenant's rows, and the content table can never
  be backstopped.
- fix: a tracking issue and phase plan for 4–6; run integration with the unscoped-query check on,
  then under `enforce`; add `org_id` to `conversation_events` (expand plus backfill) with its
  policy; a non-superuser runtime role in compose (owner only for the migrator).
- size: needs a spec (the spec exists; it needs the phase plan)

### extension-trust-not-tiered: org-uploaded code runs with full trust, and nothing confines an extension's database access

- status: recurring (5th time, first seen in 2026-11-12-design-review.md, as
  `extensions-share-env-and-db-role`); wider: org uploads with an extension are now a shipped path
- severity: high
- lens: security
- evidence: an org admin may upload a plugin with an extension (`catalog/org-plugin-uploads*.ts`;
  writing-plugins skill "Org uploads and owner mode", P3-9…P3-11); after the super admin's
  confirmation it loads into the shared kernel process like an official plugin. The trust model is
  "in-process, full trust … approval is governance, not a sandbox" and "untrusted extensions are
  built as external apps" (writing-extensions skill:45-47), yet org-authored code takes the trusted
  path. Every extension uses the kernel's DB role and pool (`db/pool.ts:51`); `ctx.db` is Kysely with
  `withSchema(plugin_<name>)`, and raw `sql` lands on the connection's default `search_path`
  (writing-extensions skill:173), so `select … from capybara.accounts` works from any extension;
  migration SQL runs over the kernel's connection (skill:47). Unverified: whether the migration check
  refuses a cross-schema `UPDATE capybara.…`. The extension pools are excluded from RLS (RLS spec
  decision 9).
- impact: one org's approved upload, or one compromised official package, reads and writes every
  org's rows, the master key and all secrets; a buggy raw query or migration in any extension can
  touch kernel tables.
- fix, in three steps:
  1. Org uploads carry no code: skills, agent templates, connector templates, theme CSS only; a
     package with an extension is refused for an org, or reaches orgs only when the super admin
     makes it a platform plugin. Direct fix.
  2. One PostgreSQL login role per extension that owns `plugin_<name>`, with `USAGE` on that schema
     only and nothing on `capybara`, other `plugin_*` schemas or `public`; `ctx.db` gets its own pool
     as that role with `search_path` set to the schema; migrations run as it; plugin tables with
     `org_id` ship RLS policies like kernel tables. A separate login role, never `SET ROLE` on a
     shared connection (`RESET ROLE` undoes it). Kernel data only through ctx APIs; extensions read
     each other only through extension points. In-process this is defence in depth (bugs, reviewed
     migration SQL), not a boundary against malicious code, which can read the kernel's credentials
     from memory. Direct fix (kernel host and migrator; no SDK change).
  3. Trust tiers: bootstrap and official marketplace plugins (super admin chosen, sha512 and
     provenance checked) stay in-process; org-owned and third-party extensions run in an
     out-of-process extension host whose process holds only that extension's DB credentials and the
     per-call decrypted config, with network only through `ctx.net`. The spec must settle
     cross-process transactions (extensions call `ctx.outbox.add` / `ctx.triggers.emit` over RPC
     with an idempotency key instead of joining the kernel's transaction; this also shapes the fix of
     `collab-reimplements-outbox`), latency on policy hooks and model streaming (hot paths may be
     limited to the trusted tier), and serializable ctx methods (with `one-plugin-kernel-contracts`).
     `worker_threads`, `vm` and the Node permission model are not security boundaries. Needs a spec.
  Also for the supply chain: official plugin releases need two-person review, and the kernel checks
  the publisher identity in the provenance at import.
- size: direct fix (steps 1 and 2); needs a spec (step 3)

### device-read-denylist: new local devices read the whole machine, with no ceiling above the owner

- status: recurring (5th time, first seen in 2026-11-12-design-review.md)
- severity: high (was medium: machine reach plus the open network is now the shipped default of
  every new local device, and nothing above the machine can narrow it)
- lens: security
- evidence: `packages/device/src/state.ts:105-110` (`ownerCeiling: { network: "open",
  projectReach: "machine" }`, maintainer decision 2026-11-23); machine reach reads `/` minus
  `DEVICE_DENIED_SECRET_PATHS` (`device/src/exec/read-model.ts:130`); `projectReach` appears nowhere
  in `packages/kernel/src` (only `plugin-sdk/src/device-protocol.ts` and migration 0156).
- impact: a prompt-injected sandboxed command can read ~/Documents or anything not on the denylist
  and send it out over the open network, and an org admin cannot forbid it.
- fix: default `projectReach` to the project paths; add a platform and org `projectReach` ceiling
  enforced like `devices.network.ceiling`; amend the 2026-11-23 decision in the device provider
  spec.
- size: direct fix (default); needs a spec (ceiling)

### no-retention-or-purge: nothing in the content tables is ever deleted

- status: recurring (5th time, first seen in 2026-11-12-design-review.md)
- severity: high
- lens: gap
- evidence: retention exists piecemeal (files `deletedRetentionDays` and `files/blob-sweep.job.ts`,
  inbox, trigger events `automations/events/sweep.job.ts:91-118`, deleted orgs' storage
  `storage/purge.ts:118`), but orgs and conversations are soft-deleted only
  (`orgs/orgs.service.ts:282`, `conversations/conversations.service.ts:1219`); nothing deletes from
  `conversation_events`, `audit_events` or `model_usage`; the only `deleteFrom("accounts")` is the
  unfinished-external path (`identity/external.ts:183`).
- impact: no erasure request can be honoured and PG grows without bound.
- fix: an org-purge and account-erasure job mirroring `storage/purge.ts`; conversation purge after
  `deleted_at` plus the restore window; per-org conversation and audit retention settings.
- size: needs a spec

### cost-recomputed-from-current-prices: no price snapshot, no budgets, no default run limits

- status: recurring (5th time, first seen in 2026-11-12-design-review.md)
- severity: high
- lens: design-flaw / gap
- evidence: `ModelUsageTable` has no price column (`db/kernel-schema.ts:1803-1826`); usage is priced
  from the live table (`admin/usage.service.ts:248,385`); `runtime.maxSteps` defaults to 0
  (`config/schema.ts:914,1033`); `maxTokensPerRun` covers only a sub-agent tree and defaults to 0
  (`:1679`); the only run control is org concurrency (`runtime/quota.ts:121-128`).
- impact: editing a price rewrites past cost, and one looping run spends without bound.
- fix: snapshot the unit price on each usage row at write time; per-org and per-member spend
  budgets checked before each model step; non-zero platform defaults for steps and tokens.
- size: needs a spec

### governance-load: the enforcement layer keeps outgrowing the product

- status: recurring (5th time, first seen in 2026-11-12-design-review.md); worse
- severity: high
- lens: over-engineering
- evidence: AGENTS.md 256 → 352 lines (19.1 → 27.8 KB); 19 skills, 737 → 942 KB
  (`writing-device-providers` 924 lines); `check:*` 30 → 34 plus 9 `gen:*`; `tools/checks/src`
  11.3k → 16.5k lines, its README 58.7 → 102 KB; specs 64 → 135 and plans 91 → 165 (66.9k lines
  under `docs/superpowers` in 14 days); `§` references in kernel src 2,257 → 3,116, ruling ids
  1,516 → 1,682; seven empty ratchet lists kept with code and prose (`SSR_PENDING`,
  `QUERY_PENDING`, `FOOTER_PENDING`, `SHEET_PARTS_PENDING`, `BOX_PENDING`, `KC_PENDING`,
  `OFFICIAL_EXCEPTIONS`; README:61 "the mechanism stays"); `terms.ts` (600 lines) guards one rename.
  No commit in the window targets theme 4.
- impact: upkeep grows faster than the product and still does not reach the enterprise gaps.
- fix: delete the empty ratchets and `terms.ts`; a size budget for AGENTS.md (≤ 250 lines) and per
  skill, history moved out; no spec+plan pair below a cross-package change; comments state the
  invariant instead of `§` and ruling ids.
- size: needs a spec (process decision)

### collab-reimplements-outbox: a plugin rebuilt the kernel's outbox with sweeps and a give-up

- status: new
- severity: high
- lens: design-flaw
- evidence: plugins `collab/migrations/0001_init.sql:212` (`event_outbox`);
  `collab/src/events/emitter.ts:14-30,62-75` (per-minute drain bucket, 1 min → 1 h retry ladder,
  24 h give-up `failed_at`, pruning); `collab/src/decisions-queue.ts:21` (follow-up jobs "to do what
  the request missed"); `collab/src/notices.ts:373` (`sweepNotices`).
- impact: trigger events and inbox notices are lost after 24 h of failure, and the next plugin that
  emits triggers or inbox items has to copy the whole mechanism.
- fix: let `ctx.triggers.emit` and `ctx.inbox.post` join the extension's transaction so the kernel
  writes its own outbox row in the same commit (or expose `ctx.outbox.add` over `OutboxService`);
  delete collab's outbox, drain and sweep.
- size: needs a spec

### plugins-and-extensions-both-in-nav: two names and two switches for one unit

- status: recurring (5th time, first seen in 2026-11-12-design-review.md)
- severity: high
- lens: gap (usability)
- evidence: members get both 插件 `/plugins` and 扩展 `/extensions`
  (`apps/web/src/components/shell/nav.tsx:124-145`); `/extensions/view.tsx:56-64` says the
  extension switch is its plugin's switch while the plugins page "may switch it on anyway"; the
  admin nav is 13 flat items in one group (`components/admin-nav.ts:9-23,83-88`); zh copy leaks
  扩展点 (9 messages), `(permissions.client)` and 范围同步.
- impact: members meet two packaging terms and extension-point jargon, and org admins have two
  controls for one fact that follow different rules.
- fix: one Plugins surface with the extension as a tab of the plugin detail and one switch; members
  see none; about four admin groups; rewrite the messages without 扩展点 or manifest keys.
- size: needs a spec

### org-enablement-three-layers: "on in this org" decided from about ten stores

- status: recurring (5th time, first seen in 2026-11-12-design-review.md); wider. Absorbs
  `scope-machines-duplicated`, `scope-sync-backstop-ladder`, `scope-sync-item-job-fans-out-all-orgs`.
- severity: medium
- lens: design-flaw
- evidence: `catalog_items` scope / disabled / builtin plus `catalog_item_scope_orgs` and
  `catalog_item_org_switches` read through `wantedOn` (`catalog/scope.ts:31`, 8 callers);
  `plugin_installs` live status filled by scope-sync; `extension_org_configs.enabled`
  (`plugin-install.ts:1262`, `org-extension-switch.ts:36-41`, with a re-`put` heal at `:84-93`);
  `alwaysOnExtensionsQuery` (`extensions/enabled.ts:24`) re-written inline in
  `client/client-access.service.ts:278-286`; `componentOn` follow/own/`defaultOff`
  (`component-state.ts:65`); tool switches, `model_disabled`, `needsConfig`, loaded-on-replica.
  The scope job's last attempt drops the pairs it has not reached (`catalog/scope-sync.ts:203-207`)
  and pair errors are only logged (`:213`); `catalog-scope.service.ts` (1,443) and
  `component-scope.service.ts` (1,553) stay parallel; `fanOut` owes chunks for every live org even
  for an `optional` item (`scope-sync.ts:226-240`).
- impact: admins learn eight switches, and intent and installs can drift apart with nothing noticing.
- fix: one `orgUsable(orgId, plugin | component)` derived from intent (scope, list, switch,
  builtin) as the only reader; `plugin_installs` only for per-org side effects with separate `on`
  and `install_failed` states; drop `extension_org_configs.enabled`; one scope machine.
- size: needs a spec

### run-fence-serializes-org: tool steps still take the org row exclusively

- status: recurring (2nd time, first seen in 2026-11-16-design-review.md); partly fixed
- severity: medium
- lens: design-flaw
- evidence: fixed part: shared admission for model-step appends, checkpoints and suspend (9d7f6200f;
  `XactLock.admitOrgShared`, `assertNotSharedAdmission`). Remaining: exclusive is "the default, and
  every transaction inside a tool step … conformance with the design and defence in depth"
  (`runtime/run-execution.ts:60-75`; `langgraph-loop.ts:239,280`).
- impact: every tool transaction of every concurrent run in an org queues behind one row and behind
  org admin writes.
- fix: shared admission by default for every claimed transaction; only writes that call `OrgLock`,
  the membership locks or `XactLock.lock` open an explicit exclusive transaction; a dual-replica
  throughput test.
- size: needs a spec (lock order)

### one-plugin-kernel-contracts: new kernel and SDK surface for single consumers

- status: recurring (5th time, first seen in 2026-11-12-design-review.md); wider. Absorbs
  `browser-vocabulary-in-kernel-contract` (new).
- severity: medium
- lens: over-engineering
- evidence: `plugin-sdk.api.md` 523 → 781 symbols; `ctx.triggers`, `inbox`, `people`,
  `conversations`, `run.lifecycle`, `trigger-source@1`: collab only; `ctx.deviceAccess`: browser
  only; `ctx.dialIn` / `ctx.devices`: device-local only; `ctx.models.generateImage`: no plugin;
  `ctx.storage`: no consumer; `context@1` and pgvector: memory only. The browser's action set is
  hard-coded in the SDK (`plugin-sdk/src/device-site-access.ts:2-7`, `evaluate | storage-read |
  storage-clear | permission-grant`) with its own table (migration 0205) and 3.1k kernel lines.
- impact: each is a published semver promise with a kernel backend, and the kernel and SDK change
  whenever one plugin's needs change.
- fix: single-consumer contracts under an unstable namespace (`ctx.experimental.*`, kept out of the
  stable API report) until a second consumer exists; site-access action classes declared by the
  plugin in `permissions.deviceAccess`, stored by the kernel as opaque ids (the binding to action,
  origin and call stays the kernel's).
- size: needs a spec

### requests-spread-over-tables: "needs this person's attention" lives in eight tables

- status: recurring (3rd time, first seen in 2026-11-14-design-review.md); wider
- severity: medium
- lens: design-flaw
- evidence: the inbox aggregates approvals, questions, `skill_change_requests`, `catalog_requests`,
  `automation_offers`, `inbox_items`, `org_notices`, `platform_notices`
  (`inbox/inbox.service.ts:1-60`); push fans out only for conversation events, automation runs and
  `inbox_items` (`push/jobs.ts:39-41`); a work offer is written twice, as an offer row and "its own
  inbox item (it carries the push)" (`automations/events/acceptance.ts:76,429`).
- impact: push, inbox and IM disagree on what is pending, and each new source picks its own path.
- fix: one attention record (recipient, kind, subject ref, state) written in the source's
  transaction and owning push fan-out; the source tables keep domain data only.
- size: needs a spec

### template-connectors-three-convergers: one fact kept true by three mechanisms

- status: new
- severity: medium
- lens: design-flaw / special-case-patch
- evidence: a queued ensure (2a59498af); a one-off startup reconcile for pre-phase-2 state
  (`catalog/template-connector-reconcile.ts`, 99 lines, 33d0490fa, `templateConnectorsReconciled`
  mark); a `@LockedInterval` backstop sweep with a cursor in `deployment_settings`
  (`template-connector-ensure.ts:89-110`, `template-connector-jobs.ts`; f8a0bbd33, d75d240d7).
- impact: about 480 lines of heal logic, the reconcile being a pre-0.1.0 compatibility layer.
- fix: owe the ensure in the transaction of every event that turns a template on (including the
  always-on extension and a deploy, `oweDeployedExtensionSync`); delete the reconcile and the sweep.
- size: direct fix

### trigger-sweep-heal-ladders: two heal sweeps behind an outbox that already owes the job

- status: new
- severity: medium
- lens: special-case-patch
- evidence: `automations/events/sweep.job.ts:71-110` re-owes coalesce jobs for "lost windows" with a
  doubling backoff and a one-day give-up; `:44,110-116,360-380` re-dispatch events "a worker from
  before acceptance routing" passed over (a rolling-upgrade path).
- impact: delivery correctness rests on private ladders, one of them for an old worker version.
- fix: delete the pre-acceptance re-dispatch; a coalesce job that dies goes to the outbox
  dead-letter and its admin path like every owed job.
- size: direct fix

### stop-intent-in-redis: a person's stop is a Redis key with a TTL

- status: new
- severity: medium
- lens: design-flaw
- evidence: `runtime/abort.ts:10-12,64-77` (`capk:run-abort:<id>`, 1 h TTL, plus a bus message);
  `conversations/conversations.service.ts:2741-2789` races it with `abortWaiting`, `abortQueued`,
  `abortIfOrphaned` and a re-read of `waiting`.
- impact: a stop is not durable state; its correctness rests on a handshake ladder and a TTL.
- fix: `runs.stop_requested_by/at` written in the stop transaction; the fence, which already reads
  the `runs` row on every claimed transaction (`run-execution.ts:139-146`), refuses there; the bus
  stays a wake-up hint.
- size: needs a spec (short)

### sandbox-docker-runc-default: model code from every org shares the host kernel

- status: recurring (2nd time, first seen in 2026-11-16-design-review.md)
- severity: medium
- lens: security
- evidence: plugins `device-docker/src/index.ts:42-43` (`z.enum(["runc","runsc"]).default("runc")`).
- impact: one kernel exploit crosses tenants.
- fix: default `runsc`, or refuse `runc` on a multi-org deployment without an explicit super admin
  opt-in.
- size: direct fix

### sandbox-images-by-tag: the egress proxy and sandbox image are pulled by mutable tag

- status: new
- severity: medium
- lens: security
- evidence: plugins `device-docker/src/provider.ts:62-66` (`capybara-sandbox:${version}`,
  `capybara-sandbox-egress:${version}`); images.yml pushes by digest but the plugin never records it.
- impact: the plugin tgz is integrity-checked, but the component enforcing allowlists can change
  under a re-pushed tag. Unverified whether ghcr tags are protected.
- fix: the release writes the image digests into the plugin as a generated constant; the provider
  pulls `image@sha256:…` and refuses a mismatch; the self-built override keeps working.
- size: direct fix

### allow-host-rules-copied: the host rule and public-suffix list exist in several copies

- status: recurring (4th time, first seen in 2026-11-12-2-design-review.md)
- severity: medium
- lens: design-flaw
- evidence: `kernel/src/sandbox/modes.ts:58`, `device/src/policy.ts:36-39`,
  `kernel/src/net/public-address.ts:269`, plugins `device-docker/egress-proxy/proxy.mjs:408-411`;
  `kernel/src/devices/public-suffix.ts` and `device/src/public-suffix.ts` are identical apart from
  comments.
- impact: a fix to host matching reaches some enforcement points and not others.
- fix: `allowHostCovers` and the suffix list in plugin-sdk, with shared test vectors.
- size: direct fix

### network-allow-concept-spread / network-reach-decided-in-many-places: one question, many stores

- status: recurring (4th time, first seen in 2026-11-12-2-design-review.md)
- severity: medium
- lens: design-flaw
- evidence: hosts live in `sandbox.limits.allowHosts`, org `deviceNetwork`, the device's
  `allowedDomains`, run grants derived from approval rows (`sandbox/network-grants.ts`, no table),
  `automation_grants`, and the org network allowances for `ctx.net` (`admin/org-network.service.ts`).
- impact: "may this run reach host X" has no single answer an admin can see.
- fix: one rule, a `network_grants` table, one Network page.
- size: needs a spec

### cloud-network-delta-computed-by-client: the browser and the model compute the kernel's delta

- status: recurring (2nd time, first seen in 2026-11-16-design-review.md)
- severity: medium
- lens: design-flaw
- evidence: `apps/web/src/lib/org-settings.ts:244-283` (`deviceNetworkToSave`);
  `settings/sandbox/view.tsx:232-233`; `platform/ops/org-settings.ops.ts:54` ("replaced whole, so
  send the stored fields you keep").
- impact: a platform change between load and save writes wrong exclusions.
- fix: the PATCH takes the edited effective list; the kernel derives the delta in its transaction.
- size: direct fix

### no-member-event-stream: inbox, sidebar and desktop notifications poll every 30 s

- status: recurring (2nd time, first seen in 2026-11-16-design-review.md); spread
- severity: medium
- lens: gap
- evidence: SSE only per conversation and for UI views (`runtime/stream.controller.ts`,
  `ui/views.controller.ts`, `ui/admin-ui.controller.ts`); polling in `shell/nav.tsx:198,254,275`
  and `shell/conversations.tsx:144,231`; new: desktop notifications poll the inbox with
  `refetchIntervalInBackground` and dedupe in `sessionStorage`
  (`lib/use-shell-notifications.ts:11-59`).
- impact: an approval that blocks a run reaches its member up to 30 s late, and every hidden window
  polls forever.
- fix: one per-member SSE topic on the bus (attention records, conversation state); notifications
  fire from it.
- size: needs a spec

### client-heuristics-for-server-order: the web guesses what the kernel does not record

- status: recurring (5th time, first seen in 2026-11-12-design-review.md); partly improved
- severity: medium
- lens: special-case-patch
- evidence: improved: deltas carry offsets (`runtime/run-drafts.ts:396-435`). Remaining: the
  `DRAFT_RETRY_MS` ladder (`apps/web/src/lib/live-drafts.ts:13-19`) because the draft row lags the
  delta by up to 200 ms; a 1.5 s sub-agent tree re-read (`lib/subagents.ts:290,406,413`); new:
  `AWAIT_RUN_MS = 60_000` guesses whether a run will ever start for a sent message
  (`lib/timeline.ts:1148-1188`), and `composerWait` / `activeRun` re-derive run state from the log.
- impact: the UI's run state is a client inference that can disagree with the kernel.
- fix: write the draft before publishing (or put the snapshot in the gap frame); explicit
  `message_queued` / `message_rejected` events; sub-agent tree changes as conversation events.
- size: needs a spec

### client-extensions-l2-l3-premature: client-extension machinery ahead of its consumers

- status: recurring (5th time, first seen in 2026-11-12-design-review.md); narrower
- severity: medium
- lens: over-engineering
- evidence: client code in 3 of 33 plugins (collab, memory, theme-cyberpunk); component queries:
  collab only; slots with no consumer: `org.settings.section`, `platform.page`,
  `conversation.composer.frame`; `shell.brand` / `conversation.empty` replacement: theme-cyberpunk
  only; still carried: the composer-frame guard (`ReplaceableSlot.tsx:19-57`), platform-page nav
  (`admin-nav.ts:59-64`), arrangement (~630 lines), client reports, crash budget, kill switch and a
  reports prune cron (`client/client-reports.cron.ts`); `plugin-client` grew 874 → 2,130 lines (772
  of them design re-exports).
- impact: a published, versioned surface far larger than what three plugins use.
- fix: delete the three zero-consumer slots, platform pages and the `composer.frame` replacement
  until a plugin needs them; freeze the design re-export list to what collab and memory import.
- size: direct fix (slots); needs a spec (arrangement)

### langgraph-checkpoint-duplicates-log / media-budget-rewrites-history / request-order-inferred-not-recorded / model-visible-render-scattered

- status: recurring (5th time each, first seen in 2026-11-12-design-review.md)
- severity: medium (the first three), low (render)
- lens: design-flaw / drift
- evidence: `runtime/checkpointer.ts` (355 lines, `lg_checkpoints`) holds progress already in the
  log, and crashed runs are failed, not resumed (`run-orphan-check.job.ts:193-200`);
  `runtime/context/build.ts:462-467` "Accepted trade-off: … not strictly append-only", against
  AGENTS.md; `build.ts:1015-1058` infers placement by scanning `absorbedUpToSeq`; model-visible
  rendering spread over seven `context/*.ts` files plus `subagents/render.ts`.
- impact: the event log is not the only record the runtime trusts, and history sent to the model is
  not append-only.
- fix: derive the resume point from the log and drop the checkpointer; an omitted medium stays a
  placeholder (logged decision); `model_call` records the seqs it absorbed; one render module by
  event type.
- size: needs a spec (first three); direct fix (render)

### sandbox-tiers-thrash: redesigns replaced within days, each with migrations and readers

- status: recurring (2nd time, first seen in 2026-11-16-design-review.md); repeated
- severity: medium
- lens: special-case-patch (process)
- evidence: tiers (11-12) → auto mode (11-14) → approval-only profiles (11-19; 1efb3e1e5 deletes
  `platform-full-access.ts` two days after it was added), each with a migration, readers and an
  upgrade note (`upgrade.md:195,286`); 30 src files added and deleted inside the window (mobile
  shell `me-panel` / `bottom-nav` / `top-bar` / `/me` added 11-20, deleted 11-21 in 713600004;
  `device-protocol-v3.ts` added 11-16, deleted 11-18 in dcfc62ed8; pre-#720 config readers
  5c213dcce / 8b0ea8e82 / 1ae08aa17 / 5d3e31bbb removed by 18b24bcd6 a day later); 69 migrations
  in 14 days.
- impact: each churn round leaves compatibility code behind (see `legacy-compat-layers`).
- fix: the spec gate line from `legacy-compat-layers`; a design that replaces one less than a week
  old states why the old one failed.
- size: direct fix

### release-cadence-unsustainable: every merge becomes a release and pin bumps in two repos

- status: new
- severity: medium
- lens: design-flaw (process)
- evidence: kernel `next` rc.34 → rc.121, sdk rc.24 → rc.95, 113 image tags; 168 version or pin
  chore commits; `bootstrap.json` changed in 37 commits, `docker/compose.yaml` in 152 with the image
  version hard-coded 4 times (`:41,256,267,299`); `.changeset/pre/` holds 1,216 consumed changesets
  (11.9% of the dirstat).
- impact: production follows by hand, plugins pin anything from `^rc.27` to `^rc.94`, and the
  changelog is unreadable.
- fix: batch Version Packages PRs (daily or on demand); one YAML anchor for the image tag; squash
  `.changeset/pre` at each rc milestone.
- size: direct fix

### docs-claims-drift: architecture, deploy docs and skills lag the renames

- status: recurring (first seen in 2026-11-14-design-review.md)
- severity: medium (was low: now misleads deployers)
- lens: drift
- evidence: `docs/architecture.md:11` says "the device protocol is version 5"; the code speaks
  `capybara-device/6` (`packages/device/src/staged-connect.ts:79`); `architecture.md:60` lists
  `openai-compatible` as required and `device-local` among preinstalls "off", while
  `bootstrap.json` has only object-store-s3 / skills-core / file-preview builtin and `device-local`
  `scope: "all"`; AGENTS.md also says preinstalls are "off in every org until switched on";
  `docs/deploy/README.md:823-832` installs the deprecated `@capybara-hq/plugin-sandbox-docker`;
  skills `writing-device-providers`, `writing-extensions`, `writing-plugins` link `sandbox-docker` /
  `sandbox-e2b`; AGENTS.md "don't describe the plan in `ci.yml`" vs `tools/ci/README.md:4,12,29`
  "keep the `ci.yml` comments in sync".
- impact: a deployer following the docs installs a deprecated plugin.
- fix: correct these places; `check:bootstrap` renders the bootstrap list into architecture.md;
  extend the terms check (or its replacement) to renamed plugin names in docs.
- size: direct fix

### npm-latest-points-at-rc0: `npm i` installs a two-week-old SDK

- status: recurring (first seen in 2026-11-14-design-review.md)
- severity: medium
- lens: gap
- evidence: `latest` = 0.1.0-rc.0 for plugin-sdk (next rc.95), kernel (rc.121), device (rc.50),
  testing, plugin-tools, plugin-client; `packages/device/src/client.ts:12` tells users to install
  `@next`; the plugins repo moves `latest` instead (device-docker latest rc.21, next rc.35).
- impact: the two repos follow different tag rules and the default install is stale.
- fix: one `distTagFor` rule for both repos: move `latest` with each rc or publish only to `next`
  and deprecate rc.0.
- size: direct fix

### device-provider-code-copied: device-docker and device-e2b share code by copy

- status: new
- severity: medium
- lens: design-flaw
- evidence: plugins `device-e2b/src/services.ts:1-3` ("identical in both plugins … edit one and copy
  it to the other", 943 lines, byte-compared by a test); `listing.ts` (283 lines) identical;
  `device-e2b/runtime/capybara-operation.py` is "an adapted copy" of the docker agent (1,128 vs
  1,122 lines, 111 diff lines).
- impact: every fix to the in-sandbox agent is made twice, and the adapted copy drifts unchecked.
- fix: shared service and listing code in plugin-sdk or a private workspace package bundled at pack
  time; one parameterised `capybara-operation.py`.
- size: direct fix

### vendor-dialect-twice: vendor quirks decided in two plugins

- status: new
- severity: medium
- lens: design-flaw
- evidence: plugins `openai-compatible/src/dialects.ts:20` has `deepseek | qwen | ark` dialects
  while `deepseek`, `bailian` and `ark` keep their own `map-request.ts` / `map-stream.ts` (ark vs
  deepseek map-stream differ by 58 of ~200 lines); `retryAfterMs` copied in six `errors.ts`.
- impact: a fix to one vendor's thinking replay or cache fields never reaches the other copy.
- fix: one OpenAI-chat mapper exported from openai-compatible (library entry) or the SDK,
  `retryAfterMs` in plugin-sdk; vendor plugins become thin dialect wrappers, or drop the duplicate
  dialects.
- size: direct fix

### sdk-floor-in-three-places: a plugin's SDK requirement is hand-kept three times

- status: new
- severity: medium
- lens: drift
- evidence: manifest `sdk` ranges are stale (plugins `memory/src/index.ts:21` `^rc.19`,
  `device-local/src/index.ts:77` `^rc.56` vs its package.json `^rc.93`); package.json ranges run
  `^rc.27` to `^rc.94`; the workspace override is rc.94; `plugin-sdk/src/plugin-package.ts:350`
  (`hostSdkProblem`) checks only the manifest range.
- impact: an older kernel accepts a plugin that uses newer ctx items and fails at runtime.
- fix: `capybara-plugin sync-versions` / `check` derives the manifest and package.json ranges from
  the resolved SDK and fails on drift.
- size: direct fix

### kernel-schema-handwritten: the tenancy check trusts an unchecked hand-written schema

- status: recurring (first seen in 2026-11-14-design-review.md)
- severity: medium
- lens: design-flaw
- evidence: `db/kernel-schema.ts` 2,149 → 3,077 lines, 87 commits in the window, no test compares it
  with the migrated database; `check:org-filter` reads org tables from it.
- impact: a wrong `org_id` entry drops a table out of both the filter rule and the policy rule.
- fix: a container test diffing `information_schema` against the interfaces, or generate the file
  after migrate.
- size: direct fix

### no-metrics-no-rate-limits: no metrics exporter, no per-principal limits

- status: recurring (first seen in 2026-11-14-design-review.md); partly fixed. Absorbs
  `run-concurrency-org-only` (new).
- severity: medium
- lens: gap
- evidence: fixed part: OTel tracing (`apps/capybara/src/tracing.ts`), credential and setup
  throttlers (`infra/throttler/named-throttlers.ts`, 10 `@Throttled` sites). Missing: any metrics
  exporter; any per-token or per-org API limit, message sends and run creation included
  (`conversations.controller.ts` has no throttle); run concurrency is one org limit with no member
  share (`runtime/quota.ts:121-128`).
- impact: one member can take all of an org's run slots, and operators see no queue depth, model
  latency or outbox lag.
- fix: an OTel meter (queue depth, runs, model latency and tokens, outbox lag); a default
  per-principal throttler on `/api`; a per-member cap inside the org lease set.
- size: direct fix

### migrations-no-concurrent-index: big-table indexes are built inside the migration transaction

- status: recurring (first seen in 2026-11-14-design-review.md)
- severity: medium
- lens: design-flaw
- evidence: `migrations/0196_conversation_events_compaction_summary_idx.sql:4` ("Not CONCURRENTLY,
  like … 0025, 0094, 0133"); the migrator has no no-transaction mode.
- impact: a deploy locks writes to `conversation_events` for the index build.
- fix: a `-- capybara:no-transaction` header in the migrator; `CREATE INDEX CONCURRENTLY IF NOT
  EXISTS` for big tables.
- size: direct fix

### roles-without-groups: four fixed roles, no groups

- status: recurring (first seen in 2026-11-14-design-review.md)
- severity: medium
- lens: gap
- evidence: `orgs/roles.ts:2`; directory sync (`orgs/directory-sync.ts`, 778 lines) imports no
  groups.
- impact: sharing an agent, connector or skill with a department means listing people.
- fix: org groups synced from `directory@1`, usable in agent, connector and skill sharing.
- size: needs a spec

### config-declared-extension-source: a second way to load an extension, outside the catalog

- status: recurring (2nd time, first seen in 2026-11-16-design-review.md)
- severity: medium
- lens: design-flaw
- evidence: `config/schema.ts:413` (`extensions`); `extensions/sources.ts:12`; `host.ts:566,828`;
  `usage-subscribers.ts:26-34`; `org-extension-switch.ts:39`; ~302 test files pass
  `extensions: [...]`.
- impact: tests exercise a load path production does not use.
- fix: `source: "workspace"` bootstrap entries in dev and tests; delete the config source.
- size: needs a spec

### per-org-limits-in-platform-json: per-org overrides as maps in one shared row

- status: recurring (2nd time, first seen in 2026-11-16-design-review.md)
- severity: medium
- lens: design-flaw
- evidence: `identity/settings.ts:520-560`, `mergeByOrg` at `:701`.
- impact: every org's limit edit rewrites one platform row, and deleting an org leaves its entry.
- fix: per-org rows in the org settings table, under the org scope.
- size: direct fix

### usage-report-no-backfill: a usage hook with no consumer and no backfill

- status: recurring (first seen in 2026-11-14-design-review.md); absorbs `usage-report-hook-no-consumer`
- severity: medium
- lens: over-engineering
- evidence: no plugin declares `usage.report` (0 matches in the plugins repo); the outbox delivery
  path still runs (`runtime/usage-report*.ts`, `extensions/usage-subscribers.ts`); usage written
  while there is no subscriber is never delivered (`usage-subscribers.ts:56-60`).
- impact: machinery with no consumer that also cannot serve the first one fully.
- fix: replace the hook with a pull API over `model_usage` (backfill for free), or remove it until a
  consumer exists.
- size: direct fix

### catalog-size: the catalog module keeps growing

- status: recurring (5th time, first seen in 2026-11-12-design-review.md)
- severity: medium
- lens: over-engineering
- evidence: `kernel/src/catalog` 31.0k → 32.4k non-test lines; the Claude Code translator alone is
  2.4k (`catalog/claude/`).
- impact: the second-largest kernel module, and most of it is the scope machinery of
  `org-enablement-three-layers`.
- fix: shrinks with the `orgUsable` fix; move the Claude Code translator into plugin-tools.
- size: needs a spec (with `org-enablement-three-layers`)

### sandbox-runtime-pinned: the macOS boundary is a 602-line patch of vendor `dist`

- status: recurring (first seen in 2026-11-14-design-review.md)
- severity: medium (was low: the patch now carries the macOS read boundary)
- lens: stale-dependency
- evidence: `patches/@anthropic-ai__sandbox-runtime@0.0.81.patch`, `pnpm-workspace.yaml:16`; npm
  latest is 0.0.83.
- impact: upstream fixes cannot be taken without re-porting a security patch by hand.
- fix: upstream the patch, or fork as a source package and track releases.
- size: direct fix

### loopback-grant-mirrored-in-daemon: the browser daemon keeps a file copy of the kernel's grants

- status: new
- severity: low
- lens: design-flaw
- evidence: plugins `browser/daemon/main.ts:255-276` (`<state>/loopback-ports.json`, replaced by
  each request's `loopbackPorts`, kept across a service restart); `browser/src/browser.ts:470-540`
  pushes changes with growing pauses and only logs "not delivered".
- impact: a revoke that is not delivered leaves the port reachable from that tree's tabs until the
  next request or panel refresh (narrower than the lane claimed: the kernel resends the full set on
  every request).
- fix: the kernel delivers grant changes to the service as an owed outbox message; drop the push
  loop and keep the file only as a restart cache that starts empty after a revoke.
- size: needs a spec (short)

### Low

- `platform-setting-layering-hand-rolled` (recurring, 2nd time; low, was medium: the auto-mode copy
  is gone): `attribution/platform-attribution.ts:4-11`, `identity/settings.ts:785-830`. Fix: one
  layered-setting helper. Direct fix.
- `special-cased-names` (recurring; was low in 2026-11-16): `sandbox/providers.ts:17`
  `LOCAL_RETIREMENT_PROVIDER = "device-local"`, 17 non-test uses (`sandbox.service.ts:3393,4042`,
  `permission-instance-writes.ts:135-172`, `legacy-retirement.ts`, `platform/ops/devices.ops.ts:58`),
  against "the kernel has no device location of its own". Fix: removed with
  `legacy-compat-layers`; anything left is a declared provider feature. Direct fix.
- `background-legacy-sid-tasks` is part of `legacy-compat-layers` (listed there).
- `catalog-visibility-reimplemented` (new): `extensions/plugin-icons.ts:59-91,362-367` re-write the
  share gate (with an extra `|| inList`) beside `visibleTo` / `shareGate`. Fix: one `orgSees` in
  `catalog/scope.ts`. Direct fix.
- `git-fetch-audit-in-afterCommit` (new, drift): `runtime/run-finish.ts:193` runs
  `gitRunEnd.onRunFinished` after commit, which takes Redis counters and writes `git.fetch` audit
  rows (`git/run-end.ts:41-45`); a crash in between loses audit. Fix: an outbox row in the
  run-finish transaction; delete the counters after the insert. Direct fix.
- `vendor-github-logic-in-kernel` (new): `git/identity.ts:47-60` maps github.com / `*.ghe.com` to
  GitHub REST. Fix: a connector template declares a `gitIdentity` resolver beside `git_hosts`.
  Needs a spec.
- `conversation-media-two-stores` (new): `files/conversation-media.ts:13-20` resolves a ref as a
  blob-backed file or an `attachments` `read` copy with a raw `object_key`
  (`attachments.service.ts:965`). Fix: tool-shown images become `files` (origin `read`) on blobs.
  Direct fix.
- `collab-agent-state-mirrored` (new): plugins `collab/migrations/0001_init.sql:89`
  (`items.agent_state`) kept in step from out-of-order `run.lifecycle` deliveries
  (`collab/src/lifecycle.ts:35-45`). Fix: store only `declined`; read run state at query time via
  `ctx.conversations.bySubject`. Direct fix.
- `proxied-requests-skip-ssrf` (new, security; from the doc comments): with `net.httpsProxy` only IP
  literals are checked and "the proxy … owns SSRF protection" (`ctx/net.ts:49`,
  `net/safe-fetch.ts:25`). Fix: resolve locally and refuse private answers when DNS is available, or
  require the proxy's deny list as a documented deployment precondition checked at setup. Direct fix.
- `csp-connect-src-open-for-now` (new, security): `apps/web/src/lib/headers.ts:65-67` leaves
  `connect-src` / `img-src` unrestricted "for now" while approved client code runs in the document.
  Fix: `permissions.client.connect` origins emitted into `connect-src`. Needs a spec.
- `zh-admin-term-drift` (new): `apps/web/messages/zh.json:681` says 平台管理员. Fix: 超级管理员, and
  add 平台管理员 / 系统管理员 / 超管 to the `i18n-zh-enterprise` rule. Direct fix.
- `size-branch-allowlist-pending` (new): `tools/checks/src/web-ui-responsive.ts` `SIZE_BRANCH_ALLOWED`
  still lists 5 files, including `AutomationCalendarView.tsx:320` and `conversations.tsx:436`;
  `DUAL_RENDER_PENDING` 4 shell files. Fix: move both into design components; shrink the lists.
  Direct fix.
- `older-kernel-exemption-expired` (new): `tools/checks/src/web-ui.ts:1395-1401` exempts
  `lib/org-settings.ts` "being reworked on the devices branch" (8ab1f5cc5); `sandboxToolPolicy?` is
  optional though the kernel always sends it. Fix: required fields, delete the entry and
  `OLDER_KERNEL_PENDING`. Direct fix.
- `org-settings-heal-on-read` (web side, partly fixed): the kernel now fails closed, but the stored
  value is still not validated at write, so `settings/automations/view.tsx:184-258` keeps a "save to
  repair" notice. Fix: validate at write time, delete the notice. Direct fix.
- `replay-forces-compat` (recurring, 5th time; low, was high: `legacy-text.ts` and the `pre-*`
  fixtures are gone): per-field readers remain (`runtime/context/device-paths.ts:16-168`
  `LegacyDevicePathsPayload`, `conversations/events.ts:312-322` permission-context v1 → v2,
  `:466`, `:1527`, `run-worker.ts:720,1116` "a compact run from before 0195"). Fix: removed with
  `legacy-compat-layers`. Direct fix.
- `execution-liveness-decided-in-many-places` (recurring, 2nd time): `isLive` / `orgIsLive` called
  directly in 7 runtime files (10 in `run-queue.ts`) beside `run-liveness.ts`. Fix: one
  `liveConversationIn`. Direct fix.
- `scheduled-task-cannot-bind-project` (recurring, 2nd time): no `project` in
  `automations/types.ts`, `automations.schemas.ts`, `fire.ts`. Fix: `project` on the automation
  target, checked by `DeviceProjectsService`. Direct fix.
- `spec-rule-in-agent-docs-check` (new): the "AGENTS.md rules touched" gate lives inside the
  Platform-tool docs check (`tools/checks/src/agent-docs.ts`, `SPEC_RULES_FROM`). Fix: its own
  registry entry. Direct fix.
- `visual-binaries-in-git` (new): 1,368 tracked PNGs (~69 MB, 40 MB in `docs/design/reference`, 164
  commits there in the window); pack 308 MiB. Fix: reference set as workflow artifacts or Git LFS.
  Direct fix.
- `plugin-tools-pulls-kernel` (new; install cost unverified): `capybara-plugin` depends on all of
  `@capybara-hq/kernel` for four helpers. Fix: the package-reading helpers as a pure module in
  plugin-sdk. Direct fix.
- `otel-deprecated-trace-base` (new): `apps/capybara/package.json:34` pins the deprecated
  `@opentelemetry/sdk-trace-base` 2.12.0 for one type import (`tracing.ts:16`). Fix: take
  `SpanProcessor` from `@opentelemetry/sdk-node`. Direct fix.
- `compose-unpinned-stateful-images` (new): `docker/compose.yaml:89,105` (`pgvector/pgvector:pg17`,
  `valkey/valkey:8`) without digests while seaweedfs is pinned. Fix: pin digests. Direct fix.
- `slack-unused-undici` (new): plugins `slack/package.json:34`, no import. Fix: remove. Direct fix.
- `stale-review-rule-wording` (new): `sandbox/review/rules.ts:14` still says "auto mode … not a
  security boundary" after auto mode was removed. Fix: reword. Direct fix.
- `network-grant-in-tool-key` (recurring, first seen in 2026-11-12-design-review.md): grants are
  `network:<host>` text keys read with `LIKE 'network:%'` (`sandbox/network-grants.ts:14,210`); task
  push grants `git:push:<owner>/<repo>` carry no host (`automations/grant-rules.ts:158-190`) while
  member decisions are `git_push:<host>/<owner>/<repo>`
  (`tools/connector-account-policies.ts:43-58`). Fix: a grant `kind` column with structured target
  fields, the host in task push grants (with `network-allow-concept-spread`). Needs a spec.
- `bash-network-hint-provider-blind` (recurring, first seen in 2026-11-12-2-design-review.md): the
  Bash description promises every device an HTTP(S)_PROXY / ALL_PROXY and a blocked-domain report
  (`tools/builtins/sandbox/bash.ts:112-116`); only device-docker sets a proxy. Fix: build the
  paragraph from the device's `report`. Direct fix.
- `fence-is-ambient` (recurring, 2nd time): the fence runs only when a root transaction opens
  (`infra/database/transaction-host.ts:59-71`); dispatch checks the claim with an empty transaction
  (`tools/pipeline.ts:4836,5036`); `KernelDb` sends non-transactional calls to the pool unfenced
  (`infra/database/kernel-db.ts:29-43`). Unverified whether a worker write skips it today. Fix: an
  explicit `RunExecution.assertClaim()`; `KernelDb` refuses non-transactional writes while a fence is
  installed. Direct fix.
- `unattended-command-ask-unreported` (recurring, 2nd time): an unattended review "ask" becomes a
  deny with `commandUnattendedText` (`tools/pipeline.ts:2992-3000`, `:255-261`) but, unlike the
  network and git paths (`:1999-2000`, `:3642` `appendMissingGrant`), writes no `missing_grants`
  entry. Fix: record the held command class there and show it on the task run. Direct fix.

## Fixed since the previous review

- `model-provider-on-by-absence`: `runtime/providers.ts:350,400` checks `enabledIn` and returns
  `not_enabled`; `switchedOff` is gone.
- `auto-mode-unsandboxed-by-default`: auto mode is gone (approval-only profiles); commands always
  run sandboxed and each escalation is a per-call ask (`config/schema.ts:2170-2180`).
- `org-audit-unreadable`: `GET /api/v1/orgs/:orgId/audit` with keyset paging
  (`admin/audit.controller.ts:36-48`); the super admin's audit takes an `orgId` filter.
- `sdk-has-no-safe-fetch`: `ctx.net` (`plugin-sdk/src/ctx.ts:402-404`) and `configUrlFetch`, used by
  connector-mcp, connector-openapi (`index.ts:21`), openai, anthropic, deepseek, jina, lark config.
- `setup-model-goes-to-extensions`: `apps/web/src/lib/model-config.ts:36-59` sends org admins to
  `/settings/models` and super admins to `/admin/models` (`shell/setup.tsx:95-109`).
- `egress-ceiling-skips-auto-mode`: auto mode is gone; `devices.network.ceiling` bounds every device.
- `config-unknown-keys-dropped`: `config/schema.ts:341` `z.strictObject`; `load.ts:203-206` makes
  `unrecognized_keys` an error.
- `web-older-kernel-fallbacks`: `check:web-ui` bans the phrase (`tools/checks/src/web-ui.ts:1388-1405`)
  with one exempt file left (`older-kernel-exemption-expired`, Low).
- `egress-narrowing-not-live-on-cloud-devices`: `appliedWider` / `appliedLacksHost` trigger an update
  (`sandbox.service.ts:1055,1102`; `modes.ts:321-342`).
- `live-install-set-copied-with-dead-status`: `catalog/install-status.ts` `LIVE_INSTALL_STATUSES`;
  `upgrading` dropped (0138).
- `config-two-org-layers`: `define-extension.ts:36,140` has only `config.deployment`.
- `unverified-provenance-shown`: `apps/web/messages/en.json:5738,5745` say "not verified".
- `scheduled-task-uses-retired-queue`: the queue is a current owner feature
  (`conversations.controller.ts:315`) and serializes subject runs by design
  (`automations/fire.ts:393-396,482`).
- `git-push-policy-unreachable`: `PUT …/git-push-policy` (`connectors.service.ts:1942`) and the
  Platform op `connectors.set-git-push-policy`.
- `retry-after-kills-runs`: `runtime/model-call.ts:165-184,2324-2356` honours retry-after up to 5 min
  or the run deadline (c82bc13ea, e6ac5dcfd).
- `compaction-marker-in-prompt`: model-fake keys on `req.purpose === "compaction"`
  (`plugins/model-fake/src/script.ts:341`).
- `key-rotation-unusable`: `capybara secrets rewrap` (`infra/cli/master-key-rewrap.ts`) over the
  `MASTER_KEYED` list (`ctx/secrets.ts:247-283`).
- `check-registry-drift`: all 34 `check:*` scripts have a README entry, enforced by
  `tools/checks/test/registry.test.ts`.
- `english-rule-unenforced`: `check:english-comments` scans PR diffs and the whole SDK (0 Chinese
  comment lines there); the remaining 5,494 lines elsewhere shrink as files are edited, by rule.
- `spec-review-misses-agents-rules`: 63 of 71 new specs carry the section; the 8 without predate the
  gate or are mockups.
- `plugins-docs-still-pin`: plugins `writing-plugins/SKILL.md:73` says there is no pinning.
- Low `org-stop-scans-every-conversation`: `run-deletion.ts:38-60` reads only live conversations and
  records `org_deleted`.
- Low `org-settings-heal-on-read` (kernel side): `forbiddenTools` keeps valid entries and an
  unreadable list fails unattended runs (`orgs/settings.service.ts:165-205`, `tools/policy.ts:214`).
- Low `outbox-conflict-test-only-throw`: `OutboxConflictError` fails in every environment
  (`infra/outbox/outbox.service.ts:33-49`).
- Low `eval-case-rules-duplicated-in-precheck`: `platform/ops/evals.ops.ts:358` calls
  `sets.checkAddCase`.
- Low `org-extension-put-two-transactions`: `catalog/org-extension-switch.ts:97` `@Transactional
  applyAtomic`.
- Low `legacy-format-status`: no "legacy" left in `admin-view.ts` or `plugin-package.ts`.
- Low `ui-place-alias-compat`: no `place` / `aliasOf` in `plugin-sdk/src/ui.ts` or `ui-slots.ts`.
- Low `stale-comments-and-docs` (`nav.tsx:27`): the comment matches the routes; the remaining doc
  drift is under `docs-claims-drift`.
- Low `docs-claims-drift` (`check:deps` claim): AGENTS.md names the device edge.
- Low `outbox-dead-admin-gaps`: keyset paging with `next` (`admin/outbox-dead.service.ts:85-124`);
  retry and discard authorize inside their transaction (`:185-192`, `:255-262`).
- Low `process-guard-keeps-broken-process`: a swallowed fatal event calls `markProcessFaulted`,
  `/readyz` answers 503, then a graceful stop and exit 1 (`infra/lifecycle/process-guards.ts:21-27,79`,
  `infra/health/process-fault.ts:4-16`).
- Low `template-skills-by-instruction`: template skills are written as skill invocation messages
  (`runtime/subagents/template-skills.ts:43-75`).
- Low `reminder-text-as-flag`: `model-call.ts:1102` sets `meta.toolsOmitted`, read by
  `runtime/context/tool-changes.ts:27-28`.
- `stale-npm-dependencies`: only patch drift remains (see baseline); the deprecated package is
  `otel-deprecated-trace-base` (Low).

## Reasonable

- Automations replacing scheduled tasks (a01b2ef54): one concept with time and event triggers on the
  maintenance queue, not a third scheduler.
- Trigger chain bounds (`automations/events/guards.ts`, `effective-settings.ts:44-52`,
  `trigger-events.service.ts:26-41`): depth cap, self-trigger exclusion, per-subject and per-hour
  caps with platform caps over org values bound fan-out within the org.
- The generic dial-in channel (2f5c1807e): it moves local-device semantics out of the kernel, with
  long connections and viewer streams only under `GatewayModule` (`roles/gateway.module.ts:29`).
- Device access core rules: viewer tickets single use via GETDEL (`device-access.service.ts:73,897`),
  replayed hops refused (`viewer.ts:495`), site grants owner-only with a 24 h TTL in SQL and revoked
  in the device-delete transaction (`site-grants.ts:14,63,217`), frames over a direct ws hop.
- Push behind `push-provider@1`: tokens sealed per registration with an AAD (`push/token-store.ts`),
  fixed-sentence payloads (`push/texts.ts:61-82`), retries only in the outbox registry.
- File library, blobs and snapshot shares: one byte store keyed by sha256 with a sweep that locks
  `FOR UPDATE SKIP LOCKED` and owes deletions through the outbox (apart from the findings above).
- Idle compaction: layered platform → org settings with high thresholds, run as an ordinary
  preemptible run; one generic truncation retry fails through `compaction_failed`.
- Run orphan check: a single repair path re-checked under the row lock; the queue-lost canary
  reports Redis loss instead of hiding it.
- The `runs` table beside the log: a projection written in the same transaction.
- Multi-replica cron discipline enforced by `kc-worker-only` (`tools/checks/src/kernel-conventions.ts:75`)
  over 51 cron and processor files; outbox job ids refuse `:`.
- `rls_admits` fails closed and platform defaults are read-only to orgs (`FOR SELECT` policy).
- Session JWTs carry a `kid` (`identity/sessions.ts:377`), so signing keys rotate.
- Platform tool parity: 168 exclusions, each with a category and reason, enforced by
  `check:platform-ops` and the parity test.
- Org config layering: `mergeCopy` never falls back to a platform secret, a stray `platformOnly`
  fails closed, copies are cached sealed under a generation token.
- §15 agent templates as specced (`pending-connectors.service.ts`, `connector_setup` requests,
  `created_from_template_*` provenance).
- Plugins stay inside the SDK boundary: no runtime imports of kernel, pg, ioredis or bullmq; no
  timers in server code; `kv.set` requires `ttlSeconds` by type; providers set `maxRetries: 0`.
- `packages/device`: imports only plugin-sdk, ws and sandbox-runtime; device-code sign-in, a 0600
  credential file refused when world-readable, sha256-only storage, revocable, protocol check
  (426 `program_outdated`).
- Marketplace: 29 npm entries matching their versions with sha512; release refuses a mismatching
  pack and publishes with provenance.
- Embeds (`file.preview`, the browser viewer): three real consumers, two shipped plugins.
- Client delivery read from PG on every request (`client-access.service.ts:140-155`), an org upload
  served only after super admin approval.
- Size-class enforcement by checks (`web-ui-size-branch`, `design-dual-render`, mobile-size
  Playwright checks) rather than convention.
- Named test seams in `overrides.ts` (32 tokens): refused unless named, not exported, mostly clocks
  and timeouts.
- `SANDBOX_RUNTIME_SOURCE` in the SDK: one hashed copy shared by device, device-docker and
  device-e2b.
- The browser plugin's size (26 tools, a CDP daemon, a viewer) is in line with Playwright-MCP-class
  tools; navigation re-run loops are root-caused and unit-tested.

## Baseline numbers

| Number | 2026-11-16 (e65ccefb1) | 2026-11-30 (992325853) |
|---|---|---|
| Kernel src, non-test lines | 211k | 297k |
| Largest kernel modules | — | tools 36.6k, catalog 32.4k (31.0k), sandbox 28.5k, runtime 26.7k, platform 20.9k, extensions 18.2k, conversations 13.6k, automations 9.4k, evals 8.5k, channels 7.9k, identity 7.6k, agents 7.5k, infra 7.3k, skills 6.7k, files 5.3k, orgs 5.1k |
| plugin-sdk src lines / API symbols | 14.2k / 523 | 25.1k / 781 |
| Commits in window (core) | 315 | 3,719 (fix 1,044, feat 630, docs 455) |
| fix : feat | 1.5 | 1.66 |
| Commits in window (plugins) | 29 | 785 (fix 218, feat 121) |
| Migrations | 136 | 205 |
| Churn hot spots | — | web messages zh/en ~280, plugin-sdk API report 226, `docs/design/spec.md` 223, `docker/compose.yaml` 158, `plugin-sdk/src/index.ts` 106, `unit-tests.json` 90, `kernel-schema.ts` 87, `sandbox.service.ts` 81, `pipeline.ts` 78, `conversations/events.ts` 76 |
| Compatibility files (legacy\|compat\|deprecated, non-test src) | 94 | 97 |
| Plan and ruling ids in source comments | 1,516 (ruling ids) | 1,682 |
| AGENTS.md lines | 256 | 352 |
| Skills (SKILL.md total) | 737 KB | 942 KB |
| `check:*` scripts / checks src lines | 30 / 11.3k | 34 / 16.5k |
| Specs / plans | 64 / 91 | 135 / 165 |
| Tracked PNGs | — | 1,368 (~69 MB) |
| Outdated npm (core) | — | patch drift only; `@opentelemetry/sdk-trace-base` deprecated |
| Outdated npm (plugins) | — | patch drift only (aws-sdk s3 3.1165 → 3.1181, jose, bullmq dev) |
| npm `latest` / `next` (kernel) | rc.0 / rc.34 | rc.0 / rc.121 |
