# Multi-capability extension pages: one section per capability

Status: approved 2026-12-05 (acceptance item #46; decisions below). Prototype:
`/dev/ui/pages/proto-extension-slack-page`, `…-slack-org`, `…-slack-sheet`
(`apps/web/src/dev/catalog/extension-capability-prototype.tsx`), deleted with the web
implementation (branch `feat/extension-capability-web`); the real pages are drawn at
`/dev/ui/pages/platform-slack-extension`, `pages/org-slack-extension` and
`pages/platform-slack-login-sheet`.

Note (2026-12-06, plugin package / extension split): the page described here is the extension
page (`/admin/plugins/extensions/<name>`, `/plugins/extensions/<name>`), no longer a tab of the
plugin page. 共用设置 is now 配置, and setup guides live in their capability's section. See
`2026-12-06-plugin-package-extension-split-design.md`.

## Intent

An extension that provides several extension points reads as one undivided form today. Slack
provides `channel@1`, `identity-source@1` and `directory@1`. Its page mixes their fields and puts the
org copies under all of them. It does not say that channels are created per org on 渠道, and it shows
nothing about the directory sync. The page should answer, per capability: what it does, what to fill
in, who may change it (platform only or org-overridable), where it is used or managed, and how it is
doing now. The rule must hold for every multi-capability extension (Slack, Lark today; Telegram and
the single-capability extensions fall out as the one-section case), not as a Slack special case.

## Current state (main at e35078680)

Routes. The super admin manages an extension on its plugin's Extension tab
(`/admin/plugins/<item>?tab=extension`). An extension without one canonical plugin has its own page,
`/admin/plugins/extensions/<name>`, with the same content. The retired `/admin/extensions/<name>`
redirects there, and from there to the plugin tab (`lib/plugin-surface.ts` `adminExtensionHref`).
The org admin's Extension tab is `/plugins/<item>?tab=extension`.

| Part | Code | What it draws |
|---|---|---|
| Platform Extension tab | `apps/web/src/components/plugins/PlatformExtensionTab.tsx` | 部署状态 (switch, state, failed replicas, upgrade / uninstall), 权限确认 while pending, 部署配置 (one form), 登录 (identity sources only), platform setup guides, 扩展详情 |
| Shared frames | `components/plugins/ExtensionTab.tsx` | `ExtensionStatusSection`, `ExtensionConfigSection` (both `FormSection`), `ExtensionDetailsFacts` (a `ContentSection` with a KeyValue and the replicas table) |
| Deployment form | `components/ExtensionDeploymentConfig.tsx`, `config-form/ConfigForm.tsx`, `config-form/deployment.ts` | every deployment field in one `ConfigForm`, one save; then `ExtensionOrgCopies` (「组织自己的配置」) under the whole form |
| Login | `components/LoginSourceSection.tsx` | 在登录页显示, 未绑定的账号, 可信租户, 回调地址 |
| Org Extension tab | `ExtensionTab.tsx` `OrgExtensionTab` | 扩展状态 with a bare 立即同步 button for directories, the org copy form (`OrgOverrideSection`), facts |
| Login methods | `components/LoginMethodsSection.tsx` on `/admin/settings` | order `Repeater`; each row links to `adminDeploymentExtensionHref(plugin)` (top of the page) |
| Model service Sheet | `components/ModelServiceSheet.tsx` | the only extension Sheet left: status, config form, org copies, open-in-page |
| Directory sync | `packages/kernel/src/orgs/directory-sync.ts`, `directory-sync.controller.ts` | hourly `@LockedCron` scan, maintenance-queue jobs, manual `POST …/directory/sync` (202) |

Slack's config (`plugins/plugins/slack/src/config.ts`): `apiUrl`, `openidUrl`, `clientId`,
`clientSecret` are `platformOnly`; `directory` (`teamId`, `botToken`) is overridable. `apiUrl` is read
by the channel and the directory, `openidUrl` / `clientId` / `clientSecret` only by login. The bot
credentials live in the channel connection schema (`SlackConnection`), not in deployment config.
Lark has the same shape (`region`, `apiUrl`, `accountsUrl`, `appId`, `appSecret` platform-only;
`directory` overridable).

The six problems, with their cause:

1. **No grouping by capability.** `ConfigForm` draws the schema's top-level keys in order. The SDK
   has root `sections` and a per-field `section` hint (`config-ui.ts`), but nothing ties a section to
   an extension point and no plugin uses them.
2. **The org copy reads as covering everything.** `ExtensionOrgCopies` is appended after the whole
   form (`ExtensionDeploymentConfig`, `copies`). The per-field level tag (组织可覆盖 / 仅平台) is only a
   help suffix, so login looks org-configurable.
3. **Channels are invisible.** A channel has no deployment field (Slack) or only shared ones, so the
   page has nothing to say about it. Connections are created on the org's `/channels/new`.
4. **No directory state.** The kernel keeps none. A run writes the audit row `org.directory.synced`
   (counts, `partial`, `removalBlocked`) and `org.directory.removal_blocked`. A listing failure is
   only a log warning (`directory sync stopped before listing all members`): its reason is lost. The
   org tab only has the 立即同步 button.
5. **Sheet vs page.** On main the extension list Sheets are retired. The admin and org lists open
   the page, and `/extensions#plugin=` redirects. Only `ModelServiceSheet` remains, and it shows a
   different subset (status, config, copies) from the page. The stack the maintainer used still drew
   an older Sheet. The roles were never written down.
6. **Two section layouts.** The upper sections are `FormSection`s. With three or more on the tab the
   template puts them in two columns (design spec §5.3 "Columns by count"). 扩展详情 is a
   `ContentSection`: its title stands above a full-width card, and the 各副本状态 table is always open
   inside it.

## Proposal

### 1. Page structure: one section per capability

The Extension tab (platform and org; the deployment extension page draws the same tab) becomes this
ordered list of `FormSection`s:

1. **运行状态** (platform) / **扩展状态** (org). The switch, the state word, a KeyValue
   (状态, 副本 `2 / 3 正常`, 版本), the replicas list (§5), then 升级 / 卸载. The single-provider block,
   conflict and lock lines stay as they are. 权限确认 stays a section of its own right after it,
   only while an approval waits (permission model spec, unchanged).
2. **One section per provided point that has something to show**, in the manifest's `provides`
   order. A section has four parts, each left out when empty:
   - **Head**: the capability's name (渠道, 登录, 通讯录, 模型服务 …) and one `marks` state word with
     a status mark (`1 个连接出错`, `已在登录页显示`, `1 个组织同步失败`). The description says what
     the capability does and who owns its settings (`仅平台` or `组织可覆盖`) in one sentence.
   - **State**: the point's kernel-owned status block (below, per point).
   - **Fields**: the deployment fields tied to this capability (§6), with their own save.
   - **Where it is used / managed**: links (渠道 page, 部署设置 › 登录方式, setup guides tied to the
     capability).
3. **共用设置**: the fields tied to several capabilities or to none (Slack's `apiUrl`), with a
   description naming the capabilities that read them. It is left out when empty.
4. **扩展详情**: a `FormSection` like the others (§5).

A single-capability extension keeps the same frame: one capability section takes every field, and
共用设置 is empty. A model provider then reads 运行状态 · 模型服务 · 扩展详情. An extension with no
point (`provides: []`, UI-only plugins) keeps 部署配置 as today, titled 配置.

Saves are per section: each section's save sends only its field paths through the existing
`PUT /api/v1/admin/extensions/:name/config` (`values` is already partial). The leave guard watches
every section. The save note says whether the save applies at once or reloads, as today
(`reloads(view, body)`).

**Per-point blocks.** These are the web's registry `CAPABILITY_PANELS` (keyed by point name, next to
`lib/extension-capabilities.ts`). Points without an entry show only the fields.

| Point | Platform tab | Org tab |
|---|---|---|
| `channel@1` | connections across orgs (count, orgs, failing ones), "no deployment config: each org creates connections on 渠道", links: 在当前组织新建 <name> 连接 (`/channels/new?platform=<name>`), the `channel-connection` setup guide | this org's connections (name, bound agent, state), 新建连接, 打开渠道页 |
| `identity-source@1` | today's `LoginSourceSection` content plus the login fields, then 部署设置 › 登录方式 and the sign-in guide | one read-only line: members can sign in with it; the platform owns the settings |
| `directory@1` | the summary line first, as the section's first status line, never a titled part (orgs syncing, failing, people, next run), then **需要处理的组织**: an `ItemList` of the orgs whose last run failed or was partial (config source, people, time, reason), linking to the plugin's 组织 tab, where every org's row lives (a paged `DataTable` column set: 通讯录配置, 人数, 上次同步, 结果), then the platform default fields (组织可覆盖) | the last run (failure as a fail `Callout` with 立即同步 and the raw detail one click away), last success with counts, people, next run; then the org's config choice (跟随平台 / 使用本组织的值) and its fields |
| `model-provider@2` | unchanged from today (fields; model list stays on 模型) | unchanged |

A deployment extension page without a canonical plugin has no 组织 tab. There the full per-org list
is a `flush` `FormSection` of its own (各组织的同步) right after 通讯录, with the paged `DataTable` running
to the card's edges.

### 2. The org copy per capability

The org copy is still one copy of every overridable field (unified config spec decision 4, not
reopened). What changes is where it is shown:

- The level is stated once per section, not per field, when the whole section has one level
  (登录: 仅平台, 组织看不到; 通讯录: 组织可覆盖). The per-field suffix remains only in a section that
  mixes levels.
- On the platform tab, the org copies move from under the form into the section whose fields they
  override. For a directory they merge into the per-org sync rows (the plugin's 组织 tab, and the
  需要处理的组织 list on the Extension tab): a row's 通讯录配置 column says whether the org
  follows the platform or uses its own value. An org's copy is a fact about the directory, and a
  separate list would repeat the org names. For a capability without a status table (a model
  provider), the section ends with today's `ExtensionOrgCopies` list, filtered to that section's
  differing fields.
- If an extension's overridable fields span several capability sections, each section shows only
  its own fields' differences. One line under the list says that a copy covers every overridable
  field of the extension, so the reader is not misled the other way.
- On the org tab, `OrgOverrideSection` is split the same way: the org admin sees the follow / own
  choice inside each capability section that has overridable fields. The choice is still one switch
  (one copy). Choosing 使用本组织的值 in 通讯录 takes the copy of every overridable field, as today. Only
  the drawing is split.

### 3. Directory sync state (kernel)

New table, kernel schema, migration `NNNN_directory_sync_state.sql`:

```sql
-- runs in the kernel schema (search_path), so names are unqualified; orgs.id is text
CREATE TABLE IF NOT EXISTS directory_sync_state (
  org_id          text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  plugin          text NOT NULL,
  running_since   timestamptz,          -- set when a run takes the lock, cleared at its end
  last_started_at timestamptz,
  last_finished_at timestamptz,
  last_trigger    text,                 -- schedule | changed | manual
  last_outcome    text,                 -- synced | partial | removal_blocked | failed
  last_counts     jsonb,                -- added, removed, failed, total, skippedLastOwner
  last_error_code text,                 -- kernel words: list_failed, page_limit, cursor_loop, timeout, member_failures, changed_during_sync, no_longer_eligible, lock_lost
  last_error      text,                 -- the extension's message, truncated to 500 chars, never a config value
  last_success_at timestamptz,
  consecutive_failures int NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, plugin)
);
-- org_scope policy through rls_admits(org_id); ENABLE and FORCE ROW LEVEL SECURITY in this file
```

- `DirectorySync.run` writes the row twice. At lock acquisition it upserts `running_since` and
  `last_started_at`. A reader says `running` while `running_since` is set and either younger than
  the lock TTL or the run's lock is still held in Redis, so a crashed run reads as not running once
  its lock lapses, and a long run that renews its lock still reads as running. At the end it writes
  the outcome in the transaction that writes the `org.directory.synced` audit row, only while the
  row's `last_started_at` is still this run's start: a run that lost its lock never overwrites a
  newer run's state. A run that loses its lock (the lease's
  signal aborts) during the listing or the removals stops, removes nobody further and records
  `partial` with `lock_lost`, not `list_failed`. A run that
  throws after the listing (a database error, the outcome write itself) records `partial` or
  `failed` with the redacted message in a separate transaction, then rethrows. The listing `catch`
  keeps its classified reason instead of only logging it. Silent skips (`not_configured`,
  `needs_config`, Ruling A28) write nothing. The page derives 未配置 from the config.
