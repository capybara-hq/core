# writing-web-ui: Templates, Web Order, Conversation Page, and Setup Guides

Part of [SKILL.md](../SKILL.md).

## Choosing a template (spec §5)

| Page | Template | Notes |
|---|---|---|
| Agent summary, admin overview | `OverviewPage` | Single (the workspace has no home page: the new conversation at `/` is the home; `/chat` redirects permanently to `/` with its query, maintainer decision 2026-11-07) |
| Agents / knowledge bases / extensions / members lists | `ListPage` | Rail (optional facet filters) + one `DataTable` |
| Agent / knowledge base / extension detail | `DetailPage` | Content + Inspector, with PageTabs |
| Create / edit an object | `FormPage` | Centered, grouped by `FormSection`, always has an ActionRow |
| Org / environment / security settings | `SettingsPage` | Secondary nav + Centered, ActionRow when there are changes |
| Human approval, alert handling | `InboxPage` | Rail + Content (+ Inspector) |
| The conversation page (`/` for a new one, `/chat/<id>`) | `ConversationPage` | Title bar + thread + composer, with the properties panel or one right panel (spec §5.4) (it replaced `PlaygroundPage`); a new conversation (`/`) passes `newConversation` with `Greeting` and `AgentRow`, and the composer has no agent picker and takes the agent's `QuickActions` (a `zap` menu after ＋) |
| Single run detail | `TracePage` | Span waterfall + detail |
| First-time setup of a model / connector / extension | `WizardPage` | Centered + step bar, previous / next |
| Login, initialization, accept invitation | `AuthPage` | No Shell |
| 404 / 403 / under maintenance | `StatusPage` | Single, centered |
| New org, empty environment | `OnboardingPage` | Single, centered checklist |
| The workspace while the org has no model or no agent | `SetupPage` | The shell's geometry with the setup sidebar (`context.kind: "setup"`: 开始之前 and the steps as navigation) + content area; the page brings its own template; drawn by `AppFrame` (`components/shell/setup.tsx`), never by a page (web-order spec §3.8, web-SSR spec §4) |

### The web order: contexts and frames (spec `docs/superpowers/specs/2026-10-31-web-order-design.md`)

The sidebar has workspace, admin and setup contexts. The workspace starts at 新会话 and offers 智能体, 自动化 and one 个性化 entry. Its secondary menu lists 市场、插件、扩展、技能、连接器, then the allowed capability sections. Guests land on Connectors. The admin console (`/admin/**`) has four groups in `components/admin-nav.ts`: 运营 (概览、收件箱、审计日志), 账号与组织 (账号、组织), 功能 (市场、插件、扩展、智能体、技能、连接器、能力, then extension pages), and 设置 (主题、推送、存储、用量、部署设置). 能力 uses section navigation under `/admin/capabilities`. Personal settings are under `/account/*` and organization settings under `/settings/*`. The page head uses `PageHeader` with a required `path` and `title`.

