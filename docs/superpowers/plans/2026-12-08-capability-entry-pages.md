# Capability entry pages and navigation implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking. Use the repository's
> `wave-planned-subagent-development` skill to schedule and review these waves.

**Goal:** Give super admins and org admins capability controls independent of the package and
extension controls, with an extension inventory that makes failures visible.

**Architecture:** Keep package and extension detail at their current addresses. Add durable
availability only where the capability consumer lacks it, and have each consumer enforce the same
policy the admin view reports. Use a flat platform 功能 group and the existing conversation-oriented
workspace 个性化 entry. Both use design-system section navigation for the capability pages.

**Tech stack:** NestJS, PostgreSQL and outbox/invalidation, Next.js, TanStack Query,
`@capybara-hq/design`, Vitest, and Playwright Chromium.

**Spec:** [Capability entry pages, extensions list and navigation groups](../specs/2026-12-08-capability-entry-pages-design.md).
Approved 2026-12-08, tracking issue #1652. Review the 15-point inventory and dated decisions before
starting. The seeded `/dev/ui/pages/proto-cap-*` views are the layout reference until Wave F.

## Already done and risk notes

- The package/extension split shipped. Package revisions, permissions and scope stay on the
  package page. Extension run state, replicas and configuration already have dedicated pages.
  Reuse the canonical link helpers in `apps/web/src/lib/plugin-surface.ts`.
- Model ID denylists, external login visibility and ordering, org web defaults, file-preview
  order and per-previewer flags, trigger-source org flags, org directory status, and scoped catalog
  enablement already exist. Reuse their records and mutation semantics.
- A manifest declares intent, and an installed revision may never have served. Inventory can show
  failure and setup diagnostics from existing status. Capability availability must resolve
  effective serving state. Check admission, scope, config and state at the owning consumer.
- Treat device and conversation-target provisioning, channel ingress, directory member writes,
  model calls, preview resolution, and push delivery as trust-boundary reviews. Review each
  boundary task alone, with an independent reviewer on the most capable available model. The
  migrations and first multi-replica write get their own review gate.
- The SDK registry names `counter@1`; current usage totals and isolated extension telemetry are
  separate from that point. Wave U can ship the Usage page over existing totals while the counter
  contract and reporting path get review. Do not label telemetry as a billing ledger.

## Global constraints and file ownership

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note. Use the simple web
  redirects and fragment links in the spec.
- Preserve configured child choices through parent toggles. An org can narrow what the platform
  permits. Do not rewrite or clean up item intent when a package or extension becomes unavailable.
- Every new write is transactional and audited. Capability invalidation uses after-commit hints.
  Reads are fresh, so a missed hint only delays a view refresh. Deployment-wide reads use marked
  platform scope. A new org
  table has enabled and forced RLS in its creating migration. Use platform operation parity for
  new routes, including exclusions for human-only actions or writes through interactive gates.
- Keep the platform-only login gate, admin-only mutating views and their matching prefetch gates.
  Members see their own channels, permitted preview settings and scoped package/extension
  projections. Existing touch access rules govern product admin pages.
- Use the existing templates, section navigation, shared responsive controls, and zh/en i18n.
  Use 智能体, 平台 and 超级管理员. Page filters and pagination live in the URL for paged reads.
  Use `defineQuery` and `useAppMutation` with live invalidation and role-scoped query keys.
- Run `pnpm verify --fast` and the changed tests from the repo root before pushing each wave.
  Use the root checks for boundary validation. Add changesets for affected published packages,
  and regenerate the public SDK report if Wave U adds SDK surface.
- Within a wave or parallel track, directories below are ownership boundaries. Shared module
  assembly, Platform operation registry, migration numbers, checked-in test lists, web locale files,
  prefetch route table, redirects and visual spec registration each have one integrator. Stage
  edits to shared files in that integrator's PR after reviewing the submitted task diffs.

## Review focus

1. A Slack revision rejected at trust admission sorts above needs config, links to diagnostics
   and contributes no login, channel or directory rows. Turning the extension back on restores
   previously saved item choices. Tasks A1, C2 and P1.
2. A platform web default that becomes unavailable does not silently overwrite an org preference.
   Search and fetch resolve independently for a shared extension. Test the tools as well as
   availability responses. Task B1.
3. A platform pause during an already queued directory sync or push job yields the expected
   skip. People and sealed registrations survive. An existing device remains bound and can be
   cleaned up while provisioning through that provider is closed. Tasks C1 and C3.
4. A member following a bookmarked URL does not trigger admin query prefetch or gain admin
   controls. Channel actions still follow owner and permission checks. Tasks O1 and N1.