- `last_error` masks every value of the org's effective secret config and of the platform's
  running deployment config (an org copy runs without the platform's overridable secrets, but an
  extension may still echo one), numbers included, then truncates to 500 characters.
- People count: `count(*) FROM memberships WHERE org_id = $1 AND source = 'directory:<plugin>'`
  (live, no column). Next run: the next top of the hour (the scan's cron `0 * * * *`), shown as
  "约 14:00".
- Routes (DTOs via `createZodDto`, error codes registered):
  - `GET /api/v1/orgs/:orgId/extensions/:extension/directory`: `{ state }`, the org's state or
    null before the first recorded run (org admin; `@OrgAction("org.members.manage")` as for sync).
  - `GET /api/v1/admin/extensions/:name/directory/orgs?cursor=`: the platform rows (super admin;
    `asPlatform` with the `// org-filter: deployment-wide` marker): org, config source (follows /
    own copy since), people, last run, outcome, with an `attention=1` filter for the Extension tab's
    list. The 组织 tab draws it as columns of its paged `DataTable` (Pagination from 600 up, page and
    filters in the URL). An unknown extension is 404 `extension.not_found`; a cursor that is not
    a previous page's `next` is 400.
  - The manual sync stays the org route. The platform rows carry no 立即同步 (decision 2).
- Platform tool: two operations, `extensions.directory-status` and
  `extensions.platform-directory-status`, built from the route schemas (`check:platform-ops`, parity
  test). They carry no secret.
- Web: `directoryStateQuery(orgId, plugin)` with `live` freshness (it polls) while `state.running`
  is true, else normal. The 202 of 立即同步 invalidates it.

Channel counts on the platform tab need one more read:
`GET /api/v1/admin/extensions/:name/channel-connections/summary` (count, orgs, failing connections
with their org and last error), deployment-wide, plus its Platform operation. A failing connection
is one not switched off whose `last_error` is set: nothing writes the status `error`, a failing
connection stays `active` while the supervisor retries, and the error clears once it holds again.
An unknown extension is 404 `extension.not_found`. The web's `ChannelCard` still assumes
`status === "error"`; the web batch fixes it (Tasks 8 and 9). The org tab reuses
`channelsQuery(orgId)` filtered by platform. `/channels/new` accepts `?platform=<name>` to preselect
the platform (today only `agentId` / `returnTo`).

### 4. Sheet vs full page

Rule: **the full page shows every capability; a Sheet shows the one capability of the list it was
opened from, plus the status line and 打开扩展页.** Extension lists (Plugins, admin and org) keep
opening the page, as on main; there is no "summary Sheet" that repeats a subset of everything.

- 模型 › a model service: `ModelServiceSheet` keeps its role and becomes the 模型服务 capability
  section drawn as a Sheet (fields, org copies), which it nearly is already.
- 部署设置 › 登录方式: a login method row opens the **登录 Sheet**: the status line, the 登录 region
  (switch, unlinked accounts, trusted tenants), the 登录配置 region (the identity-source fields,
  仅平台), the callback URL, a footer save, and "Slack 还提供渠道和通讯录" with 打开扩展页 (to
  `…#capability-identity-source`). The order list stays visible beside it.
- 渠道 has no extension Sheet: a connection has its own detail page.

The Sheet draws the same section components as the page (one component per capability, rendered
`variant="sheet"` with `Subsection variant="divided"` regions; design spec §6.7), so the two cannot
drift apart again.

### 5. One section layout; where 扩展详情 goes

Every block of the tab is a `FormSection`. 扩展详情 becomes the last `FormSection`: title left, card
right at expanded, stacked at medium and compact by the template. It keeps the KeyValue (能力, 权限
with approval and the folded review, 来源, 扩展, 包摘要, 期望状态 when it differs). Replicas move
up into 运行状态: one line `副本 2 / 3 正常`. The replicas sit in a `Disclosure` (各副本状态) as an
`ItemList` (replica, state word, reason and heartbeat as its meta). A `DataTable` inside a padded
`FormSection` card is refused by `web-ui-box-in-box` (it needs a `flush` card, and this section also
holds fields), and two or three replicas need no columns. The Disclosure is **open by default only
when a replica failed, is pending, or runs another version**, and closed otherwise. The
failed-replica `Callout` lines of today fold into that list (reason in the meta, raw detail behind
its own `Disclosure`). 界面被平台省略 (`UiDropped`) and 客户端代码 stay at the end of
扩展详情.

Design spec change (§5.2 / §5.3): **a page or tab built from `FormSection`s draws its read-only
blocks as `FormSection`s too; it never mixes `FormSection` and `ContentSection`.** `ContentSection`
stays for read-only detail pages (§5.2 "Read-only sections"). This can become a jsdom guard next to
`findNestedBoxes` (`findMixedSections`), proven red first.

### 6. The general rule: tying a field to a capability

New config UI hint, `capability`, on top-level deployment fields:

```ts
clientId: platformOnly(ui(z.string().min(1).optional(), {
  label: { zh: "客户端 ID", en: "Client ID" },
  capability: "identity-source@1",
})),
directory: ui(SlackDirectory.partial().optional(), { label: …, capability: "directory@1" }),
apiUrl: platformOnly(ui(z.string().url().default(…), {
  label: …, capability: ["channel@1", "directory@1"],   // several → 共用设置, naming both
})),
```

- `ConfigUiHints.capability?: string | string[]` (extension point ids). It is serialized in `x-ui`
  like the other hints. `validateConfigUi` allows it only at the deployment level and only on the
  root's top-level properties. The defining package's checks (`capybara-plugin check`, the kernel at
  load) reject a point the extension does not `provide`. It changes no validation and no level.
- Grouping: a field with exactly one capability goes to that section; a field with several or none
  goes to 共用设置. An extension whose fields carry no hint at all keeps one section titled 配置
  (the generic fallback, so old packages still draw).
- Why not reuse `section`: sections are free-form ids for presentation inside a form. A capability
  id is checkable against `provides`, drives the kernel-owned blocks and the Sheet, and must not be
  confused with a visual grouping. `section` stays for grouping inside one capability's fields.
- Why not derive it: which entry reads which field is code, not data (Slack's `apiUrl` is read in
  `setup` and handed to two points). Deriving from the level (overridable = org-bound = directory)
  holds for Slack and Lark by accident, not in general (model providers are wholly overridable).
- Setup guides: a `plugin.json` `setupGuides[]` entry with `place: "extension-deployment"` may name
  `capability` (`slack-sign-in` → `identity-source@1`) and is drawn in that section's links instead
  of a section of its own. A `channel-connection` guide is linked from the 渠道 section implicitly.

SDK changes (`packages/plugin-sdk`): `ConfigUiHints.capability`, the validation in
`validateConfigUi`, a pure helper `fieldExtensionPoints(schema): Record<string, string[]>`, and the
`setupGuides[].capability` key in the package parser and JSON Schema. This is public API, so it
needs `pnpm gen:sdk-api` and a changeset bumping `@capybara-hq/plugin-sdk` (implementation work, not
this change). The plugin-tools check gains the `provides` cross-check. The plugins repository adds
the hints to slack and lark (and telegram's root, trivially). The `writing-extensions` skills (core
and plugins) document the hint.

Kernel: `GET /api/v1/admin/extensions/:name/config` and the org overrides view already return the
schema with `x-ui`, so they need no new field. The admin extension view (`admin-view.ts`) adds
`provides: string[]` (the manifest's points, in order) so the web orders sections without parsing
permission groups.

Every capability section is titled with the capability's name (渠道, 登录, 通讯录), as the plugin
card lists them (「渠道 · 登录 · 通讯录」); a status summary inside a section is a line, not a
heading **(maintainer, 2026-12-05)**.

### 7. The path from 登录方式

- A row of 部署设置 › 登录方式 opens the 登录 Sheet (§4) instead of navigating away. The Sheet's head
  link and 打开 Slack 扩展页 go to the full page with the `#capability-identity-source` anchor; the
  template scrolls the section into view.
- The 登录 section on the full page links back: "登录页上各登录方式的顺序在部署设置里调整 ·
  部署设置 › 登录方式" (`/admin/settings#login-methods`).
- Login method rows show their state for enabled ones too (已显示); the "others" list keeps 未开启 /
  待配置 / 未运行.

### 8. Saving one section while another is incomplete (maintainer, 2026-12-05)

Saves are per section (decision 1), so a save must not fail on a section it did not touch.

#### 8.1 The rule

- **Deployment config** (`PUT /api/v1/admin/extensions/:name/config`): a declared field that was
  already missing before the save (`invalid_type` with nothing at that input path, failing in the
  parse of the config as it was), on a path the save did not touch, is not an error. The save is
  stored and the extension stays pending configuration (`pending_config`, never set up) until that
  value is given, as with a problem in a read-only startup field. A save never makes a config that
  loads unloadable: a value missing only because of the save (half of an optional object) fails.
- **Org copy** (`PUT …/overrides`, `POST …/overrides/take`): the same rule. The first save creates
  the copy from the platform's non-secret values plus the values sent, its secrets empty (a platform
  secret never enters a copy, layering spec A §5.4). The rule is applied against the copy before
  the save (the stored copy, or that seed): a copy missing a required secret, or another section's
  value, is stored and the org is `needsConfig` until it is given; a copy that was valid stays
  valid.
- Never weakened: every issue on a path the save touches (an invalid value sent, a required value
  cleared), root issues (refinements, unknown keys) and issues on values present still fail with
  400 `extension.config_invalid`. A root with a pipe or a transform filters nothing (its issue
  paths may be output paths). One helper decides it for both levels (`withoutUntouchedMissing`,
  `extensions/config-issues.ts`).
- zod 4 skips an object's (or the root's) `.refine` / `.superRefine` while one of its fields has an
  issue: a refinement over an incomplete object is checked once the object is complete (by the save
  that completes it). Since a loaded config never becomes incomplete, this never lets an invalid
  value reach a running extension.
