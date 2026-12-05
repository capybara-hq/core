# Workspace navigation: 个性化 and the org settings gear

Acceptance item #54 (round 3). The `/dev/ui/pages/proto-nav-<view>` prototype served the design
review and was removed with the implementation (plan task W2.4); the shipped pages are the
reference now.

## Intent

The workspace sidebar mixes two kinds of entries. Some are things a person uses every day (agents,
automations). Others are scattered places where they set up what their agents can do: Skills ·
Connectors in the primary list, then Channels and Plugins in More. More also holds the org
settings. The maintainer's direction (2026-12-05):

- One entry, **个性化**, gathers what shapes an agent: Skills, Connectors, Channels, Plugins.
  Inside it a sub-nav switches between them, laid out like the org settings.
- More holds only the rarely visited pages: Files, Devices, Evals & runs (after the org's plugin
  pages).
- The org settings move out of More to a **gear after the org switcher**. Settings belong to the
  org, so the entry sits beside the org's name.
- Members can use Channels: they connect their own agents to an IM. Plugins become readable for
  members. Today both are admin-only.

## Current state (main at b00984ab2)

- `apps/web/src/components/shell/nav.tsx` `NAV`: primary = Agents, Skills · Connectors (one entry
  for `/skills` and `/connectors`, guests land on `/connectors`), Automations. Then come the org's
  primary plugin pages (`NAV_PRIMARY_MAX`, chosen in 组织设置 › 导航). More = the org's other
  plugin pages, a separator, then Files, Devices, Channels (admin, desktop-only), Plugins (admin,
  desktop-only), Evals & runs (admin, desktop-only) and Organization settings (member,
  desktop-only).
- The compact drawer (`NavDrawer`): sections Inbox, Agents, Automations, then the org's primary
  pages as rows, then More (Skills, Connectors, Devices, Files and the other plugin pages). The
  management items never enter the drawer (mobile layout spec §15, decision 4).
- `/settings/*` uses the `SettingsPage` template: a head, then a 200 px sub-nav beside the
  content. Below 600 the sub-nav becomes one scrolling row. Groups: 组织 [通用 … 审计日志] and
  能力 [沙箱, 安全, 自动化]. Members see 通用, 外观, 成员 and 沙箱, read-only.
- `/skills` and `/connectors` are `ListPage`s sharing one head with tabs. `/channels` and
  `/plugins` are their own `ListPage`s.
- Permissions (`packages/kernel/src/orgs/roles.ts`):
  - `channels.manage` is `admin` and guards every route of `/api/v1/orgs/:orgId/channels`.
    That includes list and get, which return `config` and the `secrets` set flags.
  - A member's agent page hides its 渠道 section, because the list call is refused.
  - `org.extensions.read` (`member`) already serves a role-projected extension state.
  - `catalog.read` (`member`) lets members browse the catalog.
  - AGENTS.md says Plugins management (`/plugins/**`) is org admin only, gated in the view and in
    the route-table prefetch.
- The design `Sidebar`'s `OrgSwitcher` row holds the initial, the name and the switch chevrons,
  with nothing after them.

## Proposal

### 1. The sidebar

| | Now | New |
|---|---|---|
| Primary | 新会话 · 智能体 · 技能·连接器 · 自动化 · plugin pages · 更多 | 新会话 · 智能体 · 自动化 · **个性化** · plugin pages · 更多 |
| More | plugin pages / 文件 · 设备 · 渠道 · 插件 · 评测与运行 · 组织设置 | plugin pages / 文件 · 设备 · 评测与运行 |
| Org row | initial · name · ⇅ | initial · name · ⇅ · **⚙** |

- **个性化** replaces the `skills-connectors` entry. It leads to `/skills`, or to `/connectors`
  for guests. Its `routes` are `/skills`, `/connectors`, `/channels`, `/plugins`, so it stays
  current on all four pages and their detail pages.
- The org's primary plugin pages keep `NAV_PRIMARY_MAX` and still follow the built-in primary
  entries, now after 个性化.
- Icon: `sliders` (decided 2026-12-05). It reads as "adjust"; the sparkles of the merged entry
  would keep implying "skills only".
- English label: **Customize** (decided 2026-12-05): short, reads as a verb in a nav, and matches
  what personal agent products call the same place.

### 2. The org settings gear