5. A switch or default written on replica A governs selection on replica B. A failed commit or
   unauthorized org write has no effect. No public share or ongoing conversation obtains newly
   disallowed access. Tasks A1, B2 and B3.

## Wave A — Availability storage and projection contract

### Task A1: Durable provider policy and safe mutations

**Files:** Create `packages/kernel/src/extensions/capability-availability.ts`,
`capability-availability.schemas.ts`, and the admin/org capability policy controller(s). Allocate
the migration number at branch start under `packages/kernel/src/migrations/`. Own
`db/kernel-schema.ts`, module wiring and operation parity for this contract. Add
`packages/kernel/test/extensions/capability-availability.http.test.ts` and a dual-replica companion
in the container project.

**Interfaces:** `CapabilityAvailability.platformAllows(point, extension)` and
`CapabilityAvailability.orgAllows(orgId, point, extension)` return `Promise<boolean>`. Pass
versionless registry point keys and stable extension names. The org method applies both scopes.
Reads return provider ID, declared point, stored choice and effective state. The admin list of
operated items includes capability-disabled but otherwise eligible providers. The write sets one
named provider's preference and returns the resulting projection. Domain records keep their
existing APIs for child items.

- [ ] Red-first tests for scope escape, simultaneous writes on different points, rollback and
  replica invalidation. Turn a parent off, confirm zero projected items, then turn it back on and
  check saved child preference and provider defaults.
- [ ] Persist only the new provider deny state with separate platform and org scopes. Use a
  primary key of `(point, extension)` at platform scope and `(org_id, point, extension)` at org
  scope. Validate that the point supports this control and belongs to the extension. Start with
  default allow for missing records, within existing admission and org eligibility.
- [ ] Use the existing extension eligibility and config APIs to make the management and
  effective projections distinct. Use fresh durable policy at dispatch boundaries, with existing
  account invalidation for views. Keep ops, mutation authorization and audit coverage in parity.
- [ ] Verify the integration and container tests and run
  `pnpm check:platform-ops`, `pnpm check:org-filter`, and `pnpm check:web-api-parity` as applicable.

## Wave B — Selection and execution consumers

After A, B1 through B3 can land independently. The A integrator owns any shared platform
registration edits. Read the model, tool, replay and extension UI skills for the relevant tasks.

### Task B1: Web defaults and provider selection

**Files:** Own `extensions/point-defaults{,.controller,.schemas}.ts` and
`tools/builtins/web/{search,fetch}.ts` under `packages/kernel/src`. Allocate a migration for the
platform-default record keyed by web point. Extend the existing point-default and web-tool tests.

- [ ] Red-first cover both point keys, all three fallback branches, ambiguity with multiple
  providers, and a stopped provider that reappears with its original saved preference.
- [ ] Persist a platform default for search and fetch separately. Reuse the org-default records
  and existing lookup. Let `resolve`, admin preview, org choices and `available` consume one
  candidate selection. Keep an unavailable saved ID only for authorized diagnostics. Exercise
  both tool entry points and assert the chosen extension.

### Task B2: Model and file-preview availability

**Files:** Two disjoint branches. Model branch owns `models/enablement.ts`,
`models/enablement.controller.ts`, `runtime/providers.ts` and model paths in
`admin/admin.controller.ts`. Preview branch owns `files/previewers{,.controller,.schemas}.ts`.

- [ ] Model tests assert a platform provider deny excludes every callable model and purpose
  selection while retaining child denylists. Restore a provider and assert a previously disabled
  model is still refused, including direct model invocation.
- [ ] Preview tests order two IDs from one provider, pause that provider, and assert listing
  and dispatch agree for the approved file surfaces. Restore it and assert the same order and
  per-ID state. Keep the member read endpoint and the org-admin mutation endpoint.

### Task B3: Context, local agents and trigger sources

**Files:** Context and local-agent branch owns `runtime/plugin-context.service.ts` and
`conversations/external/{external-calls,external-conversations.service}.ts`. Trigger branch
owns `automations/automations.service.ts` and
`automations/events/{acceptance,dispatcher}.ts`.

- [ ] Context tests prove org and platform denies compose, and another point on the same
  extension still contributes. Run the zero-drift replay fixtures before and after changes.
- [ ] Local agent tests hide a paused provider from personal target choices and reject new
  starts. Preserve owner-authorized management and completion for an already-bound
  conversation. Review resume and mirror behavior explicitly before enabling the switch.
- [ ] Trigger tests reject an unavailable source at authoring/acceptance and skip dispatch
  for an existing subscription. Reuse `automations.eventSourcesOff` for the org switch and
  preserve subscription intent for re-enable.