- Within one section the kernel does not enforce that the section is complete; the web form asks
  for its required values (8.3). The Platform tool still asks the person for every required secret
  the copy does not hold (`extensions.save-org-config`).

#### 8.2 Invariants

1. While an org's effective config is incomplete or invalid, the extension is `needsConfig` there
   and the kernel makes no org-bound call for that org: no tool, `ctx.ui` view or action, point
   resolution (web search, web fetch), hook (policy hooks deny) or directory sync (manual sync 409,
   scheduled sync skips the org). While the deployment config is incomplete the extension is not
   loaded at all. Proven by `org-bound-calls.http.test.ts`, whose incomplete org copy is now made
   through the API.
2. A platform secret never reaches an org: a copy's secrets start empty, the org views give `set`
   only, and issues carry paths and generated messages, never values
   (`org-overrides.http.test.ts`).

#### 8.3 The web

A failed save's issues on another section's fields are listed above the form with the field's
label and the section's title: a sent value can still produce them (a refinement over several
fields). Inside one section the form still asks for a required secret that is empty, so a save from
the section that draws it brings the key.

## What changes, by package

| Package | Change |
|---|---|
| `plugin-sdk` | `capability` hint + validation + `fieldExtensionPoints`; `setupGuides[].capability`; API report and changeset |
| `plugin-tools` | `check`: capability ids ⊆ `provides`, guide capability ⊆ `provides` |
| `kernel` | migration `directory_sync_state` (RLS); `DirectorySync` writes the state; two directory routes, the channel summary route, their Platform operations; `provides` in the admin extension view; error codes |
| `web` | `CAPABILITY_PANELS`; directory columns on the plugin's 组织 tab; `ExtensionCapabilitySection` (page and Sheet variants) replacing `ExtensionConfigSection` + `ExtensionDeploymentConfig` on the tabs; `ConfigForm` gains a `fields` filter (draw a subset of top-level keys); org copies per section; directory state UI; replicas into 运行状态; 扩展详情 as `FormSection`; 登录 Sheet on 部署设置; `/channels/new?platform=`; i18n zh / en |
| `design` | none required (§ gaps); spec §5.2 / §5.3 rule on one section kind per page, §6.7 extension Sheet regions updated to "the capability's regions" |
| plugins repo | slack, lark: `capability` hints, guide capability; telegram root |

