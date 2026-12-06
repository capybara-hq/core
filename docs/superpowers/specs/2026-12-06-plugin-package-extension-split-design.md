# Plugin package and extension: two pages

Acceptance item #55. Tracking issue: core#1530. Refs #1509, #1510.

Status: approved by the maintainer on 2026-12-06 (core#1532, decisions below). Plan:
`docs/superpowers/plans/2026-12-06-plugin-package-extension-split.md`. The design PR added this
document and a `/dev/ui` prototype (`apps/web/src/dev/catalog/package-extension-prototype.tsx`, deleted in Wave F);
its 模型 view (`pages/proto-pkg-platform-models`) is not part of the approved design (decision 7).

## Intent

The maintainer's decision (2026-12-06): 「插件就是一个包，包就是展示包的详情。」

- A **plugin** is the install and distribution package. Its page shows only the package: its
  contents (the extension, skills, connector templates, agent templates), its versions and the
  upgrade, the permissions the revision declares and their approval, and its scope (which orgs,
  platform availability).
- An **extension** is the runnable component inside a package. It is configured on its own page:
  run state, replicas, the version it runs, deployment config by capability, org config and the
  org / platform switch.

The org usability design (2026-12-02) merged the standalone extension page into plugin detail as
an 扩展 tab (`?tab=extension`, in 2a6a35e30 of the component management spec). The maintainer
says that was a misunderstanding. This design splits it back out and, at the coordinator's
request, fixes one skeleton that every extension page follows, whatever plugin it comes from.

## Current state (origin/main at e0b6dada1)

- **Platform plugin page** `/admin/plugins/<itemId>` (`app/(app)/admin/plugins/[itemId]/view.tsx`):
  head (scope, disable, 更新到, ⋯ delete), the facts (description and a KeyValue of nine) above the
  tabs 组件 / 扩展 / 组织 / 版本. The 扩展 tab exists only for the extension's canonical plugin and
  renders `PlatformExtensionTab`: 运行状态 (switch, state, replicas, version, 升级, 卸载, 清空配置),
  权限确认 while an approval waits, one section per capability, 共用设置, the setup guides, 扩展详情.
  The 组织 tab adds each org's directory sync columns when the extension provides `directory@1`.
- **Platform extension page** `/admin/plugins/extensions/<name>` already exists and renders the
  same `PlatformExtensionTab` without tabs, but only for a deployment extension (no canonical
  plugin, or shipped by several). For an extension with a canonical plugin it forwards to
  `?tab=extension`.
- **Org plugin page** `/plugins/<itemId>`: tabs 概览 (the bundle switch, facts, installs,
  connectors, components, contents) and 扩展 (`OrgExtensionTab`: the switch, capability sections
  with the org's copies, facts). Org admins only; members read the list but not the detail (#54
  follow-up).
- **Org extension page** `/plugins/extensions/<name>`: the same `OrgExtensionTab` for deployment
  extensions; forwards nothing, but `extensionHref` never links to it for a canonical extension.
- **Links into the extension:** `lib/plugin-surface.ts` has `adminExtensionHref` /
  `extensionHref` (to the tab when canonical) and `adminDeploymentExtensionHref` /
  `deploymentExtensionHref` (the page, which forwards). Callers: 模型 (`ModelServiceSheet`,
  `OrgModelProviders`, `settings/models/[plugin]`), 部署设置 › 登录方式 (`LoginMethodSheet`), 渠道
  (`channels/new`), the admin overview's attention list, the admin inbox, the permission inventory,
  the import result, the plugin list status links (`PluginStatus`), the install wizard.
- **Why the extension pages look different** (coordinator, checked on main): sections are generic
  (`lib/capability-sections.ts` groups fields by their `capability` UI hint and the manifest's
  points; `CAPABILITY_PANELS` adds kernel panels for `channel`, `identity-source` and `directory`
  only), but the template's column rule (spec §5.3 "Columns by count") stacks a page of one or two
  `FormSection`s and puts the head beside the card from three. The OpenAPI connector (2 sections)
  reads as one column, Jina (3) and Slack (7) as two. The names differ too: the platform tab says
  共用设置 where the org tab says 配置 for the same fields (#1510), and guides sit in their own
  section even when they belong to one capability (#1509).

## Proposal

### 1. Information architecture

Two objects, two pages, each linking to the other.

| | Package page (plugin) | Extension page |
|---|---|---|
| Platform route | `/admin/plugins/<itemId>` | `/admin/plugins/extensions/<name>` |
| Org route | `/plugins/<itemId>` | `/plugins/extensions/<name>` |
| What it is | what was imported / installed | what runs |
| Platform tabs | 组件 · 权限 · 版本 · 范围 | none: one column of sections (§3) |
| Org tabs | 概览 · 组件 · 权限 (admin) · 版本 (own uploads) | none |
| Head actions (platform) | 设置范围, 停用插件 / 启用, 更新到 vX (primary), ⋯ 删除 | ⋯ 清空配置, 卸载扩展 |
| Head actions (org) | ⋯ 删除 (own upload only) | none |

**Platform package page** keeps its head and the facts block above the tabs (description, 包,
来源, 发布者, 所有者, 可用范围 · N 个组织在用, 权限 · N 项 (· 待确认 when a revision waits), 许可证):

- **组件** (default): the contents of the version the platform runs (`PluginContents`, unchanged)
  with one change: the extension row shows its state (运行中 / 已停用 / `2 / 3 副本正常`, the
  capabilities) and links to the extension page (row link and 打开扩展页).
- **权限** (new tab): 运行位置 (the realms, isolated or full access, of the platform's version), 声明
  的权限 (the platform version's declared permissions, the same grouping as the confirm page: tiers
  that need attention open, 常规 / 信息 folded), then 各版本的批准: one row per revision with its
  grant state (待确认 with 确认权限 → the confirm page, 已批准 with when and by whom and "平台正在运行",
  部分撤销, 已撤销, 已退役).
- **版本**: the versions table (as today) with a 状态 column (平台当前, 已导入 · 可更新) and a 权限变化
  column (新增 N 项), its row menu 更新到 / 回退到; the head's 更新到 is the one upgrade.
- **范围** (was 组织): the scope sentence and the orgs it names or all orgs with whether each
  turned the plugin on. The per-org directory sync columns leave this tab (they are extension
  runtime state) for the extension page (§3).

**Org package page** (`/plugins/<itemId>`):

- **概览**: 插件状态 (the bundle switch for admins with its existing review and uninstall flows; a
  read-only state for members) with a link to the extension page, then 详情 (publisher, owner,
  status, setup, the version the platform manages), this org's installs and connectors. All
  `FormSection`s (one section kind per tab).
- **组件**: the package contents with each component's state in this org; the extension row links
  to the org extension page.
- **权限** (org admins): 运行位置, the declared permissions read-only, the approval the platform gave
  (the existing full-access disclosure, approved revision and audit history). Members do not get
  this tab: the kernel's member projection of `org.extensions.read` already leaves `permissions`
  out.
- **版本**: only for the org's own upload (the org uploads its versions); a platform plugin's
  version is the platform's.

**Extension page** (both levels): §3 is its skeleton. Its head: path
`平台 / 插件 / <package> / 扩展` (org: `<org> / 个性化 / 插件 / <package> / 扩展`), the extension's
name and mark, a `扩展` badge, and the description 「插件包 <package> 中的扩展」. A deployment extension
(no canonical package) keeps `平台 / 插件 / <name>` and its 来源 fact names the packages shipping it.

**Members** (org, per #54 §4.2): both org pages open read-only. The package page shows 概览 and 组件
(states, no switches); the extension page shows the extension's state, its capabilities and what a
member can do there (渠道: their own connections and 接入我的智能体 while `channels.memberConnect` is
on), no config, no secrets, no permissions, no switches. This closes the #54 follow-up
"`/plugins/<name>` for members".

### 2. Version and upgrade live on the package

A version is a package property: one upgrade replaces the extension, skills and templates
together, and the permission consent is bound to the package revision. So:

- 更新到 / 回退到 stay on the package page only (head and 版本 row menu), through the existing
  wizard and the platform update preview.
- The extension page's 升级 button goes away. 运行状态 shows 版本 (what the replicas run), each
  replica's version in the replica list when it differs (unchanged), 插件包 (a link), and when the
  package has a newer imported or marketplace version a line 「插件包有新版本 vX：在插件包里更新」
  linking to the package's 版本 tab. A caption says the version follows the package.

### 3. One extension page skeleton

Every extension page, platform and org, draws the same ordered list of `FormSection`s. A section
with nothing to show is left out; the order never changes.

1. **运行状态** (platform) / **扩展状态** (org): the switch, the lines that explain a lock or block, a
   KeyValue (状态, 副本 `2 / 3 正常`, 版本, 运行方式 隔离进程 / 内核进程（完全访问）, 插件包), the replicas
   `Disclosure`, the "follows the package" caption. A revision waiting for consent puts its `warn`
   Callout first in this section (permission confirm option A §3, unchanged): 「vX 需要确认…确认前继续
   运行已批准的 vY。」 with 确认权限.
2. **One section per provided capability**, in the manifest's `provides` order, when the point has
   a kernel panel, fields hinted to it alone, or a setup guide naming it. Inside, in this order:
   the kernel panel, the fields with their save, the guides of that capability (#1509), the
   "where it is used" links.
3. **配置**: every other field (hinted to several points, to none, or to a point the extension
   does not provide). One name on both levels: the old 共用设置 is gone (#1510). Its description names
   the capabilities that read the fields, or 「这个扩展的设置。」 when it provides no point.
4. **接入指南**: the setup guides that name no provided capability.
5. **扩展详情**: 能力 (or 「无扩展点（仅配置）」), 权限 (「运行在 vX 的授权下」 and a link to the package's
   权限 tab; admins only), 来源, 扩展 id, 包摘要, the database login, 未生效的界面, client code.

The deployment extension page without a canonical package also draws 各组织的同步 after 通讯录 (as
today). With a canonical package that list moves here too, as the flush section after 通讯录, since
the package's 范围 tab no longer carries runtime state.

**What each section is generated from.** Neither the kernel nor the web branches on a plugin or
extension name; a third-party or enterprise extension of an existing point, or one with no point
and only a config schema, gets the same page.

| Section | Generated from | Owner of the data |
|---|---|---|
| 运行状态 / 扩展状态 | the install record (desired state, locks, `enableBlocked`, conflict), replica statuses, the running revision and its realm, the permission inventory entry | kernel: `GET /api/v1/admin/extensions` (org: `/orgs/:id/extensions`) |
| Capability section: present? | manifest `provides` ∩ (`PANEL_POINTS` ∪ points named by exactly one field's `x-ui.capability` ∪ points named by a guide's `capability`) | manifest + config schema + guides |
| Capability section: title, description | the point registry (`channel` → 渠道, `model-provider` → 模型服务 …; an unknown point shows its id) | web, keyed by point, never by plugin |
| Capability section: panel | `CAPABILITY_PANELS[point]`: kernel-owned state (connections, login visibility, directory runs) | kernel views per point |
| Capability section: fields | the deployment schema's top-level fields whose hint names only this point; no hints at all and one point: every field | config schema (`x-ui.capability`) |
| Capability section: guides | setup guides with `capability` = this point (#1509) | `plugin.json` guides, rendered by the kernel |
| 配置 | every other field | config schema |
| 接入指南 | setup guides without a provided `capability` | `plugin.json` guides |
| 扩展详情 | manifest (`provides`, name), the revision grant, the source, the package digest, DB login, `uiDropped`, client build | kernel |

Examples (prototype `?ext=`): Slack → 运行状态 · 渠道 · 登录 (its fields and the Sign in guide) · 通讯录 ·
配置 · 接入指南 · 扩展详情; Jina (`web-search@1`, `web-fetch@1`, unhinted fields) → 运行状态 · 配置 · 接入
指南 · 扩展详情; OpenAI (one point, unhinted) → 运行状态 · 模型服务 · 扩展详情; OpenAPI connector (one
point, no fields) → 运行状态 · 扩展详情; a third-party extension with no point and two fields → 运行状态 ·
配置 · 扩展详情.

**Layout by section count (unchanged template rule).** The extension page is a `DetailPage` and
follows the template's standing rule: fewer than three `FormSection`s stack, three or more go two
columns (each section's title beside its card). Extensions of the same kind look alike because
their sections come from the same generic derivation (§3), not from a one-column override.
(2026-12-06: the maintainer restated this rule; the earlier "DetailPage stacks at every count"
recommendation, shipped in core#1540, was reverted.)

- Design package: `section-layout.ts` returns `stacked` for `data-template="DetailPage"`, the
  `templates.css` rule excludes it, spec §5.3 records the exception next to SettingsPage's, the
  reference block and the visual baselines of the affected detail pages are re-rendered by the
  `visual-update` workflow.
- Affected pages: every DetailPage tab with three or more `FormSection`s (the extension pages,
  the model provider page `admin/models/[plugin]`, devices, the agent pages; the plan lists them
  from a render of every route).
- Rejected alternatives: always two columns (needs three sections; a no-point extension without
  guides has two); a page prop `columns` (the spec forbids a page choosing columns); a dedicated
  `ExtensionPage` template (a whole template for one rule).

The prototype draws its sections with `layout="stacked"` as the stand-in for this template rule.

### 4. Permissions: declared vs granted

Aligned with the permission model (2026-12-04) and confirm page (option A, 2026-12-05) specs:

- **Declared permissions belong to the package revision.** They are read from the revision's
  manifest and shown on the package page's 权限 tab (and as 权限变化 in 版本). The org's 权限 tab shows
  the same read-only.
- **Grants are per revision too** (`extension_revision_grants`, key plugin, version, sha512,
  generation). The package's 权限 tab lists each revision's grant state; consent stays on the one
  confirm page (`/admin/plugins/extensions/<name>/permissions`, `extensionPermissionConfirmHref`)
  and in the import / update wizard. Nothing else gives consent.
- **The extension page shows what the running process is allowed to do now**: 运行方式 (isolated or
  full access), the pending-revision Callout that says the approved revision keeps running, and in
  扩展详情 「运行在 vX 的授权下」 with a link to the package's 权限 tab. It shows no permission list of
  its own.
- Entry points that today open the 扩展 tab to confirm (the 待确认 page, inventory, inbox) go
  straight to the confirm page or the package's 权限 tab; the extension page's Callout keeps its
  确认权限 action.

### 5. Entry points

| From | Today | Proposed |
|---|---|---|
| Package 组件 › extension row | Extension tab | extension page |
| Package list status links (已停用, 待配置) | `?tab=extension` | extension page |
| 模型 pages (`admin/models`, `ModelServiceSheet`, `settings/models/[plugin]`, `OrgModelProviders`) | page or Extension tab | **no change to these files** (decision 7); their links go through the shared helpers, which now return the extension page |
| 部署设置 › 登录方式 › 登录 Sheet | tab `#capability-identity-source` | no change to `LoginMethodSheet` or the settings page; `adminExtensionHref` now returns the extension page, anchor kept |
| 渠道 › 接入渠道 with no channel extension on, a connection's extension link | Extension tab | org extension page (`#capability-channel`) |
| 通讯录 (org directory state) | Extension tab | org extension page `#capability-directory` |
| 设备 (device providers), object store, web search | Extension tab or page | extension page |
| Admin overview attention, admin inbox, import result, DB login | page, forwarding | extension page |
| 待确认 / inventory | Extension tab | confirm page (actionable) or package 权限 tab |

The capability Sheets (模型服务, 登录) stay as they are (multi-capability spec §4): one capability's
section plus 打开扩展页. No entry needs a page edit of its own: every caller builds its link with
`adminExtensionHref` / `extensionHref` / the deployment helpers, or opens the page that stops
forwarding, so changing `lib/plugin-surface.ts` moves them all. The pages that change are the four
plugin and extension pages and the plugin list's status links (`PluginStatus`, which builds
`?tab=extension` itself).

### 6. Routes

Data locations and HTTP routes do not change.

- `/admin/plugins/extensions/<name>` and `/plugins/extensions/<name>` become the extension pages
  for every extension; the forward to `?tab=extension` goes away.
- `/admin/plugins/<itemId>?tab=extension` and `/plugins/<itemId>?tab=extension` redirect (client
  `router.replace`, query and hash kept, as the page forward does today) to the extension page of
  the package's extension; the tab is gone from both pages. Cheap, so kept for old links,
  bookmarks and inbox items.
- `?tab=orgs` reads as `?tab=scope` (the parser falls back), new `?tab=permissions`.
- `lib/plugin-surface.ts`: `adminExtensionHref` / `extensionHref` always return the extension
  page; `EXTENSION_TAB`, `PluginDetailTab`'s extension case and the canonical branch go;
  `adminDeploymentExtensionHref` / `deploymentExtensionHref` fold into them.
- The route table (`lib/query/routes.ts`) prefetches the extension's reads for the extension page
  route instead of `?tab=extension`; the member gates of #54 open both org detail routes.

### 7. Kernel and API

No kernel change is needed for the split, and no migration:

- The extension page reads what the deployment extension page reads today
  (`adminExtensionsQuery` with `canonicalItemId`, `sourceItemIds`, version, replicas, `provides`,
  permissions state; `extensionConfigQuery`; the permission inventory), plus the catalog list it
  already caches for the package name and the newer-version hint.
- The package page's 权限 tab reads the declared permissions from the catalog detail
  (`declaredPermissions(manifest)`, as the facts do today) and the grant states from the
  permission inventory (`/admin/plugins/inventory`'s query).
- Members: `GET /orgs/:id/extensions` already serves a member projection without `permissions`;
  `GET /orgs/:id/catalog/:itemId` is `catalog.read` (member).

Two small kernel changes come from the issues this design settles, not from the split:

- **#1509:** carry `capability: string | null` on each rendered setup guide
  (`RenderedSetupGuide` in `extensions/plugin-guides.ts`), copied from the manifest guide
  (`PluginSetupGuide.capability`, in the SDK since 0.1.0-rc.105, so no SDK change), served by
  `GET /api/v1/admin/extensions/:name/guides` and its Platform operation, and mirrored in the web's
  `lib/setup-guides.ts`. Null: the guide stays in 接入指南. `extension-deployment` guides are platform
  only; the org extension page draws no deployment guides, so the org views need no field.
- **#1510:** nothing. With one name (配置) for every field outside a single-capability section on
  both levels, the org page no longer needs to know whether the platform schema carries hints;
  the proposed `hinted` flag is not needed.

## Alternatives considered

- **Keep the 扩展 tab and add deep links.** Rejected by the maintainer: the package page would keep
  showing runtime state and config.
- **Extension page tabs (配置 / 组织 / 详情).** Rejected: the multi-capability design chose one
  column with section anchors, and the Sheets link to those anchors; tabs would hide sections that
  need attention.
- **Upgrade on the extension page too.** Rejected: one version moves the whole package and its
  consent; two places would invite an "upgrade the extension only" reading that does not exist.
- **Declared permissions on the extension page.** Rejected: they belong to the revision, not to
  the running process; the extension page shows the grant it runs under and links there.

- **Package tab name 组织.** Rejected (decision 1): the tab shows the scope only once per-org
  runtime state moves to the extension page.
- **Exempt only the extension page from "Columns by count".** Rejected (decision 2): it needs a
  page-level choice; the rule is per template.
- **卸载扩展 and 清空配置 in 运行状态.** Rejected (decision 3): destructive page-level actions go in
  the head's ⋯ menu.
- **A 权限 tab for members.** Rejected (decision 4).
- **A read-only org 版本 tab for platform plugins.** Rejected (decision 5).
- **One status title on both levels.** Rejected (decision 6).
- **A changed entry from 模型 (the prototype's Sheet → 打开扩展页 flow, or any edit of the models
  pages).** Rejected (decision 7): the models pages stay as they are.

## Decisions (maintainer, 2026-12-06)

The maintainer reviewed the prototype and took the recommendation on every open question:

1. The package tab is **范围**.
2. ~~Every DetailPage stacks its `FormSection`s at every count~~ (withdrawn 2026-12-06: the
   template keeps "fewer than three stack, three or more two columns", §3).
3. **卸载扩展 and 清空配置** are in the extension page head's **⋯ menu**; 卸载 stays disabled with its
   reason while the extension runs.
4. Members get **no 权限 tab** on the package page.
5. The org package page has **no read-only 版本 tab** for platform plugins (only own uploads).
6. **运行状态** (platform) and **扩展状态** (org) keep their two titles.
7. 「模型这个不用调整吧，现状就 ok」: **no change to the models pages**. The extension page is reached
   from the package's 组件 row and the other entries of §5 through the shared helpers; no other
   entry needs a page edit either (§5).

Decision log:

- 2026-12-06: design merged (core#1532, d8dc06893); decisions 1–7 as above. The full-width tab row
  inside section-nav layouts is a separate generic fix (core#1533), outside this design.
- 2026-12-06 (maintainer, after the plan core#1535): decision 7 is about the models pages' content
  and entries, not the template's layout rule. A models detail page (`/admin/models/<plugin>`,
  `/settings/models/<plugin>`) keeps the template's layout rule.
- 2026-12-06 (maintainer): the layout rule was never meant to change: fewer than three sections
  stack, three or more go two columns. The "DetailPage stacks at every count" change (core#1540,
  wave D) is reverted; the device page and other detail pages are two columns again.

## Rollout

1. core#1532: the spec and the `/dev/ui` prototype (`pages/proto-pkg-*`, no visual spec).
2. The plan `docs/superpowers/plans/2026-12-06-plugin-package-extension-split.md`, after
   core#1533 (it touches the `/plugins` pages) merges.
3. Implementation in the plan's waves: K (the guide `capability` field), D (DetailPage stacks; reverted 2026-12-06),
   W-platform, W-org, then hrefs, redirects and wording. The last web wave removes the prototype.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

## Test plan

- Prototype: rendered with headless Chromium at 1280, 720 and 390 for the super admin, org admin
  and member views, and five extensions (Slack, Jina, OpenAI,
  OpenAPI, a no-point extension).
- Implementation: jsdom for the redirect of `?tab=extension` on both levels, the hrefs, the
  skeleton order from fixtures (no name branches: a fixture extension with a made-up name and
  point gets the generic sections), guides placed by `capability`, one section name, member
  read-only views; route-table prefetch tests; kernel integration for the guide field; visual
  baselines for the extension and package pages at three widths.

## AGENTS.md rules touched

- **Web UI:** no AGENTS.md wording changes (`/plugins/**` readable by members and managed by org
  admins, `/admin/plugins/**` super admin only, stay). The writing-web-ui skill's "the Extension tab
  holds an extension's deployment state, permissions and config" becomes "the extension page
  (`/admin/plugins/extensions/<name>`) holds its run state and config; the plugin page holds the
  package (contents, declared permissions, versions, scope)". writing-kernel-api's `catalog*` row,
  writing-extensions and writing-extension-ui mention the Extension tab and get the same edit. The
  component management spec's line "Its Extension tab holds deployment status, permissions and
  config" is superseded by this design.
- **Mobile and shells:** the size-class adaptation stays in the template (design spec §5.3), never a
  page branch.
- **Extensions:** "an org call carries its effective config" is unchanged; the org extension page
  edits the same org config.
- **Plugins and the catalog:** "the review binds the revision grant" is unchanged; consent stays
  on the confirm page and the import / update wizard.
- **How work is done:** this is the design doc; a plan follows before code.