## Wave C — Provisioning, ingress and scheduled consumers

After A. C1, C2 and C3 own separate consumers. Review each independently against the domain
skill and run integration coverage across the actual entry point.

### Task C1: Devices and directory

**Files:** Device branch owns `devices/device-provider-selection.ts` and `devices/devices.service.ts`.
Directory branch owns `orgs/directory-sync{,-state,.controller}.ts`.

- [ ] Deny provider discovery and new provisioning, including the configured default. A stale
  default must not silently retarget devices. Existing bound devices can still open, reconcile
  and delete through the same provider under existing authorities.
- [ ] Scheduled and manual directory sync consult the provider pause before any membership
  work. Prove already-enqueued work skips without overwriting the last sync or altering people.
  A super admin can read the aggregate and cannot run an org's sync from that aggregate.

### Task C2: Login and channels

**Files:** Login branch owns `identity/login-sources.ts` and
`admin/login-sources.controller.ts` only if its existing admin projection needs an availability
field. Channel branch owns `channels/{connections.service,inbound,supervisor,webhook}.ts` and its
outbound dispatch path.

- [ ] Cover a multi-point Slack extension with login hidden but channel enabled. An extension
  off leaves its saved login choice and relative order intact. Retain the built-in login and
  existing provisioning safeguards.
- [ ] Cover provider pause before connection creation, at ingress, and at effect execution for
  queued outbound messages. Existing records, dedupe and ack behavior remain valid. Keep
  gateway ownership and retry/ack conventions.

### Task C3: Push and storage

**Files:** Push branch owns `push/{provider-host,push-owed,push-processor,delivery}.ts`.
Storage branch uses `storage/storage.service.ts` and a super-admin read projection of the
effective store's redacted health. Centralize any wiring edits in the integrator.

- [ ] Test paused provider advertising and registration, and pause between enqueue and delivery.
  The job skips while paused and the sealed registration survives. No payload or key is exposed.
- [ ] Read active-store status or `storage.unavailable`, with a configuration link. Preserve
  single-provider admission and storage identity. Store replacement belongs to a separate
  cutover design.

## Wave U — Usage and counter reporting

Independent of B and C. Own `admin/usage.service.ts`, the usage part of
`admin/overview.controller.ts`, `apps/web/src/app/(app)/admin/usage/**` and dedicated usage query
and tests. Land existing platform totals and source diagnostics first. If publishing the counter
interface, this wave also owns new SDK counter types, registration/broker validation and API
report, with its own review.

- [ ] Show current aggregated run and model totals from `GET /admin/overview/usage` with
  requested-zone windows. Test an empty window, a daylight-saving boundary and unavailable data.
- [ ] Review the counter contract for bounded org-scoped samples, stable source identity, unit,
  period and freshness. Read reporting through a fresh bounded aggregation, separate from billing
  totals. Test duplicate observations, missing sources and tenant isolation before exposing counts.
- [ ] Regenerate SDK API and add the SDK changeset if the public counter contract changes.

## Wave W — Platform and org web surfaces

Start after the corresponding kernel slices. W0 owns shared web files. P and O get disjoint
route trees and query modules afterward. O1 activates the org Customize menu with its pages.
Wave N activates the platform navigation and cross-route handoffs.

### Task W0: Shared route and query contracts

**Files:** `apps/web/src/lib/query/{keys,routes}.ts`, `apps/web/src/lib/routes.ts`,
`apps/web/src/lib/plugin-surface.ts`, `apps/web/messages/{en,zh}.json`, and a shared capability
route/label map. Use separate `query/capability-admin.ts` and `query/capability-org.ts` in P and O.

- [ ] Agree route IDs and projection names with A. Register role-gated prefetch with the same
  guards as the corresponding rendered views. Keep language keys centralized and web HTTP
  types aligned with the controller schemas.
- [ ] Test direct URLs and neighboring prefixes, including extension detail versus package ID,
  active nav at both scopes, query/hash preservation and denied member prefetch.

### Task P1: Platform inventory, marketplace and capability hub

**Files:** `apps/web/src/app/(app)/admin/{marketplace,capabilities,push,storage}/**`
as applicable, `admin/plugins/extensions` index and `admin/plugins/{market,sources}/` redirects,
`admin/models/**` move/redirect, `admin/settings/view.tsx` and
`apps/web/src/components/LoginMethodSheet.tsx`. Device provider management is under
`/admin/capabilities/devices`.