## Design system gaps found by the prototype

- No inline "where it is used" link row: drawn as a muted `Text` plus a `Stack` of `TextLink`s.
  This is acceptable; a `LinkList` would only standardise the gap.
- `FormSection.description` is a string, so a section's own link cannot sit in the head; links go
  in the card. This is acceptable.
- The org copy choice is drawn as a plain `RadioGroup` inside a `Subsection`. Today's
  `OrgOverrideSection` uses its own buttons (take / reset); the implementation keeps its behaviour.
- The Sheet does not grow to content in screenshots (it scrolls); nothing to change.

- A `DataTable` may only sit in a `flush` `FormSection` (`web-ui-box-in-box`), so a section that
  holds fields and a table cannot exist. The prototype uses `ItemList`s (replicas, orgs needing
  attention) and moves the full org table to the 组织 tab. This is a real constraint, not a gap.

No new design component is needed.

## Alternatives considered

**A. Page structure.**
1. *Capability sections* (chosen): each section is complete (what, fields, where, state), and
   it scales to N points.
2. *Keep one config form with sub-headings per capability*: the smallest change, but state and
   "where used" still have no home, and the org copy stays global.
3. *Tabs per capability inside the Extension tab*: hides the other capabilities' failures and nests
   tabs in tabs (design spec forbids).

