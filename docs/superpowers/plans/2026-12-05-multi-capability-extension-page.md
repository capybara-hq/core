# Multi-capability extension pages Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking. In this repository, plan the execution first with the
> `wave-planned-subagent-development` skill. Task 1 (migration + RLS, multi-replica writes) is
> reviewed alone on the most capable model.

**Goal:** Split an extension's Extension tab into one section per provided extension point, with
per-capability fields, org copies, kernel status (directory sync state, channel counts), the
capability Sheet on 部署设置 › 登录方式, and one section layout.

**Architecture:** The kernel records directory sync state in a new RLS table, written by
`DirectorySync`. It serves that state and a channel summary through new routes, each with a
Platform operation. The SDK adds a `capability` config UI hint and a setup guide `capability` key.
Plugins tag their fields with them. The web groups the deployment form's top-level fields by that
hint into capability sections. Each section is drawn by one component, as a page section or as a
Sheet.

**Tech Stack:** NestJS + Kysely (kernel), zod 4 (SDK), Next + TanStack Query +
`@capybara-hq/design` (web), vitest, testcontainers.

**Spec:** `docs/superpowers/specs/2026-12-04-multi-capability-extension-page-design.md` (approved
2026-12-05, decisions 1–5). Prototype pages: `/dev/ui/pages/proto-extension-slack-page`, `-org`,
`-sheet` (`apps/web/src/dev/catalog/extension-capability-prototype.tsx`). They are the visual
reference for Part 4 and are deleted in Task 12.

## Global Constraints

- Pre-0.1.0: change formats directly; no compatibility layer. Applied migrations stay immutable.
- English for code, comments, commit messages; UI text through i18n (zh and en); zh says 平台 /
  超级管理员 / 智能体, never 企业 or the Latin word `agent`.
- Kernel: `@Injectable` providers, explicit `@Inject` on every constructor parameter, DTOs via
  `createZodDto`, error codes registered (`pnpm check:kernel-conventions`).
- Every query on a kernel table with `org_id` runs under an org scope or inside
  `asPlatform(reason)` with a `// org-filter: deployment-wide …` marker (`check:org-filter`).
- Writes in `@Transactional()` methods. No state in process memory.
- Migration: `NNNN_<snake_desc>.sql`, `IF [NOT] EXISTS`, schema `capybara`, the `org_scope` policy
  through `rls_admits(org_id)`, `ENABLE` and `FORCE ROW LEVEL SECURITY` in the same file.
- Every new route gets a Platform operation built from the route's exported schemas
  (`pnpm check:platform-ops`, `platform-parity.test.ts`). No secret in any param or result.
- SDK public API change → `pnpm gen:sdk-api` + a changeset bumping `@capybara-hq/plugin-sdk`
  (`check:sdk-api`, `check:api-changeset --base origin/main`).
- Web: pages from design components only, no styles in `apps/web` (`pnpm check:web-ui`). No box in
  a box: a `DataTable` only in a `flush` `FormSection`. Reads are `defineQuery`, writes
  `useAppMutation`. `/admin/plugins/**` is super admin only, `/plugins/**` org admin only.
- The directory sync from the platform page is not offered (decision 2). Saves are per section
  (decision 1). The org tab's 登录 is one read-only line (decision 4). The replica list is open
  only when a replica failed, is pending or runs another version (decision 5).
- A new unit or container test joins its checked-in list (`packages/kernel/test/unit-tests.json`,
  `container-tests.json`) in the same change; integration is the default.

## Review Focus

1. **A sync that crashes mid-run** (replica killed while holding the lock) must not show 同步中
   forever. A reader treats `running_since` older than the lock TTL as stale unless the run's lock
   is still held (a long run renews it). Test in Task 1.
2. **An extension's error message containing a token** (a plugin echoing `xoxb-…` in its error)
   must never be stored or shown verbatim from config. Store the message truncated to 500 chars,
   with any value of the org's secret config fields and of the platform's running deployment
   config replaced by `***`. Test in Task 1.
3. **A package with no `capability` hints** (every plugin until Part 3 ships) must draw one 配置
   section with all fields, not an empty page. Test in Task 8.
