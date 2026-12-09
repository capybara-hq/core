# One provider list for capability pages

Date: 2026-12-10. Status: draft for maintainer review. Issue:
[#1771](https://github.com/capybara-hq/core/issues/1771). Builds on the
[capability entry pages](2026-12-08-capability-entry-pages-design.md) (#1652), which put every
extension point on a page of its own; this design changes only how those pages draw their
providers, plus how the org file preview page is organised. No kernel route, table or contract
changes.

## 1. Problem

Every capability page lists the extensions that provide its point ("providers"). Today each
provider is an `ItemListItem` (spec §6.33 "Item rows"): a title line with the mark, the name, a
`Badge` with the state and the switch alone at the far right, then a body line under it with the
page's own details and actions. That row form is meant for things that hold fields; a provider
holds a state, a few facts and one or two actions, so each one becomes a tall block that is
neither a list nor a good use of the card. The pages also differ in their box: most draw a padded
`FormSection` with a card-inset `ItemList`, while the file preview and web tool pages of the org
draw a `flush` section with a flush list.

| Page | What it draws today (`apps/web/src/app/(app)/…`) | What is wrong |
|---|---|---|
| `/admin/capabilities` (模型 tab) | `ProvidersSection` (`admin/capabilities/ProviderControls.tsx`) for registered providers: icon, name, 可用 badge, switch; body line 组织各自配置 / 12 个模型, the link 模型与价格 and the 配置 button. Under it a second, `flush` section (`AdminModelServices`) of installed but unregistered services and marketplace candidates as plain rows. | A tall block per provider. The two sections of one tab use two row forms and two paddings. The state is said twice (badge and switch) while the useful facts sit on a second line. |
| `/admin/capabilities/web-tools` (网页搜索 / 网页读取) | The same `ProvidersSection`; body line 当前生效 and a ghost 设为默认 or 已设为默认 + 取消默认 (`[section]/view.tsx` `WebProviders`). | Same block. The platform default, a page-level choice, is scattered over the rows as buttons; the org page for the same points has a 默认提供方 select instead. |
| `/admin/capabilities/file-previews` | `ProvidersSection` with no details: one block, 文件预览 可用, switch. | Same block, nothing in it; and more space under the provider than above it (§5). |
| `/admin/capabilities/devices` (and channels, directory, context, local agents, trigger sources, `/admin/push`) | `PlatformProvidersView` → `ProvidersSection`; channels add a body line with the connection count. | Same block and the same uneven padding. |
| `/admin/storage` | One `ItemListItem`: name, `StatusMark` 已在响应请求的副本上注册, 打开配置 at the right, and a `KeyValue` body (扩展状态 已启用, 存储后端 尚未检查连通性). | A provider block with a fact table inside, for one row of facts. |
| `/capabilities/file-previews` (org) | `FilePreviewersSection`: one row per previewer (代码, 压缩包, 表格, 文档, PDF, SVG), each 来自 文件预览, with ↑ / ↓ and a switch (admins) or 已开启 / 已关闭 (members). | The page orders previewers that each take a different format, so the order means nothing to the reader (§4). |

## 2. The shared form: a provider list

One section card, one row per provider, every row the same line:

```
┌ 提供方 ──────────────────────────────────────────────────────────────────────────┐
│ [▣] OpenAI                                     不可用   [模型与价格] [配置]  (○ ) │
│     12 个模型 · 扩展已停止                                                        │
├──────────────────────────────────────────────────────────────────────────────────┤
│ [▣] DeepSeek                                            [模型与价格] [配置]  ( ●) │
│     组织各自配置                                                                  │
└──────────────────────────────────────────────────────────────────────────────────┘
```

Slots, left to right, all on the row's one line (the meta line under the name):

1. **Mark**: the plugin's icon on the 28 tile, else the initial (spec §6.17 "A plugin's icon as the
   mark"; what `ItemListRow.mark` draws today).
2. **Name and meta.** The name (`ink`) links to the provider's extension page (unchanged: "a
   provider row opens extension configuration", capability entry pages spec). Under it one `small`
   `muted` meta line of parts joined with 「 · 」: the facts the page knows about this provider
   (model count, connections, 默认, the formats it previews, the extension's state when it explains
   a problem). A part may carry `warn` or `fail` (连接失败, 扩展已停止). One line, ellipsis.
3. **State word** (`micro`, as the plain row's `status`): only what the switch cannot say. A row
   with a switch shows nothing while it is on and serving, and shows 不可用 (`warn`) when it is on
   but not effective, 待配置 (`warn`) when the extension needs config, 连接失败 (`fail`) when the
   model vendor's listing fails. A row without a switch (a member's read, storage) always shows its
   state (已开启 / 已关闭, 可用 / 不可用). The `Badge` goes: plain state is never a badge (spec §6.17,
   writing-web-ui "Type, figures and details").
4. **Actions**: at most two, dense (`control.dense`), a navigation as a `LinkButton`, an action as
   a default `Button` (never `primary`: the page head holds the screen's one primary). Passed as
   data (`{ label, href } | { label, onSelect, loading?, disabled? }`, with an accessible name that
   carries the provider), so the design can fold them on compact (§7).
5. **Switch**: last, always in the same column, so the switches of a page line up. Named
   「启用 <name>」 as today (`platformCapability.providerToggle`). A row that has no switch
   (storage, a member's read, a not-installed candidate) leaves the column empty only when another
   row of the same list has a switch, so the actions still line up.

The row is the plain row of §6.33 in its `flush` inset: at least `row.roomy` (44) high, padded
`space.2` `space.4`, slots `space.3` apart, centred on the row, rows split by `line-soft` running to
the card's edges. With the meta line a row is about 52 px, against about 90 px for today's blocks.
The list sits alone in a `flush` `FormSection` titled 提供方 (or the page's own title for the
section); a page's notices (a write that failed, an unavailable default) stay the `Callout` above
the section card (spec §6.19). Empty, the list shows its panel empty state with the existing
「去扩展」 action (`ItemList` `empty`).

### 2.1 Which component it builds on

| Candidate | Fit |
|---|---|
| `ObjectList` / `ObjectRow` (§6.17) | No. An `ObjectList` is a box on the page ground for object list pages (`ListPage variant="objects"`), 64 px rows with a 36 mark, one action plus a menu, no switch; it cannot stand in a `FormSection` (one box is enough) and capability pages are SettingsPages of FormSections. |
| `ItemListItem` (§6.33 item rows) | No: what the pages use today. It is for rows that hold fields or a review; a provider row has none, so the body becomes a second line of buttons. |
| `SwitchList` (§6.3) | Close in look (roomy rows with a switch in a flush card), but it has no mark, no link, no state word and no actions. |
| `ItemList` plain rows (§6.33 `rows`) | Yes: mark, linked title over one meta line, a status word and actions, in a flush card. Missing: the switch column, meta parts with a tone, and actions as data for compact. |

**Proposal: a design component `ProviderList`** (spec §6.33a, `packages/design/src/display/`),
drawn with the `ItemList` plain row's own markup and sizes (`cb-item-list` `data-inset="flush"`,
`cb-item-list-row`), so it adds no new look, only a fixed slot order:

```ts
ProviderList({ label, rows: ProviderRow[], empty? })
ProviderRow {
  id: string;
  mark: { text: string; image?: string | null };
  title: string;
  href?: string;
  meta?: (string | { text: string; tone: "warn" | "fail" })[];
  state?: { label: string; tone?: "warn" | "fail" | "accent" };
  actions?: ({ label: string; ariaLabel?: string } &
    ({ href: string } | { onSelect(): void; loading?: boolean; disabled?: boolean }))[]; // ≤ 2
  toggle?: { checked: boolean; label: string; disabled?: boolean; onChange(next: boolean): void };
}
```

In the web, `admin/capabilities/ProviderControls.tsx` `ProvidersSection` becomes
`components/capabilities/ProviderSection.tsx`: it keeps today's reads and policy mutation
(`setCapabilityProvider`, `platformCapabilityChangeKeys`), sorts as today (label, then id), builds
the default row (mark, name, link, state word, version, switch) and takes from the page only
`meta(provider)` and `actions(provider)` instead of today's free `details` node. The org pages
that list providers without a switch (web tools 提供方, context, trigger sources) use the same
`ProviderList` without `toggle`.

The alternative is to extend `ItemListRow` itself (a `toggle` slot, `meta` parts, data actions).
It touches every plain-row user (the org chooser, `AdminModelServices`, the admin agent detail),
so this design prefers the separate component; see open question 1.

## 3. Page by page

### 3.1 Models (`/admin/capabilities`, 模型 tab)

One section 模型服务 with one provider list. Rows in two groups of the same list, registered
providers first (with the switch), then what is not serving yet: installed services that are not
registered (启用 when the super admin disabled the extension, 配置) and marketplace candidates
(未安装, 安装). Today's second section (`AdminModelServices` `services`) folds in, so the tab is one
card. If the maintainer prefers the candidates apart, they stay a second section drawn with the same
`ProviderList` rows (open question 2).

| Slot | Registered provider | Installed, not serving | Marketplace candidate |
|---|---|---|---|
| Meta | `12 个模型` / 组织各自配置 / 连接失败 (`fail`) | `openai · v0.4.2` · 已停用 | `anthropic · v0.3.0` |
| State | per §2 rule 3 | 已停用 / 待配置 (`warn`) | 未安装 |
| Actions | 模型与价格 (`LinkButton` → `/admin/capabilities/models/<plugin>`), 配置 (opens `ModelServiceSheet`, only when `configurable`) | 启用, 配置 | 安装 |
| Switch | the provider policy | none | none |

```
模型   用途默认
──────────────────────────────────────────────────────────────────────────────────
模型服务
┌──────────────────────────────────────────────────────────────────────────────────┐
│ [A] Anthropic                                           [模型与价格] [配置]  ( ●) │
│     8 个模型                                                                      │
├──────────────────────────────────────────────────────────────────────────────────┤
│ [D] DeepSeek                                            [模型与价格] [配置]  ( ●) │
│     组织各自配置                                                                  │
├──────────────────────────────────────────────────────────────────────────────────┤
│ [O] OpenAI                                    连接失败  [模型与价格] [配置]  ( ●) │
│     无法列出模型                                                                  │
├──────────────────────────────────────────────────────────────────────────────────┤
│ [B] 百炼                                        未安装                    [安装]  │
│     bailian · v0.2.0                                                              │
└──────────────────────────────────────────────────────────────────────────────────┘
```

The 用途默认 tab is unchanged: it is a page of `PurposeEditor` sections with one ActionRow, not a
provider list.

### 3.2 Web tools (`/admin/capabilities/web-tools`, 网页搜索 / 网页读取)

Two sections per tab, the same shape the org page already has:

1. **默认提供方**: a `Select` with the eligible candidates and 「不设默认（仅一个可用时自动使用）」,
   saved on change (`setPlatformPointDefault`); the effective provider and its source as the prose
   line under it (当前生效：Jina, 平台默认 / 唯一可用); an unavailable stored default as today's warn
   `Callout` above the section with 清除默认.
2. **提供方**: the provider list. Meta: 默认 on the default's row, 当前生效 on the effective one
   (both when they coincide: 默认 · 当前生效). No row actions; 设为默认 and 取消默认 leave the rows.

```
网页搜索   网页读取
──────────────────────────────────────────────────────────────────────────────────
默认提供方
┌──────────────────────────────────────────────────────────────────────────────────┐
│ 当前生效：Jina（平台默认）                                                         │
│ 默认提供方  [ Jina                                                          ▾ ]   │
└──────────────────────────────────────────────────────────────────────────────────┘
提供方
┌──────────────────────────────────────────────────────────────────────────────────┐
│ [J] Jina 网页搜索                                                            ( ●) │
│     默认 · 当前生效                                                               │
├──────────────────────────────────────────────────────────────────────────────────┤
│ [B] 浏览器                                                    不可用         ( ●) │
│     扩展已停止                                                                    │
└──────────────────────────────────────────────────────────────────────────────────┘
```

Keeping 设为默认 on the rows instead (one dense action, the default row saying 默认 in its meta) is
the alternative; see open question 3.

### 3.3 File previews (`/admin/capabilities/file-previews`)

One provider list. Meta: the formats the extension's previewers take, by their titles (6 种格式：
代码、压缩包、表格、文档、PDF、SVG; read from the provider's previewers, which the org list already
carries as `title` per previewer; for the platform page a small read of the registered previewers
per extension is needed if no existing admin read has them, see §8). No actions.

```
提供方
┌──────────────────────────────────────────────────────────────────────────────────┐
│ [文] 文件预览                                                                ( ●) │
│     6 种格式：代码、压缩包、表格、文档、PDF、SVG                                     │
└──────────────────────────────────────────────────────────────────────────────────┘
```

### 3.4 Devices, channels, directory, context, local agents, trigger sources, push

`PlatformProvidersView` keeps its sections and gains the list. Default meta is the extension's
version (`v0.3.1`) plus its state when it explains 不可用 (扩展已停止, 待配置). Per page:

| Page | Meta | Actions |
|---|---|---|
| 设备 | 新建设备时可选 (or 新建设备时不可选 when off: existing devices stay, capability entry decision 4) | none |
| 渠道 | `12 个连接 · 3 个组织` (`channelSummaryQuery`, today's body line), its load failure as a `fail` part with the section's retry | none |
| 通讯录 | version; the per-org sync table stays its own section below | none |
| 上下文, 本机智能体, 触发源, 推送 | version | none |

```
提供方
┌──────────────────────────────────────────────────────────────────────────────────┐
│ [D] Docker 沙箱                                                              ( ●) │
│     v0.6.0 · 新建设备时可选                                                       │
├──────────────────────────────────────────────────────────────────────────────────┤
│ [E] E2B 沙箱                                                                 (○ ) │
│     v0.2.1 · 新建设备时不可选                                                     │
├──────────────────────────────────────────────────────────────────────────────────┤
│ [本] 本机设备                                                不可用          ( ●) │
│     v0.4.0 · 扩展已停止                                                           │
└──────────────────────────────────────────────────────────────────────────────────┘
```

登录方式 keeps `LoginMethodsSection` (its order and provisioning sheet are a different form);
moving its rows to the same list is a follow-up, not part of this change.

### 3.5 Storage (`/admin/storage`)

One row, no switch (the active store has no free toggle, capability entry decision 4). The
`KeyValue` body becomes the meta line; the `StatusMark` becomes the state word.

| Slot | Value |
|---|---|
| Meta | 扩展已启用 · 已在响应请求的副本上注册 · 尚未检查连通性 (each part from today's facts; 扩展状态 other than enabled in `warn`) |
| State | 可用, or 不可用 (`warn`) when the extension is not enabled |
| Actions | 打开配置 (`LinkButton`, `configurationHref`) |

```
存储后端
┌──────────────────────────────────────────────────────────────────────────────────┐
│ [S] S3 对象存储                                                 可用   [打开配置] │
│     扩展已启用 · 已在响应请求的副本上注册 · 尚未检查连通性                            │
└──────────────────────────────────────────────────────────────────────────────────┘
```

The page keeps `DetailPage` (writing-web-ui template table); the `storage.unavailable` and load
failure Callouts stay as they are. When a connectivity check exists (capability entry
"Expose redacted effective provider and health"), its result replaces 尚未检查连通性 in the meta.

## 4. The org file preview page

### 4.1 What the order controls today

Read in the kernel (`packages/kernel/src/files/previewers.ts`) and the web
(`apps/web/src/components/file-preview/FilePreviewBody.tsx`):

- An extension provides `file-preview@1` with several previewers; each declares what it takes
  (`accepts.mimeTypes` and / or `accepts.extensions`) and a `maxBytes`
  (`packages/plugin-sdk/src/file-preview.ts`, `previewerAccepts`). The official 文件预览 plugin
  declares six: 代码 (text and code MIME types and 47 extensions), 压缩包 (zip, jar), 表格 (xlsx, xlsm),
  文档 (docx), PDF, SVG; their formats do not overlap.
- `PreviewerRegistry.ordered` sorts the org's previewers by the saved `file_previewers.position`,
  then the unsaved ones in provider load order; `accepting` keeps those not disabled that take the
  file, in that order. Every list of previewers for a file (conversation, library, skill, share)
  comes out of it.
- The web shows the **first** of those as the file's preview and offers the rest in the panel's
  previewer switch (`previewers.length > 1`). The built-in previewer (bitmaps, text and code,
  Markdown, CSV / TSV) always comes **after** the extension previewers, except HTML, where the
  built-in wins. On a share page, which has no switch, a previewer that declines the share gives way
  to the next in the same order.
- The disabled flag drops a previewer from every file's list (its format then falls to the next
  previewer, the built-in, or the file card with Download).

So the order only decides something between previewers that take the **same file**. Between
previewers of different formats (all six of today's), any order gives the same result. The switch,
on the other hand, matters for every row.

### 4.2 Proposal: organised by format, order only where there is a choice

The web groups the org's previewers into **format groups**: two previewers are in one group when
their declared formats overlap (a shared extension, compared lower-case without the dot; or a
shared MIME type, where `image/*` overlaps every `image/…`), closed transitively. A pure
`formatGroups(items)` in `apps/web/src/lib/previewers.ts`, from the `accepts` the org read already
returns (`OrgFilePreviewer.accepts`, members included); no kernel or API change.

The page has one section, 文件格式, and one row per group, drawn with `ProviderList`:

- **A group of one previewer** (every row today): the previewer's title as the name, the mark of
  the plugin that brings it, meta 来自 <extension> · its formats (`.ts .py .json 等 47 种`), the
  switch for admins, the state word 已开启 / 已关闭 for members. No arrows.
- **A group of several**: the name is the titles joined (PDF / 文档查看器), meta 2 种预览方式 ·
  首选：<first enabled previewer's extension>, and one action: 调整顺序 (admins) or 查看顺序
  (members). It opens a `Sheet` with that group's previewers in order: rank, title, 来自 <extension>,
  ↑ / ↓ and the switch for admins (read-only state for members), and under them a muted line
  之后：内置预览 when the built-in also takes these formats. Each change saves at once, as today.

Saving keeps the one stored order (`PUT /orgs/:orgId/file-previewers`, the full list): moving a
previewer within its group swaps its position with its neighbour **in that group** in the full
list, so every other group's relative order is untouched (it means nothing anyway). The kernel's
order semantics, the table and the Platform operation stay as they are.

```
个性化 › 文件预览
文件格式
┌──────────────────────────────────────────────────────────────────────────────────┐
│ [文] 代码                                                                    ( ●) │
│     来自 文件预览 · .ts .tsx .py .json 等 47 种                                    │
├──────────────────────────────────────────────────────────────────────────────────┤
│ [文] 压缩包                                                                  ( ●) │
│     来自 文件预览 · .zip .jar                                                      │
├──────────────────────────────────────────────────────────────────────────────────┤
│ [文] 表格                                                                    (○ ) │
│     来自 文件预览 · .xlsx .xlsm                                                    │
├──────────────────────────────────────────────────────────────────────────────────┤
│ [P] PDF / 文档查看器                                              [调整顺序]       │
│     2 种预览方式 · 首选：文件预览                                                   │
└──────────────────────────────────────────────────────────────────────────────────┘

Sheet: PDF 的预览顺序 (文档查看器 / Office 预览 is a hypothetical second plugin)
  1  PDF          来自 文件预览       [↑] [↓]  ( ●)
  2  文档查看器    来自 Office 预览    [↑] [↓]  ( ●)
  （未启用的会跳过；都不可用时只提供下载）
```

The section description says what the page decides, for admins: 「每种格式由哪个扩展预览。关闭后
该格式改用内置预览或只提供下载。同一格式有多个预览方式时，可以决定先用哪个。」; for members the
read-only variant. Rows sort by name. A group whose previewers are all disabled shows 已关闭.

**Limits of the grouping.** It compares what previewers declare. A previewer that declares only
MIME types and another that declares only extensions for the same files (`application/pdf` vs
`pdf`) are not seen as overlapping. The official previewer declares both; open question 5 asks
whether `capybara-plugin check` should warn when a previewer declares only one kind.

## 5. The padding fix

What the CSS does today (`packages/design/src/styles/templates.css`, ItemList): an item row
(`data-shape="item"`) keeps the plain row's `min-height: row.roomy` (44) while it lays out as a
block (`display: block`), and in the card inset the first and last rows are padded `space.2` (8)
above and below. A row with no meta and no body (the file preview and device providers) is 8 + 24
(the head, `control.dense`) + 8 = 40 tall in content, so `min-height` adds 4 px **under** the head;
with the list's -8 px margin in the 16 px card padding that is 16 px above the head and 20 px under
it. That is the uneven padding on the file preview and devices pages.

1. The capability pages move to `ProviderList` rows in a `flush` section: plain rows centre their
   slots in the row (`align-items: center`), padded `space.2` `space.4`, so above and below are
   equal by construction.
2. Fix the item row itself for its other users: `.cb-item-list-row[data-shape="item"]` sets
   `min-height: 0` (its padding and head define its height), and the §6.33 size table gains a
   row that the fidelity test measures (`item-list-row | fields | min-height | 0`), with a
   Playwright check in `apps/web/visual/fidelity.spec.ts` that a one-line item row's space
   above and below its head are equal.

## 6. Loading, empty and failure

The section keeps today's states with the new row shape: loading is the section's `loading` with a
new provider-row skeleton (the mark tile, a 30% name bar over a 55% meta bar, a switch slot, in the
flush plain row's box), so nothing moves when the data lands; a failed read is the `Callout` with 重试 in the section (as
`ProviderReadState` now); empty is the list's panel empty state with 去扩展 / 去市场.

## 7. Compact (below 600) and touch

The design does all of it; pages pass the same props.

- Rows take the touch sizes of §6.33 "Touch" (52, 56 with the meta line, no divider), the switch
  stays at the right of the title line, the meta line wraps to two lines at most.
- Actions fold into the row's `more-horizontal` menu (更多操作) when there is a switch or more than
  one action, through `ClassForms` (compact form: the menu; wide form: dense buttons). A single
  action without a switch (storage 打开配置, 安装) stays a dense button.
- The state word moves under the name, before the meta parts, so the right edge keeps only the
  switch or the menu.

```
390 px
┌──────────────────────────────────────┐
│ [O] OpenAI                   ⋯  ( ●) │
│     连接失败 · 无法列出模型             │
├──────────────────────────────────────┤
│ [D] DeepSeek                 ⋯  ( ●) │
│     组织各自配置                      │
└──────────────────────────────────────┘
```

`findCompactViolations` and the size-matrix specs cover `ProviderList` through the pages that
already run in them; the design's own test renders it at compact.

## 8. API reads

No kernel change for the org page or the row form. One gap for §3.3: the platform file preview
row's formats need the registered previewers per extension. If no admin read carries them
(`GET /admin/capability-availability/file-preview` returns only `extension`, `enabled`,
`effective`), the row shows the version instead, and adding a `previewers: { id, title }[]` field
to that view is a separate small change through writing-kernel-api (open question 4). The model
counts, channel summaries, defaults and storage facts are all read already.

## 9. Spec and design package changes

- `docs/design/spec.md` §6.33a `ProviderList`: the slots of §2, the state-word rule, the compact
  form, the state list (`providers`, `providers-compact`, `providers-loading`) and its size table
  (row min-height `row.roomy`, padding `space.2` / `space.4`, mark 28, switch column); reference
  blocks in `docs/design/reference/src/item-list.html` (it is a form of the item list); §6.33 gains
  the item row min-height fix; §5.3 "Items" points provider sections at §6.33a.
- `packages/design`: `ProviderList` and its loading shape, exported; jsdom tests for the slot order,
  the state-word rule, the empty column alignment, the folded actions on compact and the switch's
  name; a `/dev/ui` catalog page with every state in light and dark; accepted through the compare
  flow (writing-web-ui "Adding a component or template") and added to `ACCEPTED`.
- Not forwarded to plugins (`plugin-client`'s design subset) in this change.

## 10. Tests and screenshots

- **Unit** (`apps/web/test`): `previewers.test.tsx` grows `formatGroups` cases (no overlap, shared
  extension, shared MIME, wildcard, transitive, disabled members) and the in-group reorder
  (`reorderInGroup` keeps the other groups' relative order; the PUT body is the full list);
  `platform-capability-pages.test.tsx`, `web-tools.test.tsx`, `models.test.tsx` and
  `org-capability-surfaces.test.tsx` assert the rows (name, meta parts, state word only when it says
  something, actions, switch name) instead of the badge and body lines, the web tools default select
  and its save, and that each page draws one section kind (`findMixedSections`) and no nested box
  (`findNestedBoxes`). The query-cache cases (first paint makes no read, loading then data, each
  mutation's invalidation) stay and are adapted.
- **Design** (`packages/design/test`): `ProviderList` states, keyboard order (link, actions, switch),
  aria (the switch's name carries the provider), compact folding; the item row height fix.
- **Visual**: baselines change for `responsive-platform-capability-{models,web-tools,channels,
  directory,login}`, `responsive-platform-{storage,push}`, `responsive-org-{file-previews,
  web-tools,capability-models}` and `responsive-member-file-previews` at 1440 / 768 / 390, dark and
  light, plus the new catalog states and the `item-list` fidelity rows. They are regenerated only by
  the `visual-update` workflow on the implementation PR; the PR attaches the diff images.

## 11. Open questions for the maintainer

1. **New component or a wider `ItemListRow`?** This design adds `ProviderList` (same markup and
   sizes as the plain row, fixed slots, data actions). The alternative is to give `ItemListRow` a
   `toggle` slot, toned `meta` parts and data actions, which changes its other users.
2. **Models: one list or two sections?** Fold installed-but-not-serving services and marketplace
   candidates into the one 模型服务 list (proposed), or keep a second section 可添加的模型服务 with
   the same rows?
3. **Platform web tool default: a select section or row actions?** Proposed: a 默认提供方 select
   section, the same as the org page. Alternative: keep 设为默认 as a row action and 默认 in the meta.
4. **Formats on the platform file preview row.** Add `previewers: { id, title }[]` to the platform
   capability view of `file-preview` (a small kernel read change), or show only the version there?
5. **Format grouping limits.** Is grouping by declared formats enough, or should
   `capybara-plugin check` warn when a previewer declares MIME types without extensions (or the
   reverse), so overlaps are visible? Should the kernel compute the groups instead (one rule for the
   web and the Platform tool), at the cost of an API change?
6. **The built-in previewer in the order.** It always comes after extension previewers (HTML
   aside). Show it only as the 之后：内置预览 line in a group's sheet (proposed), and should a
   single-previewer row say what happens when it is switched off (关闭后使用内置预览 / 关闭后只能下载)?
7. **State word for enabled rows.** Proposed: none while the switch is on and serving (the switch
   says it). Alternative: always 可用 / 已暂停 in `muted`, as the badge does today.
8. **登录方式.** Move `LoginMethodsSection` to the same list in this change, or leave it to a
   follow-up (proposed)?

## AGENTS.md rules touched

- **Web UI:** pages stay template + design components; the new row form is a design component
  (spec first, reference blocks, compare, `ACCEPTED`), `apps/web` writes no styles; one box (a
  `flush` section holding the list, the order in a `Sheet`, never a card in a card); one section
  kind per page or tab; reads stay `defineQuery`, writes `useAppMutation` with today's invalidation;
  `/capabilities/file-previews` stays readable by members and writable by org admins only, gated in
  the view as today; `/admin/**` stays super admin only.
- **Mobile and shells:** the compact form (folded actions, touch row sizes) lives in the design
  component through `ClassForms`, never in pages; no size-class branch in a page.
- **Language:** zh and en messages for every new string (格式, 调整顺序, 默认提供方, the meta
  parts); the zh UI keeps 平台 / 超级管理员 / 智能体.
- **Extensions and the catalog:** unchanged; provider switches keep writing the existing capability
  availability, the org preview order keeps its route and table.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