**B. Org copy placement.**
1. *In the capability section, merged with that capability's per-org state* (chosen).
2. *A separate 组织副本 section after all capabilities*: honest about "one copy" but repeats the
   problem the maintainer named.
3. *Split the copy per capability in the data model*: a real model change (unified config decision
   4). It is not needed for the reported problem and costs a migration of org configs.

**C. Directory state storage.**
1. *State table* (chosen): one indexed row per (org, plugin), RLS, cheap reads, keeps the
   error reason.
2. *Read the latest `org.directory.synced` audit row*: no schema, but the audit log is append-only
   history, not state. It lacks the error reason and running state, and paging it per org is a scan.
3. *Redis key per (org, plugin)*: loses state on flush and needs a TTL (multi-replica rule). It is
   not a record people act on.

**D. Sheet vs page.**
1. *Capability Sheet from capability lists, page from extension lists* (chosen).
2. *No Sheets at all, every entry links to the page anchor*: simplest. The order list on 部署设置
   loses context, and the model Sheet would go too.
3. *Sheet = full page*: two places to draw everything, the drift the maintainer saw.

**E. 扩展详情 placement.**
1. *Last `FormSection`, replicas moved into 运行状态, table open only on trouble* (chosen).
2. *Into `DetailPage.facts` at the top*: contradicts layout A ("controls first, facts below", org
   usability spec) and pushes the switch down.