4. **A hint naming a point the extension does not provide** must be rejected by the packer and
   stripped at kernel load (`checkConfigUi`), never fail the load. Tests in Task 5.
5. **An org admin choosing 使用本组织的值 in 通讯录** takes the copy of every overridable field (one
   copy, unified config decision 4). The other sections must then show the org's value, not the
   platform's. Test in Task 9.

---

## Part 1 — Kernel

### Task 1: Directory sync state table and writes

**Files:**
- Create: `packages/kernel/src/migrations/0240_directory_sync_state.sql` (take the next free number
  at implementation time)
- Create: `packages/kernel/src/orgs/directory-sync-state.ts`
- Modify: `packages/kernel/src/orgs/directory-sync.ts` (`run`, the lock path in `sync`, the listing
  `catch`)
- Modify: `packages/kernel/src/db/types.ts` (or wherever the Kysely `Database` interface lives:
  add `directory_sync_state`)
- Test: `packages/kernel/test/orgs/directory-sync.test.ts`,
  `packages/kernel/test/orgs/directory-sync-state.rls.test.ts` (new, integration)

**Interfaces:**
- Produces:
  - `type DirectorySyncOutcome = "synced" | "partial" | "removal_blocked" | "failed"`
  - `type DirectorySyncErrorCode = "list_failed" | "page_limit" | "cursor_loop" | "timeout" | "member_failures" | "changed_during_sync" | "no_longer_eligible" | "lock_lost"`
  - `interface DirectorySyncState { orgId: string; plugin: string; runningSince: string | null; running: boolean; lastStartedAt: string | null; lastFinishedAt: string | null; lastTrigger: DirectorySyncTrigger | null; lastOutcome: DirectorySyncOutcome | null; lastCounts: { added: number; removed: number; failed: number; total: number; skippedLastOwner: number } | null; lastErrorCode: DirectorySyncErrorCode | null; lastError: string | null; lastSuccessAt: string | null; consecutiveFailures: number; people: number }`
  - `class DirectorySyncStates` (`@Injectable`): `markStarted(orgId, plugin, trigger, now): Promise<Date>` (returns the run's start), `markFinished(orgId, plugin, startedAt, result: { outcome; counts; errorCode?; error? }, now): Promise<boolean>` (`@Transactional()`, called in the transaction that writes the `org.directory.synced` audit row; writes only while the row's `last_started_at` is `startedAt`, false when a newer run took over), `get(orgId, plugin, now): Promise<DirectorySyncState | null>` (`running` while `running_since` is set and younger than the lock TTL or the run's lock is still held; `people` from `memberships.source = 'directory:<plugin>'`), `listForPlugin(plugin, { cursor, attention }): Promise<{ items: DirectorySyncOrgRow[]; next: string | null }>` (inside `asPlatform`).
  - `function redactSyncError(message: string, secrets: readonly string[]): string`: truncates to
    500 chars and replaces each secret value with `***`.

- [ ] **Step 1: Write the migration** with the columns exactly as in spec §3 (`org_id text NOT NULL
  REFERENCES orgs(id) ON DELETE CASCADE`: `orgs.id` is text and kernel migrations use unqualified
  names, `plugin text NOT NULL`, …,
  `PRIMARY KEY (org_id, plugin)`). Add the `org_scope` policy through `rls_admits(org_id)`, and
  `ENABLE` + `FORCE ROW LEVEL SECURITY`.
- [ ] **Step 2: Write the failing tests** in `directory-sync.test.ts` with the fake directory
  extension already used there:
  - `records synced outcome with counts`: after a full run, `get()` returns `lastOutcome: "synced"`,
    `lastCounts.added` equal to the members added, `lastSuccessAt` set, `consecutiveFailures: 0`,
    `running: false`.
  - `records a listing failure with its code and redacted message`: the fake throws
    `new Error("invalid_auth for xoxb-secret")` with `xoxb-secret` as the org's `botToken`. Expect
    `lastOutcome: "failed"`, `lastErrorCode: "list_failed"`, a `lastError` that contains `***` and
    not `xoxb-secret`, and `consecutiveFailures: 1`. A second failing run gives `2`.
  - `records removal_blocked`: the mass-removal guard case gives `lastOutcome: "removal_blocked"`.
  - `silent skips write nothing`: `configured()` returns false, so `get()` returns null.
  - `stale running_since reads as not running`: `markStarted` with `now` minus the lock TTL minus
    1 s gives `running: false` (unless the run's lock is still held).
  - Added after review: a run that lost its lock does not overwrite a newer run's state; a lost
    lock during the listing or before the removals records `partial` with `lock_lost` (code
    approved by the maintainer after review); a throw after `markStarted` records the outcome
    outside the failed transaction; a copy org echoing the platform's secret stores it masked;
    `redactSyncError` unit tests (`directory-sync-redact.test.ts`, in `unit-tests.json`).
- [ ] **Step 3: Write the failing RLS test** `directory-sync-state.rls.test.ts`: org B's scope reads
  no row of org A, nor does a read without a scope; `listForPlugin` reads every enabled org under
  `asPlatform`; the schema drift test passes. The org erasure catalog (`src/erasure/org-rules.ts`,
  the fingerprint in `org-catalog.ts`) gains the table, with a test in
  `test/erasure/org-batches.test.ts`.
- [ ] **Step 4: Run them.** `pnpm exec vitest run packages/kernel/test/orgs/directory-sync.test.ts packages/kernel/test/orgs/directory-sync-state.rls.test.ts`.
  Expected: FAIL (no table, no `DirectorySyncStates`).
- [ ] **Step 5: Implement** `directory-sync-state.ts`. Wire it into `DirectorySync`:
  - `markStarted` right after the lock is taken.
  - `markFinished` in the same `@Transactional()` step as the final `audit(... "org.directory.synced")`.
  - The listing `catch` keeps a classified `DirectorySyncErrorCode` and the raw message. The page
    limit, cursor loop and timeout errors map to their codes.
  - Silent skips write nothing.
  - Register the provider in `orgs.module.ts`.
- [ ] **Step 6: Run the tests again** (same command). Expected: PASS. Run `pnpm check:org-filter`
  and the migration checks (`pnpm check`). Expected: clean.
- [ ] **Step 7: Commit** `feat(kernel): record directory sync state per org and extension`.

AGENTS.md rules: Migrations (RLS in the same file), Multi-replica discipline (`@Transactional`,
intent first, no process state), Tests.

### Task 2: Directory state routes and Platform operations

**Files:**
- Modify: `packages/kernel/src/orgs/directory-sync.controller.ts` (add `GET`)
- Modify: `packages/kernel/src/admin/extensions.controller.ts` (add `GET :name/directory/orgs`)
- Create: `packages/kernel/src/orgs/directory-sync.schemas.ts` (zod schemas + DTOs, exported for
  the Platform operations)
- Modify: `packages/kernel/src/platform/ops/extensions.ops.ts`,
  `packages/kernel/src/platform/ops/extensions-admin.ops.ts`,
  `packages/kernel/src/platform/route-schemas.ts`
- Test: the route tests live in `packages/kernel/test/orgs/directory-sync.test.ts` (folded in: a
  new kernel-booting file with five tests or fewer fails `test-small-app-file`),
  `packages/kernel/test/platform/platform-parity.test.ts` (existing, must stay green)

**Interfaces:**
- Consumes: `DirectorySyncStates.get`, `.listForPlugin` (Task 1).
- Produces:
  - `GET /api/v1/orgs/:orgId/extensions/:extension/directory` →
    `{ state: DirectorySyncState | null }` (null before the first recorded run),
    `@OrgAction("org.members.manage")`.
  - `GET /api/v1/admin/extensions/:name/directory/orgs?cursor=&attention=1` →
    `{ items: DirectorySyncOrgRow[]; next: string | null }`, super admin.
    `DirectorySyncOrgRow = { orgId; orgName; config: { kind: "platform" } | { kind: "own"; since: string }; people: number; lastFinishedAt: string | null; lastOutcome: DirectorySyncOutcome | null; lastErrorCode; lastError }`.
    `attention=1` keeps rows whose outcome is `failed`, `partial` or `removal_blocked`. Unknown
    extension → 404 `extension.not_found`; a cursor that is not a previous `next` → 400; orgs
    sharing a name page by id.
  - Platform operations `extensions.directory-status` (org) and
    `extensions.platform-directory-status` (super admin), from these schemas.

- [ ] **Step 1: Write the failing HTTP tests**:
  - `org admin reads the org's state`
  - `member gets 403`
  - `super admin lists orgs with attention filter`: three orgs (synced, failed, partial) give two
    rows with `attention=1`.
  - `config kind is own when the org saved a copy`
- [ ] **Step 2: Run them.** `pnpm exec vitest run packages/kernel/test/orgs/directory-sync.test.ts`.
  Expected: FAIL (404).
- [ ] **Step 3: Implement** the routes and the two operations. The admin route runs inside
  `asPlatform("directory sync status across orgs")` with the marker. Register any new error code.
- [ ] **Step 4: Run** the HTTP test, `platform-parity.test.ts`, `pnpm check:platform-ops` and
  `pnpm check:kernel-conventions`. Expected: PASS / clean.
- [ ] **Step 5: Commit** `feat(kernel): serve directory sync state to orgs and the platform`.

AGENTS.md rules: Platform tool, Kernel, Multi-replica discipline (org scope / `asPlatform`).

### Task 3: Channel connection summary, `provides` in the admin view

**Files:**
- Modify: `packages/kernel/src/admin/extensions.controller.ts` (add
  `GET :name/channel-connections/summary`)
- Modify: `packages/kernel/src/admin/extensions.schemas.ts`, `packages/kernel/src/extensions/admin-view.ts`
- Modify: `packages/kernel/src/platform/ops/extensions-admin.ops.ts`
- Test: folded into `packages/kernel/test/channels/webhook.test.ts` (summary and `provides`; a new
  small kernel-booting file fails `test-small-app-file`)

**Interfaces:**
- Produces:
  - `GET /api/v1/admin/extensions/:name/channel-connections/summary` →
    `{ connections: number; orgs: number; failing: { orgId; orgName; connectionId; name; lastError: string | null }[] }`
    (deployment-wide, at most 20 failing rows). Failing = `last_error` set on a connection not
    switched off: nothing writes the status `error`. Unknown extension → 404 `extension.not_found`.
  - `AdminExtension.provides: string[]`: the manifest's points in declared order.
  - The Platform operation `extensions.platform-channel-summary`.

- [ ] **Step 1: Write the failing tests**:
  - `summary counts connections across orgs`: 3 connections in 2 orgs, one active with a last
    error (webhook mode, so no replica connects it and clears the error) and one disabled with a
    stale error, gives `{ connections: 3, orgs: 2, failing: [the active one] }`.
  - `admin view lists provides in manifest order`: the fake channel extension gives
    `provides: ["channel@1", …]`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement**, with the `asPlatform` marker on the summary query.
- [ ] **Step 4: Run** the tests, the parity test and `pnpm check:platform-ops`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(kernel): channel connection summary and provides for extensions`.

AGENTS.md rules: Platform tool, Kernel.

### Task 4: `?platform=` on `/channels/new`

**Files:**
- Modify: `apps/web/src/lib/channels-preset.ts`, `apps/web/src/app/(app)/channels/new/page.tsx`,
  `apps/web/src/app/(app)/channels/new/view.tsx`
- Test: `apps/web/test/channels-preset.test.ts` (new or existing)

**Interfaces:**
- Produces: `channelFormPreset(query: { agentId?; returnTo?; platform? }): { agentId: string; returnTo: string | undefined; platform: string | undefined }`
  (`platform` kept only when it matches `/^[a-z0-9][a-z0-9-]{0,63}$/`), and
  `newChannelForPlatformHref(platform: string): string` → `/channels/new?platform=<name>`.

- [ ] **Step 1: Write the failing test** `presets the platform and drops an invalid one`:
  `platform: "slack"` gives `"slack"`; `platform: "../x"` gives `undefined`.
- [ ] **Step 2: Run it.** `pnpm exec vitest run apps/web/test/channels-preset.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The view preselects that platform when it is in the org's channel
  platforms, otherwise ignores it.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): preselect the platform on the new channel form`.

AGENTS.md rules: Web UI.

## Part 2 — SDK public API

### Task 5: `capability` config UI hint and the setup guide key

**Files:**
- Modify: `packages/plugin-sdk/src/config-ui.ts` (`ConfigUiHints.capability`,
  `validateConfigUi`, new `fieldExtensionPoints`)
- Modify: `packages/plugin-sdk/src/setup-guide.ts` (`PluginSetupGuide.capability`),
  `packages/plugin-sdk/src/plugin-manifest.ts` (parse and cross-check)
- Modify: `packages/plugin-tools/src/pack/config-schemas.ts` (pass `provides`)
- Modify: `packages/kernel/src/extensions/config-json-schema.ts` (`checkConfigUi` passes
  `provides`)
- Modify: the JSON Schema of `plugin.json` that the SDK ships (the `setupGuides` item)
- Modify: `packages/plugin-sdk/agent-docs/` config topic, `.agents/skills/writing-extensions/SKILL.md`
- Create: `.changeset/<name>.md` (minor-equivalent pre-release bump of `@capybara-hq/plugin-sdk`)
- Regenerate: `packages/plugin-sdk/api/plugin-sdk.api.md` (`pnpm gen:sdk-api`)
- Test: `packages/plugin-sdk/test/config-ui.test.ts`, `packages/plugin-sdk/test/plugin-manifest.test.ts`,
  `packages/plugin-tools/test/…config-schemas…test.ts`, `packages/kernel/test/extensions/config-json-schema.test.ts`

**Interfaces:**
- Produces:
  - `ConfigUiHints.capability?: string | string[]`: extension point ids such as `"directory@1"`.
  - `validateConfigUi(schema, level, opts?: { provides?: readonly string[] }): ConfigUiProblem[]`.
    Problems: `capability is only allowed at the deployment level, not ${level}`;
    `capability is only allowed on a top-level field of the config`;
    `capability must be a point id or a non-empty array of point ids`;
    `capability "${id}" is not a point this extension provides` (only when `provides` is given).
  - `fieldExtensionPoints(schema: JsonSchema): Record<string, string[]>`: top-level key to its
    capabilities, `[]` when unhinted; entries that are not point ids are dropped. (Named
    `fieldCapabilities` in the first draft: `check:terms` refuses "capability" in SDK identifiers.)
  - `PluginSetupGuide.capability?: string`. The manifest parser reports
    `setupGuides[i].capability "${id}" is not a point this extension provides` when the manifest
    has an extension (a source `plugin.json` has none: pack checks the manifest it writes).

- [ ] **Step 1: Write the failing tests**:
  - `accepts capability on top-level deployment fields`
  - `rejects capability on a nested field`
  - `rejects capability at the connection level`
  - `rejects a point not provided`
  - `fieldExtensionPoints groups keys`: Slack's shape gives
    `{ apiUrl: ["channel@1","directory@1"], clientId: ["identity-source@1"], directory: ["directory@1"] }`.
  - `manifest rejects a guide capability not provided`
  - Packer: `pack refuses a hint naming an unprovided point`
  - Kernel: `checkConfigUi strips a bad capability hint and keeps the load`
- [ ] **Step 2: Run them.** `pnpm exec vitest run packages/plugin-sdk/test/config-ui.test.ts packages/plugin-sdk/test/plugin-manifest.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement** in the SDK, then pass `provides` from the packer and the kernel load.
  Allow `capability` in the secret-field allowed hint list (`a secret field allows only …`).
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Run `pnpm gen:sdk-api`** and add the changeset. Then run `pnpm check:sdk-api` and
  `pnpm check:api-changeset --base origin/main`. Expected: clean.
- [ ] **Step 6: Commit** `feat(plugin-sdk): tie config fields and setup guides to a capability`.

AGENTS.md rules: Public API reports, Extensions, Plugins and the catalog (manifest), "When a rule
can be checked automatically, the check is the authority" (the packer check is proven red first).

**Release:** after merge, the plugin-sdk release must be published before Part 3.

## Part 3 — Plugins repository (`capybara-hq/plugins`)

### Task 6: Slack and Lark declare capabilities

**Files (plugins repo):**
- Modify: `plugins/slack/src/config.ts`, `plugins/lark/src/config.ts` (add `capability` to each
  top-level field's `ui()`)
- Modify: `plugins/slack/.capybara-plugin/plugin.json`, `plugins/lark/.capybara-plugin/plugin.json`
  (`slack-sign-in` → `capability: "identity-source@1"`; Lark's sign-in guide likewise)
- Modify: the SDK version (with the single-instance pnpm override, see the plugins repo note) and
  each plugin's changeset
- Test: `plugins/slack/test/config.test.ts`, `plugins/lark/test/config.test.ts`

Mapping (from spec §6 and the current config):

| Plugin | Field | `capability` |
|---|---|---|
| slack | `apiUrl` | `["channel@1", "directory@1"]` |
| slack | `openidUrl`, `clientId`, `clientSecret` | `"identity-source@1"` |
| slack | `directory` | `"directory@1"` |
| lark | `region`, `apiUrl` | `["channel@1", "identity-source@1", "directory@1"]` |
| lark | `accountsUrl`, `appId`, `appSecret` | `"identity-source@1"` |
| lark | `directory` | `"directory@1"` |

Telegram provides one point, so it needs no hint.

- [ ] **Step 1: Write the failing test** `every deployment field names a provided capability`:
  `fieldExtensionPoints(configJsonSchema(SlackDeployment))` equals the table. Same for Lark.
- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Add the hints and guide keys.**
- [ ] **Step 4: Run** the plugin tests and `capybara-plugin check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(slack, lark): tie config fields to their capability`. Open the
  plugins PR and release through its Version Packages PR.

AGENTS.md rules: Plugins and the catalog. The plugins repo's own writing-plugins skill applies.

## Part 4 — Web

### Task 7: Capability grouping model and `ConfigForm` field filter

**Files:**
- Create: `apps/web/src/lib/capability-sections.ts`
- Modify: `apps/web/src/components/config-form/ConfigForm.tsx` (prop `fields?: readonly string[]`)
- Modify: `apps/web/src/lib/admin-extensions.ts` (`AdminExtension.provides`)
- Test: `apps/web/test/capability-sections.test.ts`, `apps/web/test/config-form-fields.test.tsx`

**Interfaces:**
- Produces:
  - `type CapabilityGroup = { id: string /* point id, "shared", or "config" */; fields: string[] }`
  - `capabilitySections(schema: JsonSchema | null, provides: readonly string[]): CapabilityGroup[]`.
    The result is in `provides` order, then `shared`. A point appears when it has fields or a
    panel (`CAPABILITY_PANELS`, Task 8). With no hint at all it is `[{ id: "config", fields: all }]`.
  - `ConfigForm` with `fields` draws only those top-level keys. Its reported value still carries
    the untouched keys unchanged, so a save sends only the edited paths.

- [ ] **Step 1: Write the failing tests**:
  - `groups Slack's fields`: gives `channel@1: []`, `identity-source@1: [openidUrl, clientId, clientSecret]`,
    `directory@1: [directory]`, `shared: [apiUrl]`.
  - `no hints gives one config group`
  - `ConfigForm draws only the listed fields`
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): group an extension's config fields by capability`.

### Task 8: Capability sections on the platform Extension tab

**Files:**
- Create: `apps/web/src/components/plugins/ExtensionCapabilitySection.tsx`
  (`variant: "page" | "sheet"`)
- Create: `apps/web/src/components/plugins/capability-panels.tsx` (`CAPABILITY_PANELS`: `channel@1`,
  `identity-source@1`, `directory@1`)
- Create: `apps/web/src/lib/query/directory.ts` (`directoryStateQuery`, `platformDirectoryOrgsQuery`),
  plus `channelSummaryQuery` in `lib/query/admin.ts`
- Modify: `apps/web/src/components/plugins/PlatformExtensionTab.tsx` (status section with
  replicas; capability sections; 共用设置; 扩展详情 as `FormSection`)
- Modify: `apps/web/src/components/ExtensionDeploymentConfig.tsx` (`fields` and per-section save;
  copies filtered to the section's fields)
- Modify: `apps/web/src/components/plugins/ExtensionTab.tsx` (`ExtensionDetailsFacts` →
  `FormSection`)
- Modify: `apps/web/src/lib/query/routes.ts` (prefetch), `apps/web/messages/zh.json`, `en.json`
- Test: `apps/web/test/platform-extension-capabilities.test.tsx` (new)

**Interfaces:**
- Consumes: `capabilitySections` (Task 7), `AdminExtension.provides` (Task 3), the directory routes
  (Task 2), the channel summary (Task 3), `newChannelForPlatformHref` (Task 4).
- Produces:
  - `ExtensionCapabilitySection({ extension, group, variant, orgId, onDirty })`. Section ids are
    `capability-<point name>` (for example `capability-identity-source`), `capability-shared`,
    `extension-details`.
  - `CAPABILITY_PANELS: Partial<Record<string, { platform: Component; org: Component; sheet?: Component }>>`.

- [ ] **Step 1: Write the failing tests** (seeded query cache, jsdom):
  - `draws 运行状态, 渠道, 登录, 通讯录, 共用设置, 扩展详情 in order for Slack`
  - `login fields sit in 登录 and are marked platform only once`
  - `directory section lists only orgs needing attention and links to the 组织 tab`
  - `no directory sync button on the platform tab` (decision 2)
  - `replica list is closed when healthy and open with a failed replica` (decision 5)
  - `a section's save sends only its field paths`: the `PUT` body `values` has only
    `directory.teamId` (decision 1)
  - `unhinted package draws one 配置 section`
  - `findNestedBoxes` finds nothing; no `ContentSection` on the tab
- [ ] **Step 2: Run them.** `pnpm exec vitest run apps/web/test/platform-extension-capabilities.test.tsx`.
  Expected: FAIL.
- [ ] **Step 3: Implement**, following `pages/proto-extension-slack-page`. `ChannelCard` (and any
  channel state shown here) still treats `status === "error"` as failing: nothing writes that
  status, so read failing as `lastError` set on a connection that is not disabled, as the summary
  does. Replicas become an
  `ItemList` in a `Disclosure`; `UiDropped` and client code move to the end of 扩展详情. Add the
  zh / en copy from the prototype.
- [ ] **Step 4: Run** the tests, `pnpm check:web-ui` and `pnpm check:i18n`. Expected: PASS / clean.
- [ ] **Step 5: Commit** `feat(web): split the platform Extension tab by capability`.

AGENTS.md rules: Web UI (templates, query cache, box rule), Mobile and shells (no size-class
branching in the page).

### Task 9: Capability sections on the org Extension tab

**Files:**
- Modify: `apps/web/src/components/plugins/ExtensionTab.tsx` (`OrgExtensionTab`),
  `apps/web/src/components/OrgOverrideSection.tsx` (render the follow / own choice per section;
  one copy underneath)
- Modify: `capability-panels.tsx` (org panels), messages
- Test: `apps/web/test/org-extension-capabilities.test.tsx` (new)

**Interfaces:**
- Consumes: `ExtensionCapabilitySection`, `CAPABILITY_PANELS[...].org`, `directoryStateQuery`.

- [ ] **Step 1: Write the failing tests**:
  - `org tab shows this org's channel connections with 新建连接`
  - `登录 is one read-only line` (decision 4)
  - `failed sync shows the reason, 立即同步 and the raw detail behind a disclosure`
  - `choosing own value in 通讯录 takes one copy of every overridable field` (Review Focus 5)
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement**, following `pages/proto-extension-slack-org`. This org's connection rows
  use the same failing rule as Task 8 (`lastError` on a connection not disabled, not
  `status === "error"`). 立即同步 invalidates
  `directoryStateQuery`. The query is `live` while `running` is true.
- [ ] **Step 4: Run** the tests and `pnpm check:web-ui`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): split the org Extension tab by capability`.

### Task 10: The 登录 Sheet on 部署设置 › 登录方式, model service Sheet as a capability Sheet

**Files:**
- Create: `apps/web/src/components/LoginMethodSheet.tsx`
- Modify: `apps/web/src/components/LoginMethodsSection.tsx` (a row opens the Sheet; enabled rows
  show 已显示)
- Modify: `apps/web/src/components/ModelServiceSheet.tsx` (draws
  `ExtensionCapabilitySection variant="sheet"` for `model-provider@2`)
- Modify: messages
- Test: `apps/web/test/login-method-sheet.test.tsx` (new), existing model service Sheet tests

**Interfaces:**
- Consumes: `ExtensionCapabilitySection` (`variant="sheet"`), `CAPABILITY_PANELS["identity-source@1"].sheet`.
- Produces: the Sheet's head link and 打开扩展页 go to
  `adminExtensionHref(ext) + "#capability-identity-source"`.

- [ ] **Step 1: Write the failing tests**:
  - `clicking a login method opens its 登录 Sheet` (decision 3)
  - `Sheet saves login fields from its footer`
  - `Sheet links to the page's login section`
  - `the page's login section links back to /admin/settings#login-methods`
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement**, following `pages/proto-extension-slack-sheet`. The page template
  scrolls to the hash section on load.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): open a login method's Sheet from 登录方式`.

### Task 11: Directory columns on the plugin's 组织 tab; mixed-section guard; docs

**Files:**
- Modify: `apps/web/src/app/(app)/admin/plugins/[itemId]/view.tsx` (`OrgsTab`: directory columns
  for an extension providing `directory@1`, from `platformDirectoryOrgsQuery`, paged with the page
  in the URL)
- Modify: `apps/web/src/app/(app)/admin/plugins/extensions/[name]/view.tsx` (no 组织 tab: a `flush`
  `FormSection` 各组织的同步 with the paged `DataTable`)
- Create: the jsdom guard `findMixedSections` next to `findNestedBoxes`, used by the tab tests.
  Prove it red with a fixture that mixes a `ContentSection` into a `FormSection` tab.
- Modify: `docs/design/spec.md` §5.2 / §5.3 (the one-section-kind rule), §6.7 (extension Sheet
  regions are the capability's regions); `tools/checks/README.md` if the guard is listed there
- Modify: `.agents/skills/writing-web-ui/SKILL.md`, `.agents/skills/writing-extensions/SKILL.md`
  (capability sections), AGENTS.md Web UI line (one sentence), keeping `check:agent-docs` green
- Test: `apps/web/test/admin-plugin-orgs-directory.test.tsx` (new), the guard's own test

- [ ] **Step 1: Write the failing tests**:
  - `orgs tab shows directory columns with pagination from 600 rows`
  - `findMixedSections flags a ContentSection among FormSections`
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement**, then edit the design spec, skills and AGENTS.md.
- [ ] **Step 4: Run** the tests, `pnpm check:web-ui` and `pnpm check:agent-docs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): directory sync per org on the plugin's 组织 tab`.

AGENTS.md rules: Web UI (DataTable paging, page and filters in the URL, box rule), "a new check is
proven red first".

### Task 12: Delete the prototype pages

**Files:**
- Delete: `apps/web/src/dev/catalog/extension-capability-prototype.tsx`
- Modify: `apps/web/src/dev/catalog/routes.tsx`, `apps/web/src/dev/catalog/index.tsx` (remove the
  `pages/proto-extension-*` routes and dispatch)
- Modify: the spec's prototype line ("deleted in <PR>")

- [ ] **Step 1: Delete** the file and the routes.
- [ ] **Step 2: Run** `pnpm typecheck` and `pnpm exec vitest run apps/web/test` (the catalog route
  tests). Expected: PASS.
- [ ] **Step 3: Visual baselines:** run the `visual-update` workflow for the changed pages (the
  existing `pages/platform-plugin-extension` and `pages/platform-deployment-extension` catalog
  pages now draw the new tab).
- [ ] **Step 4: Commit** `chore(web): remove the #46 extension page prototype`.

## Order and PRs

1. Part 1 (Tasks 1–3) in one kernel PR, Task 4 in its own small PR or with it.
2. Part 2 (Task 5) in an SDK PR, then release the SDK.
3. Part 3 (Task 6) in a plugins PR, then release the plugins.
4. Part 4 (Tasks 7–11) in a web PR. It works before Part 3 ships, because unhinted packages draw
   one 配置 section.
5. Task 12 last, once Part 4 is merged and accepted.

`pnpm verify --fast` before each push. CI on the PR is the gate for kernel integration and
container tests.