- The design `SidebarOrg` gets `settingsHref?: string`. With it, the full sidebar draws the
  switcher, then a dense ghost icon link (`settings`) at the end of the row. It carries
  `aria-current="page"` while `activeNav` is `settings`. In the medium rail the gear sits under the
  initial, as the admin block keeps its back button there. Both carry `data-desktop-only`, like
  every management entry today.
- Who sees it is unchanged: members get the gear and read the pages they read today; admins
  change them; guests have no gear (no org settings).
- Settings' left nav keeps its groups, 组织 and 能力. The new entry's name 个性化 no longer
  collides with them.
- This PR adds `settingsHref` to the design package so the prototype draws the real sidebar. The
  web app does not pass it yet. The reference block and catalog states come with the
  implementation.

### 3. The 个性化 page

- **Template:** each of the four pages renders `SettingsPage`. The sub-nav has one group:
  个性化 [技能, 连接器, 渠道, 插件]. Below 600 the template already turns it into the scrolling row
  of items. Skills | Connectors stop being head tabs: the sub-nav replaces them.
- **The head is the sub-page's own** (maintainer, 2026-12-05). The path is
  `<org> / 个性化 / <page>`; the title row carries the sub-page's title (技能, 连接器, 渠道, 插件)
  and its own primary actions (上传技能, 添加连接器, 接入渠道, 上传插件包), as on its page today.
  Everything under the title row belongs to the sub-page and stands in the content column beside
  the sub-nav: its description, its tabs (the plugins page's 已安装 / 市场, the channels' 全部 /
  出错, the connectors' 全部 / 已停用 scope), its search and filters (the skills' plugin filter),
  then its list. 个性化 is the path segment and the sub-nav's group label, not a title.