3. *Merged into 运行状态 entirely*: one long first section that mixes operations with provenance.

**F. Field → capability binding.**
1. *`capability` hint* (chosen): checkable and explicit.
2. *Reserved `section` ids*: no new keyword, but overloads presentation and cannot be checked as
   strictly.
3. *Manifest map (`extension.capabilities: { "directory@1": ["directory"] }`)*: the same data away
   from the field; it drifts when fields are renamed.

## Decisions (maintainer, 2026-12-05)

The maintainer approved the direction (PR #1413) and took all five choices as recommended:

1. **Save per section.** Each capability section saves only its own field paths. Two saves of
   non-hot fields reload the extension twice; that cost is accepted.
2. **No directory sync from the platform page.** The super admin cannot start an org's directory
   sync from the platform rows. A sync adds and removes members (`org.members.manage`, human only),
   and the super admin need not be an org member. The row links to the org instead.
3. **登录方式 opens the 登录 Sheet.** Clicking a method on 部署设置 › 登录方式 opens the 登录 Sheet,
   which links to the page's 登录 section (`#capability-identity-source`). The login extensions
   spec §3 is revised in the same change: everything about one method still lives on its page, and
   the Sheet is that page's 登录 section drawn in place.
4. **The org tab shows one read-only 登录 line.** Org admins ask "can my members sign in with Slack",
   and a missing section would read as "no".
5. **Replica list default.** The list is closed when every replica is healthy and on one version,
   and open otherwise.

The three `/dev/ui` prototype pages (`pages/proto-extension-slack-page`, `-org`, `-sheet`;
`apps/web/src/dev/catalog/extension-capability-prototype.tsx`) were the reference for the
implementation and are deleted with it (branch `feat/extension-capability-web`).

## Rollout

Pre-0.1.0: change directly, no compatibility layer.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

Order: SDK hint and check (release), plugins
add hints (release), kernel state table and routes, web sections, then the 登录 Sheet. Until a
package carries hints, its page draws the generic 配置 section, so the web change does not wait on
the plugins.

## Test plan

- SDK: `validateConfigUi` accepts `capability` on top-level deployment fields, rejects it elsewhere
  and at other levels; `fieldExtensionPoints` unit tests; plugin-tools check red on a point not in
  `provides` (proven red first).
- Kernel integration: a failed listing writes `last_outcome = failed` with its code and message; a
  removal-blocked round writes `removal_blocked`; silent skips write nothing; the org route is
  org-scoped (two-org test: org B cannot read org A's row, RLS); the platform route pages; Platform
  parity.
- Web: jsdom tests of the grouping (one / several / no capability, no hints); org copies shown only
  in their section; the replica Disclosure's default; `findNestedBoxes` and the new mixed-section
  guard on the tab; the 登录 Sheet opens from a login method row and links to the anchor; three-width
  bilingual screenshots via the visual workflow.

## AGENTS.md rules touched

- **Config / Extensions**: §8 keeps both lines' wording ("invalid extension config never fails
  startup"; "an org whose effective config is invalid gets no call (`needsConfig`)") and relies on
  them: a section saved while another is incomplete leaves the extension pending configuration or
  the org `needsConfig`. The detail is in the writing-extensions skill.
- **Web UI**: adds that an extension's tabs are split by capability and that a page of
  `FormSection`s never mixes in `ContentSection` (with the jsdom guard). The DataTable paging rule
  applies to the directory columns on the plugin's 组织 tab. Admin-only gating of `/admin/plugins/**` is unchanged.
- **Migrations**: the new kernel table carries `org_id`, so it ships its `org_scope` policy through
  `rls_admits(org_id)` and enables and forces RLS in the same migration (`check:org-filter`, the
  schema drift test).
- **Multi-replica discipline**: the state row is written in `@Transactional()` work with the audit
  row. `running_since` is intent first and is never in-process state. The deployment-wide read uses
  `asPlatform` with its marker.
- **Platform tool**: each new route gets a Platform operation built from its schemas
  (`check:platform-ops`, parity test).
- **Public API reports**: the SDK hint and guide key change the SDK's public API (`pnpm gen:sdk-api`
  plus a changeset bumping `@capybara-hq/plugin-sdk`), in the implementation PR.
- **Extensions / Config**: no rule changes. Levels stay `platformOnly` or overridable on top-level
  keys, the org copy stays one copy, and the effective config per org-bound call is unchanged. The
  hint is presentation and never affects validation or levels.
- **How work is done**: this is the design doc for a cross-package change. A plan follows after
  review.