- [ ] Reuse the extension and catalog projections for the Extension ListPage. Test failure
  and needs-config precedence, one row per extension, multiple package links, diagnostic
  redaction and search by package or capability. If paging is required, sort server-side,
  filter by URL and use the DataTable compact form.
- [ ] Make Market standalone with its Sources sub-view and canonical redirects. Move each
  capability into the SettingsPage/SectionNav shell. Preserve model prices and per-model
  controls, login ordering and edit sheet, and directory per-org pagination. Use admin settings
  pages for Push and Storage, plus Usage from U. Verify pending and unavailable states in each.
- [ ] Prove that a capability mutation refreshes its sibling projections after invalidation,
  and that direct links to a stopped extension still open its remediation page.

### Task O1: 个性化, scoped inventory, and directory sync

**Files:** `apps/web/src/app/(app)/{marketplace,capabilities}/**`,
`plugins/extensions/` index, `plugins/view.tsx`, `channels/**`,
`settings/{models,appearance,automations,members}/**`, and
`apps/web/src/components/FilePreviewersSection.tsx`, plus the shared org Customize navigation.

- [ ] Separate imported-package enrollment from external discovery requests. Preserve the
  member's scoped read-only package/extension views and the org admin's existing actions.
- [ ] Reuse org model, trigger, web default and previewer APIs. Move preview ordering and
  trigger availability from their legacy anchors and add the context preference. Keep org
  channels and their personal connection behavior. Put directory sync under 组织 › 成员 and
  exercise a permitted manual sync from there.
- [ ] Test member access on reload, admin versus member projections, guests' existing route
  rules, and direct old model URLs preserving valid query and provider parameters. Test that
  link and fragment handoffs reach the replacement control.

## Wave N — Activate navigation and route handoffs

After W and U. Own `apps/web/src/components/admin-nav.ts` and the platform sidebar and
redirect wiring.
Open the rollout PR only when every published nav entry opens its supported view.

- [ ] Assert platform 功能 is a flat group of direct siblings and 能力 owns its point menu.
  Assert settings include 主题、推送、存储、用量、部署设置.
- [ ] Assert one 个性化 and one 智能体 in the org sidebar, org capability heading 个性化, and
  resource rows before the role-filtered capability rows in its secondary nav. Test active URL
  across search/fetch, marketplace, extension details and models. Preserve guest and touch rules.
- [ ] Add state and capability filters and a linked-package column to the org extension inventory.
- [ ] Verify compact back targets, medium stacking and expanded two-pane widths using the
  design templates. Run the product visual jobs and check the affected baseline diff.

## Wave F — Cleanup and handoff

After the canonical routes and moved baselines land. Update the topic skills and earlier specs
that document old destinations, within the repository docs budgets.

- [ ] Delete `apps/web/src/dev/catalog/capability-prototype.tsx` and
  `capability-prototype-data.ts`. Remove the prototype registration from the catalog's
  `index.tsx` and `routes.tsx`, and remove any prototype-only reference in acceptance tooling.
- [ ] Confirm no production href or product visual test uses `proto-cap-` before removal.
  Verify the final changed tests and PR checks. Product screenshots remain with their own specs.

## Visual baselines that move

Use the GitHub `visual-update` workflow for committed baselines. The seeded prototype captures
are review artifacts. Add or update product cases only when their routes land.

| Wave | Snapshot families |
| --- | --- |
| P / U | New platform inventory, Marketplace, Usage and capability sections. Existing platform settings loses Login Methods. Model detail keeps its forms while the route and navigation move. |
| O | `responsive-org-plugins`, `responsive-org-models`, `responsive-org-appearance`, `responsive-org-members` and member plugin/extension views. Add scoped marketplace, org admin and member 个性化 cases. |
| N | Existing platform responsive and `admin-overview` shell snapshots show the new 功能/设置 entries. Existing workspace cases with 个性化 section navigation show the new secondary menu. Check mobile drawer and compact interaction fixtures only where their sections change. |
| F | Remove prototype entries. Product visual coverage continues through the canonical routes. |

## Test plan summary

- Kernel: normal HTTP entry points and actual consumer enforcement. A dual-replica case covers
  cross-process state and invalidation. Write scoped permission, rollback and pending-job tests.
  Use platform parity, API parity and RLS checks.
- Web: route-table and view authorization, default and switch behavior, role-specific nav,
  redirect retention and localized labels. Exercise platform, org admin and member flows in
  Chromium. Use expanded, medium and compact widths and both themes. Keep review captures at 1280, 768
  and 390. The visual suite retains its existing wider desktop matrix.
- Before closing #1652, verify every capability row in the spec has an implemented existing or new
  route and enforcement decision. Keep integration PRs linked to #1652 until the last wave.