- **Search placement** (design package; maintainer chose option A, 2026-12-05): from 600 up the
  tabs sit alone on their row, with the divider across the whole content column, and the search
  leads the filter row below the description and above the list, left-aligned, as on the other
  list pages (#47, core#1410). The page-wide head never draws it. Below 600 the head keeps it as
  its search line, as every list page does. The rule holds for every template with tabs and a
  search (`ListPage`, its section-nav form, `SettingsPage`, `LibraryPage`; design spec §4.2,
  §5.1 "Filters"). It replaces the first placement at the right end of the tabs row (core#1496).
- **Content: each sub-page as it is today** (maintainer, 2026-12-05: "只是左侧出现了导航"). The
  sub-pages keep their current layout and content and only gain the shared sub-nav:
  - `/skills`: its `ObjectCard` grid (owner chip, origin and version meta, on / off state, the
    admin's switch actions), its plugin filter and the upload `Dialog`.
  - `/connectors`: its `ObjectCard` grid (auth and slug meta; active, needs configuration,
    connect your account, connected, disabled) and its 全部 / 已停用 scope.
  - `/channels`: its `ChannelCard` grid and its 全部 / 出错 tabs.
  - `/plugins`: its `DataTable` (插件包, 可用范围, 状态; client paging, the status links), the
    已安装 / 市场 tabs (市场 stays its card grid with 申请安装 and its source filter), the search
    on the installed tab, the deployment extensions table and the sections under it.
  The card grids and tables take the content column beside the sub-nav from 841 up and the full
  width under the sub-nav below that.
- **URLs:** they don't change: `/skills`, `/connectors`, `/channels`, `/plugins`. A sub-nav switch
  replaces the history entry, as in settings. Detail pages (`/plugins/<name>`, `/channels/<id>`,
  `/connectors/<id>`, a skill's page) keep their own templates and draw no sub-nav, as settings'
  detail pages don't. Their path reads `<org> / 个性化 / <page> / <object>`.
- **Path level:** the four pages are siblings of one page, like the settings pages, so none draws
  a path row from 600 up (the path rule in writing-web-ui).
- **Who sees which page** (the sub-nav hides; the kernel decides):

  | Page | Guest | Member | Admin |
  |---|---|---|---|
  | 技能 | — | read (picks skills for own agents on the agent page) | manage |
  | 连接器 | read, connect own account | read, connect own account | manage |
  | 渠道 | — | see the org's connections; create, edit and remove their own (§4.1) | manage all |
  | 插件 | — | read-only (§4.2) | manage |

- Paging and filters follow the existing table rules: `paging` from 600 up and the page and
  filters in the URL. The prototype's tables are short, so they draw no Pagination.

### 4. Permission changes

#### 4.1 Channels for members

The maintainer's requirement: a member connects their own agents to an IM.

- **Decided (2026-12-05): a member creates channel connections for agents they own.**
  - The new action `channels.connect` (`member`) covers four routes: list, get, the plugin schema
    route, and create with an `agentId` the member owns.
  - Update, delete and guide-ack on a connection need `channels.manage`, or `channels.connect`
    when `createdBy` is the caller. Any edit other than disabling it (status `disabled`) and any
    guide-ack also need the connection's current agent to be the caller's and the org switch on;
    a member never changes the inbound mode of a webhook connection.
  - The member list returns every connection of the org without `config` and without `secrets`.
    A connection the member created also returns its `secrets` set flags and its config. For
    another person's connection the error text is replaced by `hasError`, and `agentId` is null
    unless the member can see that agent (the agent routes' visibility rule).
  - `unboundPolicy` stays an admin decision. A member-created connection takes the org default.
  - `channels.manage` stays `admin` for the rest: other people's connections, the unbound policy
    and webhook mode.
  - An org setting, `channels.memberConnect` (on by default), lets an admin turn member
    connections off. When it is off, `channels.connect` is refused for members and the 接入渠道
    button is hidden.
  - **Decided (2026-12-05, review of #1515): turning the switch off does not stop existing member
    connections.** They keep running; admins can disable or remove them. Until the switch is on
    again, a member may only disable or delete their own connections: every other edit and
    guide-ack is refused with `channel.member_connect_off`. The same holds once the connection's
    agent is no longer theirs (an admin moved it, or the agent changed owner), with
    `channel.not_owner`.
  - The agent page's 渠道 section shows for members: the cards of their own agent's connections,
    and 接入渠道 when they own the agent.
  - Audit: `channel.created` / `updated` / `deleted` keep the actor, as they do now.

Bot credentials of a member connection are sealed like any other and never returned. Inbound
identity binding is unchanged: messages from the IM bind to Capybara accounts through the
existing identity rules, and the unbound policy decides the rest.

#### 4.2 Plugins read-only for members

- `/plugins` and `/plugins/<name>` open for members on `catalog.read` plus
  `org.extensions.read`, both existing member actions. They list the plugins on in the org and
  what each brings. No config, no secrets, no permission review, no switches and no
  upload / upgrade / uninstall.
- The kernel routes already project by role where they serve members. Any route the read view
  needs that is admin-only today gets a member projection: name, version, components, on/off
  state, and the extension state `org.extensions.read` already serves. It never gets a new
  member path to config.
- The `/admin/plugins/**` super admin gate is unchanged.

### 5. Compact and touch

- **Drawer (decided 2026-12-05):** 个性化 becomes a row on the drawer's first level, after the sections,
  where the org's primary plugin pages already stand. More's second level keeps Files, Devices
  and the org's other pages; Skills and Connectors leave it, since they are inside 个性化. The
  row opens `/skills` (`/connectors` for guests), and the compact sub-nav row switches pages
  there.
- **Touch (decided 2026-12-05):** the 个性化 pages are no longer desktop-only. All four render at compact (prototype
  `plugins` at 390). The actions that are desktop-only today stay so: an admin's plugin upload,
  permission review and config forms.
  - **Decided (2026-12-05, maintainer: 「手机上可以没有管理员的配置操作」):** on a touch device
    those admin configuration actions are absent, not disabled. Design marks them
    (`desktopOnly` on head, card, row and menu actions, and `DesktopOnly` for other content;
    design spec §6.72). The pointer decides, never the width, and pages never branch on it.
    Members' own actions stay: connecting their own agent to a channel, editing their own
    connection, connecting their account to a connector. Wave W3 lists what each page hides.
  - The org settings and Evals & runs stay desktop-only (decision 4 of the mobile layout spec is
    unchanged for them).
  - The gear is hidden on touch, like the More entry it replaces.
- **Medium rail:** the gear sits under the org initial. 个性化 is one rail icon.

## What changes, by package (implementation, after #46)

- **design:** `SidebarOrg.settingsHref` (core#1430) plus its reference block, catalog states and
  visual baselines. From 600 up the search leads the filter row on every template with tabs and
  a search, the tabs alone on their row (option A, which replaced core#1496's search at the tabs
  row's right end; tests in `head-search-row.test.tsx`).
- **web:**
  - `nav.tsx`: the `personalize` entry (routes, `hrefFor` guest); `channels` and `plugins` leave
    More and lose `desktopOnly`; `settings` leaves More.
  - The shell passes `settingsHref` for members and admins.
  - New `components/personalize-nav.ts`, a `useOrgSettingsNav` sibling with a test keeping
    `PERSONALIZE_HREFS` in step.
  - The four views move to `SettingsPage` with their content unchanged (the head is the
    sub-page's own, §3), and the skills/connectors head tabs go.
  - The drawer data gets the 个性化 row.
  - `path.ts` gets the 个性化 path word.
  - Route-table prefetch: `/channels` and `/plugins` open for members.
  - The agent page's 渠道 section shows for members.
  - i18n (zh and en): `nav.personalize`, page descriptions, the member hints.
- **kernel:**
  - `channels.connect` and the owner checks.
  - The member projection of the channel list and get.
  - `channels.memberConnect` in org settings.
  - Member projections for any plugin read route still admin-only.
  - Platform operations for the changed routes (`check:platform-ops`, parity test).
  - Error codes for "not your connection".
- **Tests:**
  - Kernel integration: a member lists without config or secrets; creates only for an owned agent;
    edits and deletes only their own; is refused when `channels.memberConnect` is off; a guest is
    refused.
  - Web: a nav test per role; jsdom for the sub-nav and the hidden admin actions; visual
    baselines for the four pages at three widths.

## Alternatives considered

- **A new `/personalize/<page>` route tree.** This was rejected: the four pages already have
  stable URLs that links, setup guides and inbox items point at. A shared sub-nav gives the same
  look without moving them.
- **Tabs in one head (today's Skills · Connectors pattern, extended to four).** This was
  rejected. Four tabs plus each page's own filters crowd the head, and the maintainer asked for
  the settings layout.
- **Members read channels, admins connect (rejected 2026-12-05).** Members would see the list
  read-only and ask an admin to connect their agent through an inbox request. It does not let a
  member connect their own agent without an admin in the loop.
- **Leave the compact drawer as it is (rejected 2026-12-05).** Skills and Connectors would stay in
  the second level with no 个性化 row, so phone users would never see Channels and Plugins.
- **Keep Channels and Plugins desktop-only on touch (rejected 2026-12-05).** The read views render
  at compact; only admin config actions stay desktop-only.
- **Personalization as the English label, `skills` as the icon (rejected 2026-12-05).**
- **The gear inside the org switcher's menu.** This was rejected: it hides the entry behind a
  menu, which is the problem with More today.

## Decisions (maintainer, 2026-12-05)

The maintainer approved this design (core#1430) and took the recommendation on every open
question:

1. English label: **Customize**.
2. Icon: **`sliders`**.
3. Member channels: members connect channels to agents they own, edit and delete only their own
   connections, and see every connection without config or secrets; the org switch
   `channels.memberConnect` ("members can connect channels") is on by default.
4. Compact drawer: 个性化 is a row on the first level; More keeps only Files, Devices and the org's
   plugin pages.
5. Touch: Channels and Plugins are readable on touch; admin config actions stay desktop-only.

Decision log:

- 2026-12-05: design approved and merged (core#1430); questions 1–5 decided as above.
- 2026-12-05: implementation follow-up: `/plugins/<name>` stays org admin only for now (members
  read the list; the plugin's detail and its Extension tab are management), tracked as a
  follow-up of #1429.
- 2026-12-05 maintainer: on touch the admins' configuration actions are absent, not disabled
  (§5 Touch, design spec §6.72; wave W3).
- 2026-12-05 maintainer: the sub-pages keep their current layouts; the plugins cards variant is
  withdrawn. Each sub-page keeps its own head (title, actions, tabs, search) with the sub-nav
  beside it; the search sits on the section tabs row (`SettingsPage`; replaced by option A below).
- 2026-12-05 (review of core#1515): turning `channelsMemberConnect` off leaves member
  connections running. Until it is on again a member may only disable or delete their own
  connection; the same holds once its agent is no longer theirs (moved, given to another owner
  or deleted: `channel.not_owner`). Another person's connection shows `hasError`, not the error
  text, and its agent only when the member can see that agent (§4.1).
- 2026-12-05: on touch an admin's `/channels/new` shows "Manage this on a computer" in place of
  the form: the admin form's setup guide picks the inbound mode, so it cannot run with its admin
  parts left out. A member's form stays on touch, and the admins' "Connect channel" entries are
  absent there (design §6.72).
- 2026-12-05 maintainer (acceptance of /plugins): **option A** for the 插件 / 市场 head. The tabs
  sit alone on their row with the divider across the content column; the search moves below the
  description, above the table, left-aligned (the filter-row position, #47 / core#1410). This
  applies to every page with tabs and a search (design spec §4.2, §5.1) and retires the search at
  the right end of the tabs row (core#1496). The pointer to 组织设置 → 外观 under the plugins
  page is removed with no replacement copy.
- 2026-12-05 maintainer: **文件预览 moves to 组织设置 → 外观** (`/settings/appearance`) as its own
  section after 界面位置, editable by org admins like the rest of that page and read-only for
  members (who read 外观 today; the kernel's `GET …/file-previewers` is `ui.use` for that, the
  `PUT` stays `org.extensions.manage`). `/plugins` keeps no section or pointer for it. The
  platform has no previewer order of its own (the order is per org; `/admin` has no such
  section).
- 2026-12-05 maintainer: a section's tab row beside a section nav spans the content column with
  its divider on every such page (组织设置 › 模型's 模型 / 用途默认, the 个性化 pages): one rule in
  the design templates (`.cb-settings-tabs`, shared by `SettingsPage` and `ListPage.sectionNav`),
  not per page.

Delivered (#54, tracker summary):

- **Design:** core#1430 (spec and `/dev/ui` prototype) and core#1514 (plan).
- **Wave K, kernel:** core#1515.
  - `channels.connect` for members, with the owner and agent checks re-run under the org lock.
  - The org switch `channelsMemberConnect`, which an API token may only turn off.
  - The member projection of other people's connections.
- **Wave W1, web nav:** core#1516.
  - 个性化 / Customize in the sidebar, rail and drawer, with the section nav on Skills and
    Connectors.
  - The org settings gear.
  - `ListPage.sectionNav`.
- **Wave W2, Channels and Plugins:** core#1520.
  - Channels and Plugins inside 个性化, with member views, the organization settings switch and
    touch-readable pages.
  - The prototype removed.
  - The re-review follow-ups.
- **Wave W3, design marker:** core#1524.
  - `desktopOnly` / `DesktopOnly` (design spec §6.72).
  - The admin configuration actions of the four pages absent on touch.
- **Touch follow-up:** the admin path of `/channels/new` on touch and the agent page's "Connect
  channel" (core#1529).
- **Acceptance fixes on /plugins:** option A search placement across the templates, the
  appearance pointer removed and 文件预览 moved to 组织设置 → 外观 (this change).
- **Open follow-up:** `/plugins/<name>` for members (see above).

## Rollout

- This PR adds the design doc, the `/dev/ui` prototype and the additive `SidebarOrg.settingsHref`.
  No shipped page changes.
- Next, a plan in `docs/superpowers/plans/`, after #46 merges, because #46 also changes `/plugins` and `/channels/new`.
- Implementation runs in two PRs: kernel permissions first, then web and design.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

## Test plan

- The prototype is render-checked with headless Chromium at 1280, 720 and 390, for admin, member
  and guest, including the More flyout and the compact drawer's two levels.
- For the implementation, see "What changes, by package". Kernel permission tests are written
  before the routes change (red first).

## AGENTS.md rules touched

- **Web UI:** "Plugins management (`/plugins/**`) is org admin only, gated in the view and in the
  route-table prefetch" becomes: `/plugins/**` is readable by members (no config, secrets,
  switches or uploads); management stays org admin only. `/admin/plugins/**` stays super admin
  only. The workspace nav line gains 个性化 (Skills, Connectors, Channels, Plugins on a settings
  sub-nav) and the org settings gear. From 600 up the search leads the filter row on every page
  with tabs and a search; the tabs stay alone on their row (option A).
- **Mobile and shells:** no rule change. The 个性化 pages are not management pages. The org
  settings and evals stay desktop-only on touch.
- **Channels, login, directory:** a member may create, edit and remove channel connections for
  agents they own, unless the org turns `channels.memberConnect` off. Other connections, the
  unbound policy and webhook mode stay `channels.manage`.
- **Platform tool:** the changed channel and plugin routes keep their operations in step
  (`check:platform-ops`, parity test). The new org setting may only be narrowed through Platform
  and token writes.