| Frame | Template | Use |
|---|---|---|
| Object list | `ListPage` with `variant="objects"`: `ObjectRow` children inside one `ObjectList` (mark, name + chips, description, mono meta, state, one action, row menu) | Things a person picks and opens: agents, skills, connectors, evals, admin catalog (the platform 插件 surface is a record list; the org 市场, 插件 and 扩展 are card lists, #1766) |
| Card list | `ListPage` with `variant="cards"`: `ObjectCard` children in one `CardGrid` on the page ground (avatar or icon, name as the one stretched link, two-line description, meta line, one dense primary, ⋯; roving focus by row; spec §6.34) | Things a person picks by look and starts from: the workspace 智能体 page's 智能体 / 模板 tabs, the admin 智能体 / 模板 tab's template list (ruling P4-15), the org 渠道 page (maintainer decision 2026-11-08: plugin icon, name, platform, agent · unbound mode, state) and, with the same `ChannelCard`, the agent page's 渠道 section (a `CardGrid` under its own heading on the SettingsPage ground, no section card) |
| Record list | `ListPage` with `variant="records"` (default): a `DataTable` | Tabular records: members, accounts, orgs, trajectories |
| Detail / form | `DetailPage` (Content + Inspector, `PageTabs`) / `FormPage` / `WizardPage` | One object; create or edit; multi-step setup |
| Settings | `SettingsPage` with the grouped secondary nav | Org settings, personal settings, deployment settings |

- `ListPage` takes `listLabel` (the list's accessible name), `callout` (the list's `Callout`, drawn by the template under the tab row as the body's first block) and `empty` (an `EmptyState`, drawn instead of the rows: loading failed, nothing yet, no match). Use these instead of drawing your own notices; an object list is a `ul` (role `list` / `listitem`), not a table.
- **Notices on a page with tabs** (spec §4.2, #1769): the tab row never moves between tabs. A notice of one tab stands under the tab row, at the top of that tab's panel (ListPage `callout`; on a DetailPage or SettingsPage the tab content's first block); only a notice about the whole page, the same on every tab, goes in `header.notice`, above the tabs. Never repeat in a notice what the list already shows (a row's state).
- A failure whose cause is raw system text (a kernel message, a network error) is an `ErrorDetail`: one sentence in the reader's language mapped from the error, the raw text behind its 「原始错误」 toggle; never the raw English inline. A button that navigates is a `LinkButton` (a link drawn as the button), never a bare text link among buttons. Inside a form card a way to another page is a `TextLink` under the field, never a `LinkButton` on its own line (a full-width button reads as the submit; spec §5.3); a section that would hold only such a link is left out.
- Create forms and dialogs (spec §5.3, §6.7): a new object's page is `FormPage create` (focus on the first field, no 「没有未保存的修改」), and its primary is `disabled` until the form is valid; a dialog that asks for input starts on its first field by itself. When the prerequisite is missing (no channel extension for 新建渠道) draw only the `EmptyState` with the next step, never the form. A dialog that can only explain (退出组织 as the only owner) is not `danger`: one 「知道了」; a dialog whose next step lives elsewhere offers it as a `LinkButton` primary, never a disabled dead end. Picking a file is the `FilePicker` drop zone (spec §6.25), with card radios (`RadioGroup variant="card"` in a `Card`) to choose between sources.
- Model purposes (`components/PurposeEditor`, `usePurposeDrafts`, spec §5.3 "Model purposes"): each purpose is its own `FormSection` (the page renders `sections` as siblings, so the template's count decides the columns), with no save of its own; the page has one ActionRow that saves every changed purpose. The head shows the purpose's label (never its id), 已覆盖 as `marks`, and the localized description from the purpose view when present. Both tabs share the same page description; warnings stay in the card above the model select; the parameters fold in a `Disclosure` (closed, the summary counts the customized ones, a parameter error opens it); on the org page the deployment default rides on the select's default option 「使用部署默认（…）」.
- `ObjectRow.action` is the row's most common action (a link when it has `href`), `menu` holds the rest; the menu button is named 更多操作.
- A header's `path` comes from `usePagePath("org" | "home" | "admin", ...)`; `web-ui-page-path` rejects a page head without it.

### Templates for the admin console, evals and the catalog (ready-made M6 examples)

| Page | Route | Template |
|---|---|---|
| Admin console overview (StatCards, the 4th 近 7 天运行 from the usage query, a dash until it answers; then one `OverviewSection` per part, each on its own query with its own loading / error / 重试; 运行状况 is not prefetched and polls with `refetchInterval` every 30 s; 用量 is not prefetched, its key holds the reader's zone from `useTimeZone()`, a `TrendChart` with one panel per measure and an unframed ranking `DataTable`) | `/admin` | `OverviewPage` |
| Accounts, orgs and platform audit, installed plugins and pending reviews, extension inventory, Marketplace browse and sources | `/admin/accounts`, `/admin/orgs`, `/admin/audit`, `/admin/plugins`, `/admin/plugins/pending`, `/admin/plugins/extensions`, `/admin/marketplace`, `/admin/marketplace/sources` | `ListPage` |
| Platform plugin detail owns package contents, permissions, scope and versions. Platform extension detail owns runtime state, replica diagnostics, configuration by capability, and setup guides. The extension inventory links to the extension and its package | `/admin/plugins/[itemId]`, `/admin/plugins/extensions/[name]` | `DetailPage` |
| Platform components: 技能 and 连接器 / 智能体 template lists (来自, 归属, 范围, 版本, orgs using it; the 智能体 template list is cards (source · owner · scope · v, 查看, ⋯ with the scope, disable and 对其他组织显示 actions; ruling P4-17)) and details (tabs 版本 / 组织; 设置范围 opens `ComponentScopeDialog` with 跟随插件, 停用, 上传新版本 for skills and agent templates); the plugin detail's 更新到 x opens `PlatformUpdateDialog` (the per-component update preview, confirmed with `diffHash`) | `/admin/skills`, `/admin/connectors/templates`, `/admin/agents/templates`, `/admin/themes` and their `[id]` | `ListPage` / `DetailPage` |
| Admin 智能体 / 连接器 (the items orgs created, across orgs): header tabs 智能体 / 模板 and 连接器 / 模板; the 模板 tab holds the platform and org-created templates with the owner filter 全部 / 平台 / 组织创建 (`useOwnerFilter`). Lists: `/admin/agents` and `/admin/connectors` (`ListPage` + `DataTable`, org filter), `/admin/connectors/templates` (`ListPage` + `DataTable`), `/admin/agents/templates` (`ListPage` `variant="cards"`); details: `/admin/agents/[id]`, `/admin/agents/templates/[id]`, `/admin/connectors/[id]`, `/admin/connectors/templates/[id]` | the eight routes listed | `ListPage` / `DetailPage` |
| Plugin import review (上传插件包; its confirm step asks for the scope) | `/admin/plugins/import` | `WizardPage` |
| Platform capability sections use `SettingsPage`. Model detail, Push and Storage use `DetailPage`. Deployment settings use `FormPage` | `/admin/capabilities`, `/admin/capabilities/models/[plugin]`, `/admin/push`, `/admin/storage`, `/admin/settings` | `SettingsPage` / `DetailPage` / `FormPage` |
| Trajectory list / eval set list | `/trajectories`, `/evals` | `ListPage` |
| Trajectory detail, eval case | `/trajectories/[conversationId]`, `/evals/[setId]/cases/[caseId]` | `TracePage`: `waterfall` holds `SpanWaterfall`, `detail` holds the selected span's detail |
| Eval set, eval run | `/evals/[setId]`, `/evals/runs/[runId]` | `DetailPage` |
| Create an eval set / start a run | `/evals/new`, `/evals/[setId]/run` | `FormPage` / `WizardPage` |
| Workspace package and extension inventories expose scoped reads to members and management to org admins. Marketplace separates imported packages from external discovery for org admins. Package and extension detail keep separate canonical links. Use `lib/plugin-surface.ts` for links to extension configuration | `/plugins`, `/plugins/extensions`, `/marketplace`, `/plugins/[itemId]`, `/plugins/[itemId]/enable`, `/plugins/extensions/[name]` | `ListPage` / `DetailPage` / `WizardPage` |
| Workspace 技能 (the org's own rows and the platform components offered to the org, with state and the org admin's per-component switch; members read only) | `/skills` | `ListPage` |
| Workspace 智能体 with the tabs 智能体 / 模板 (`?tab=templates`; cards: an agent's 开始会话 and ⋯ 设置 / 运行记录 / 另存为模板 for org admins (the owner is changed on the agent page only), a template's 用它创建 and ⋯ 查看 or 编辑 / 可共享 / 删除 for owner-org admins, plus the org admin's switch; spec §5.1 "The 智能体 page and the template cards"); `/agent-templates*` redirect there | `/agents` | `ListPage variant="cards"` |
| The template page (the agent page's section frame: the read view for members, the editor for owner-org admins, each save a new version; 用它创建 the primary, ⋯ 可共享 / 删除; a platform template off in the org is the OverviewPage with 未在本组织启用 and the switch) and the 另存为模板 dialog (agent page and agent card ⋯, org admins; spec §5.1 "The template page and 另存为模板") | `/agents/templates/[id]` | `SettingsPage` |
| Workspace 设备 (the person's devices; a row opens the device page; 新建设备 offers the org's device providers as cards, and a dial-in provider shows its `device-connection` guide instead of a create form (no shell button: native shells manage no devices). The device page is one page for every provider: its head is the `DeviceNameplate` band — name, provider origin, state light, the neutral sandbox mark (可在沙箱外运行 / 仅沙箱), program version, last seen, created — the page's one bright element, with the 概览 / 项目 tab row under it (the band-head form of `DetailPage`, `header.titleHidden`). 概览 (`DeviceOverviewSection`) is sibling `FormSection`s in columns by count: 说明 (the provider's report), 网络 (the network control, `DeviceNetworkSection`), 最近的修改, 文件, then the danger zone (delete); 项目 holds the projects (`DeviceProjectsSection`, one section, so stacked). There is no machine section) | `/devices`, `/devices/[id]` | `ListPage` / `DetailPage` |
| Platform inbox (org requests, permission confirmations, scope sync failures, a failed migration run; each links to the page where it is acted on; sidebar count) | `/admin/inbox` | `InboxPage` |

- Admin console views start with the gate `useAdmin()` (`lib/query/workspace.ts`): for non-super-admins the view returns `<NoAccess need={gate.need} />` (`components/NoAccess`, the `StatusPage` no-access state), and the route table prefetches nothing from `/api/v1/admin/*` for them (a UI-level block; the kernel is the final authority). Org views do the same with `useWorkspace()`. The UI always says "super admin".
- **`SpanWaterfall`**(spec §6.10)takes only plain props (`spans`, `selectedId`, `onSelect`, `labels`, `label`): each span's `kind` (`run` / `step` / `model` / `tool` / `wait`), `startMs` (relative to the earliest span), `durationMs` (null if unknown), `status`, `parentId`; the caller passes them in depth-first order. The page computes time and cost from the data the kernel returns (latency is derived from event times; cost is labeled "estimated").
- Org appearance and deployment settings hold the arrangement of extension UI. Theme management is at `/admin/themes`. File preview order is at `/capabilities/file-previews`, trigger settings at `/capabilities/trigger-sources`, and directory sync at `/settings/members?tab=directory`.
- The three 外观 levels (`/account/preferences`, `/settings/appearance`, `/admin/settings`) pick a theme with `components/ThemePicker` (the design `ThemeSwatchGroup` in the page's scheme; the built-in theme draws `BUILTIN_THEME_SWATCHES`); a platform default change runs `invalidatePlatformTheme` (every cached org's themes). A preview that takes a theme away renders its `themes` block with `useThemeImpactGroup` (`components/ThemeImpact`).
- **Pages outside the theme** (theme brand coverage spec `docs/superpowers/specs/2026-11-22-theme-brand-coverage-design.md` §5, §6): a page outside the `(app)` / `(auth)` layouts (the kernel-starting frame, `app/error.tsx`, `app/global-error.tsx`, the root `app/not-found.tsx`) wraps its body in `components/static-theme` `StaticTheme` with a `BrandRef`: on the server `outsideTheme()` (`lib/server/outside-theme.ts`: the brand cookie, else the platform default when the kernel answers, else null), in the browser `useBrandCookie()` (`lib/use-brand-cookie.ts`, server snapshot null). `ThemeRoot` writes the brand cookie (the theme this browser last drew; deleted under the built-in theme), named `__Host-cb-brand` over https and `cb-brand` over plain http: read it only under the name of the request's mode (`brandCookieOf`, `currentBrandCookie()`), never a plain `cb-brand` over https. The cookie is attacker-controllable: read it only through `decodeBrandCookie` (`lib/brand-cookie.ts`, the delivery URL grammar; any invalid field discards it), never as an input to access or a kernel call. Icons and browser colour: the route-group layouts always set `icon` and `themeColor` from their resolved theme (`lib/server/theme.ts`), the root layout from `outsideTheme()` (`rootViewport`, the favicon), app icons are upload > platform default theme > built-in (`lib/web-manifest.ts`), and `useThemeColorMeta` (design) keeps `<meta name="theme-color">` on the computed `--cb-bg`.
- Permission review (install confirmation page, the org extension page, plugin review) shares `components/PermissionReview`; the purpose mapping shares `components/PurposeEditor`. Don't draw a second copy in a page.
- **Device sandbox places** (approval-only profiles spec, "UI"; a profile only chooses who approves, the sandbox is the device's): `/settings/sandbox` holds the org's `outsideSandbox` (follow the platform / allowed / off) and `deviceNetwork` (`default` and `ceiling`, open or allowlist, and the host delta `base` / `extraHosts` / `excludedHosts`; `null` follows the platform); `/admin/settings` holds the platform's `devicesOutsideSandbox` and `devicesNetwork { default, ceiling }`, a startup-config value read-only with its source; a disabled option names its layer (平台 / 超级管理员). The conversation picks its profile in the composer's mode menu (`ModeMenu`, §6.16.3a: the permission profiles only, Shift+Tab cycles; the effort is the model menu's segments, §6.16.3; Auto through its confirmation, which shows again only for a new device or scope revision). The device page `/devices/[id]` (`components/DeviceOverviewSection.tsx`, `DeviceNetworkSection.tsx`, `DeviceProjectsSection.tsx`; facts from the device view's `sandbox` and `deviceCeilingMark` in `lib/devices.ts`) is one page 概览 / 项目 for every provider, with the provider origin on the nameplate and no machine section. What the device's provider allows (running outside, an open network) comes from its report and support; the kernel has no machine policy route. Every device's owner (only the owner in R3) changes its network with `PATCH { network: { mode: "open" | "allowlist" | "none" | null, hosts? } }` within `sandbox.networkCeiling` (`null` follows the org), the same for every provider. Recent changes (`sandbox.recent`, kind `network`, via `web` / `im` / `agent` / `token`) show from → to; lists, the nameplate and a conversation's properties carry one neutral mark (`deviceCeilingMark`: 可在沙箱外运行 / 仅沙箱); the composer's device picker carries none. A sandbox change invalidates the device key (its permission previews live under it); a project add or remove invalidates `permissionPreviewAll(device)` too. `device.network_not_allowed`, `device.outside_sandbox_not_allowed`, `device.permission_reconcile_required`, `device.provider_dial_in` and `device.project_refused` have `errors.*` copy; add new error copy there rather than inline.
- After the main table, a `ListPage` may carry a subordinate block (an `h2` + one `DataTable`, e.g. invitations on the members page); see spec §5.1.
- **Size classes and the two width rules** (mobile layout spec `docs/superpowers/specs/2026-11-19-mobile-layout-design.md` §3, design spec §4): the window width alone picks the class: compact < 600, medium 600–840, expanded ≥ 841 (the conversation's right area is inline from 1280 up, a sheet or pushed page below). Two rules, both enforced by `design-breakpoint` (`check:web-ui`): a `@media` query uses only the class widths (599 / 600 / 840 / 841), the right area's 1279 / 1280 and the short window's 479 height; a component's own fit uses a container query (`@container`, e.g. `ListDetail`'s `LIST_DETAIL_FITS`), never a width guess. No `100vh` (use `100dvh`); a foldable's segments are `(horizontal-viewport-segments: 2)` / `(vertical-viewport-segments: 2)` only (counts 2 only; `useViewportSegments`, segment CSS anchors to the trailing edge).
- **Pages adapt through the design package, never themselves.** First paint follows the window through CSS; a page never branches on width. `useSizeClass()` is `null` on the server and during hydration (render the expanded form or nothing, never a guess); use it only where CSS cannot decide. `ClassSwap` swaps two variants by CSS (rare, for a variant that is not the same content restyled). Every `DataTable` stacks its rows on a phone (the first column is the card's title, the others `header value` lines, so give every column a real `header`), StatCards go 2 × 2, tabs scroll, controls take the mobile sizes (44 px tap targets, text controls padded wider than tall: `MOBILE_SIZE_QUERY`, compact whatever the pointer or touch at any width, design spec §2.5), `ObjectRow`s go compact (give `ObjectRow` its `state` and `action` as usual), the page head stacks, and the sticky `ActionRow` stacks its actions on compact. Pages add no narrow variant of their own.
- **Compact shell** (design spec §4.6, chat-first): compact Web uses an in-flow title or path row without bottom navigation. Preserve separate desktop drag areas and native navigation insets. A **chat surface** (`/` and `/chat/<id>`, `isChatSurface` in `lib/chat-surface.ts`, passed as `chatSurface`) leads with the menu button (the pending inbox count) that opens the drawer (`NavDrawer`, data from `useDrawerNav` in `components/shell/nav.tsx`: 收件箱, 智能体, 自动化, the 技能、连接器、设备… level, recent conversations, the account sheet); every other route is a **pushed page** whose back control (`FloatingBar`) goes to the previous in-app entry, else the last linked path segment, else `/`; no page draws its own back. Management pages (插件, 渠道, 评测, 组织设置, the admin console) never enter the drawer. Open items (a conversation's right area, a `ListDetail` detail) live in the URL hash (`useHashItem`), so back and reload work. A new overlay on compact touch takes one history entry with `useOverlayHistory` (the system back closes it first); a pick that navigates either goes through `popOverlaysThen` (pop, then navigate: the drawer's links with `onNavigate`) or calls `leaveEntry` first, never a `history.back()` in the tick it navigates. The expanded sidebar collapses to a rail (cookie `cb-sidebar=rail`, ⌘\).
- **`ListDetail`** shows list and detail side by side when the container fits (`LIST_DETAIL_FITS`) and as list then pushed detail when not; pass `ListDetailList` / `ListDetailItem` and show the detail's facts with `KeyValue facts`.
- **Sheets**: `BottomSheet` and `Sheet draggable` drag to dismiss through `useDragDismiss` (`data-drag`); only the sheets the spec names are draggable, do not add `draggable` elsewhere. `IconPreview` is the one icon preview.
- **Native shells** (mobile layout spec §9–§11, `packages/design/src/shell/shell-environment.tsx`): `ShellEnvironmentScript` (from `@capybara-hq/design/shell-environment`, carries the request nonce) sets `data-shell` and the `--cb-shell-inset-*` / `--cb-shell-controls-*` properties; the desktop drag band and every overlay carve their no-drag areas. `window.capybaraShell` is read only in `apps/web/src/lib/shell.ts` (and the script), by name and never the user agent (`web-shell-access`, `check:web-ui`); components use `useShellCapability` (stable snapshots) and `shellCapability()`, which refuses in a render and needs `navigator.userActivation`. The shell itself confirms dangerous calls in UI the page cannot draw or click (the desktop's shell dialogs; the web never fakes that confirmation); the SDK's `CapybaraShell` types are mirrored locally in apps/web (apps/web does not import the SDK).
- **Compact tests**: `findCompactViolations` (jsdom compact rule set) and the size-matrix specs run each page at compact, medium and expanded; a new page template or shell component joins them. Streams resume on foreground (a phone's returning tab reconnects them), so a page does not poll for it.

### The conversation page

- Only the root conversation's owner can open the agent map, including by hash. Pass progress
  to the indented list and detail view. Show the current action while active, keep Stop available
  while running and open the task prompt by default.

- **Pages never group tool calls themselves.** `apps/web/src/lib/timeline.ts` is the one pure builder that turns conversation events into timeline items (user bubbles, prose, thinking, tool groups, human-in-the-loop cards, file outputs, inline cards, sub-agent groups, dividers): consecutive tool calls become one group (a burst of parallel calls is one rail step), a group ends at a user message, a card or a divider, answers are prose. It is unit-tested with recorded logs, including a log written before UI refresh B (no `description`, no `view`, no title) that must render without errors.
- **`groupProcess` (`apps/web/src/lib/process.ts`) is the only grouping of a run into process blocks** (process blocks spec): one block per stretch of a run that ends in an answer, holding thinking, tool calls and narration (the text of a step that also has a tool call; an answer has none). Pages never fold or classify these themselves. Cards are routed by class: blocking cards (approval, question, connect, device code, sub-agent wait) stand outside right after the block and shrink into a rail row once decided (a device code once its call ended, a sub-agent wait once `ended`); handoffs and reveals merge into one pending entry per turn; `ProcessEntry.pinned` is the latest card per (extension, view), under the head (outside after a stopped or failed run); the order outside is block, blocking cards, pending actions, files and output cards, answer. The rail shows the first four steps with a remaining count while running or waiting and the latest four when a completed block opens. It is windowed (`ProcessBlock rows`, the design `RailList`: never page or slice it in the web); `sectionRail` cuts it by the task list item current when each step ran (`RailSection` headers, a done item's closed); the design `ProcessBlock` draws it, icons by kind, status colour only on state.
- Each sub-agent row toggles its task prompt inline. Pass the detail action only for the root
  owner. Keep flat scalar result tables in the design tool row. A completed answer carries its
  event time and Markdown for copy. Streaming drafts and narration have no reply actions.
- The page passes plain data to the design components of spec §6.16 (`ToolGroup`, `ToolRow`, `Prose`, `ApprovalBlock`, `FileCard` …) and keeps the container logic (`useConversation`, cards with API calls) in `apps/web`. Tool rows read titles, kinds and key arguments from `GET …/conversations/:id/tools?keys=…` (`lib/tool-info.ts`), never by parsing tool keys.
- Copy: "文件" / "files" for what an agent delivers, never "产出物" / "artifacts"; tool verbs per kind come from the design i18n (spec §7).
- Extension blocks (inline card, properties section, right panel, previewer) fail alone: "Failed to load · Retry" in that block, the stream and the composer keep working.
- The right area lives in the URL hash (`lib/right-area.ts`: `#properties`, `#panel=<plugin>/<contribution>[/<item>]`, `#file=`, `#output=`, `#subagent=`), one thing at a time, so a reload keeps it and another conversation never inherits it. Back in a sub-agent panel returns to what was open before it (e.g. the properties panel), else closes. The properties sections render in the spec §6.16.17 order (Context, extension sections, Files, Background tasks); Files includes the sub-agents' deliveries, marked with the sub-agent.
- A new conversation (`/`) creates nothing on the kernel before the first send.
- On compact (below 600) the conversation page's forms are the design package's (spec §4.3, §5.4,
  §6.16.2): the greeting, wrapping agents row and composer share a centered, scrollable group.
  The page passes the agent's quick actions twice, as the composer's
  `QuickActions` and as `newConversation.quickActions` (a `QuickActionList`, listed on a phone, the
  same `onPick`); the composer lays out its touch form by itself (pass the pickers as usual): the
  mode's icon button and the settings chip (「<model> · <effort>」, the device without the top
  strip; its sheet holds the model and the effort) above the pill, the quick actions and the
  agents chip on one row under it. On every class the control row has one order (+ · device ·
  quick actions · agents chip · model with its effort · space · context meter · mode · send) and
  the effort has no picker of its own (`pickers.effort` becomes the model menu's segments; the
  mode menu holds the permission profiles only). On a touch device
  (`isTouchPointer()`, read at the tap) a choice never focuses the composer, and a quick action
  fills it without focus. The shell lifts the conversation column above the iOS keyboard
  (`--cb-keyboard-inset`); pages add nothing for it.
- **Composer menus** (composer menus spec 2026-11-28, design §6.16.30): ＋, `/` and `@` open one
  `ComposerMenu` anchored above the composer (a `BottomSheet` on compact), never `CommandPalette`
  (it stays for ⌘K only). `ComposerBar` owns the state (`kind`, the trigger's index in the text,
  the query's end, an `@` scope), builds the groups as data (`ComposerMenuItem`: `icon` for a
  command `terminal` / skill `skills` / ＋ row, `mark` with the connector's icon URL for connector
  rows, prompts and resources, no `/` prefix in names) and passes `useComposerMenu`'s `combobox`
  and `onKeyDown` with the node to `ComposerBox menu`, `attachOpen` for ＋. The design hook takes
  no key while the menu is closed, so the page decides the triggers: `/` on an empty draft, `@` at
  the start or after whitespace (`a@b` and an IME composition open nothing). The trigger stays in
  the text and the text after it is the query; a pick removes both, Esc keeps the text. The `@`
  query is searched on the kernel for files and conversations (debounced, one cache entry per
  text, `filter={false}`); the composer is a `combobox` in tests while a menu is open, a `textbox`
  otherwise. The `@` menu's groups, in order (composer inline tokens spec 2026-11-28 §4): 连接器
  (the agent's mentionable connectors from `…/agents/:agentId/mentionable-connectors`, one `defineQuery` cached per agent, filtered client side by
  `commandScore`, a `drill` on rows that offer resources, `descriptionZh` or `description` by
  locale), the library's files (`libraryFileSearchQuery`), 会话 (`conversationMentionQuery`, the
  current one dropped, at most 5 rows, `icon: "chats"`); a connector's resources are searched only
  on the second level (`connectorResourcesQuery`, which takes the connector's id). All read the same
  rested query with the same IME hold, and ＋ → 文件库 narrows it to files.
- **Composer editor and tokens** (composer inline tokens spec 2026-11-28, design §6.16.2): the
  composer input is `ComposerEditor` (Lexical, inside `packages/design`); `apps/web` never imports
  `lexical` or `@lexical/*` (`check:web-ui`) and never touches nodes: it passes and receives
  **segments** (text runs and token descriptors `{kind, id, label, icon?, state?, reason?}`). Every
  pick (`/`, `@`, ＋ 文件库 / 项目文件 / 连接器) calls the editor's `insertToken()` at the caret;
  uploads alone are `files` and attachment cards. On send the segments become the body: `text` with
  one U+FFFC per token in order, `tokens` (`connector`, `resource`, `file`, `projectFile`,
  `conversation`), `files` (uploads) and `skill` (the one skill token, taken out of the text);
  `attachments`, `projectFiles` and `conversationRefs` no longer exist. The draft identity
  (`draftKey`) is the segments by `(kind, id)`, so moving a token or editing text is a new message
  and a label refresh is not; a failed send, the layout switch and the first-message attempt
  restore the segments. A refusal's `details` map to tokens by `(kind, id)` (`refused` on the draft,
  `state: "refused"` with the reason) and the page passes the Callout line (`composer.refused`,
  「移除」 removes the refused tokens). The page closes its menu through the handle's
  `dismissTrigger()`. Bubbles draw tokens from `payload.inline`, never from the placeholders (and
  never show the `[file: …]` lines). Tests: `ComposerEditor` is exercised with real typing in the design's jsdom and
  Playwright tests (IME, caret, centring); web tests check the body, not the DOM nodes of Lexical.
- A card whose state the log does not carry (a sub-agent's approval or question, named only by id)
  reads it before the first paint (`openWaitReads` in the route's `then`) and draws nothing until
  that read answers (`ApprovalCard fromRead`), never a pending card first (web query cache spec §6).

### Setup guides (spec `docs/superpowers/specs/2026-11-09-setup-guides-v2-design.md` §7.3, §9, §10.4)

- One component for every place: `apps/web/src/components/SetupGuideSection.tsx` (v1's
  `SetupGuideBody` is gone). It reads the guide the kernel rendered (`setupGuideQuery` /
  `adminSetupGuideQuery` in `lib/query/setup.ts`, types in `lib/setup-guides.ts`) and draws the
  drift notice and ack, the title, a `Segmented` mode switch when the guide has more than one mode
  (starting at the target's mode), the design `GuideDocument` (prose through `Markdown`, copyable
  `CodeBlock`s with titles, `CheckRow`s) and a muted line per `unresolved[].reason`. The web never
  parses guide Markdown or directives and never substitutes variables: the kernel sends blocks.
- It draws no box: the page puts it in its section card (a `FormSection` or a `Card`); the drift
  notice is a line in it. The connector places are in `components/ConnectorGuides.tsx`
  (`TemplateGuideSection` above a template's input in the wizards, the member's 如何连接 `Sheet` on
  `/account/connections`, with a link to the admin guide for org admins).
- Checks: without a saved target the rows are static ("checked after saving"); `checks="live"` with a
  target reads the cached states (`setupCheckStatesQuery`), runs the rows without a fresh result
  (at most 4 at a time, no `force`), polls once a second while a row is `running`, and 重新检查
  runs with `force` (the kernel's cooldown answers `cooldownUntil`). Reasons and fixes are plain
  text in the UI language (`zh` falls back to `en`).
- 让智能体协助 / Ask an agent opens the new conversation with a draft (`draftConversationPath`),
  never sent. Secrets stay in their fields on the page; the composer warns before sending
  token-like text.

Submit actions go in the ActionRow (built into `FormPage`, `WizardPage` etc.) and **must not** go in the PageHeader; at most one `variant: "primary"` per view, and at most 5 metrics (`PageHeader` throws in development and tests).
