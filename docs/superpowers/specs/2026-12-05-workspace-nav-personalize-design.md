# Workspace navigation: 个性化 and the org settings gear

Acceptance item #54 (round 3). Prototype: `/dev/ui/pages/proto-nav-<view>?role=admin|member|guest`
(`apps/web/src/dev/catalog/workspace-nav-prototype.tsx`), views `skills`, `connectors`,
`channels`, `plugins`, `more`, `settings`, `drawer`. The prototype is built from
`@capybara-hq/design` and fake data. It calls no kernel and adds no visual spec.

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

- **Template:** each of the four pages renders `SettingsPage`. The head title is 个性化, and each
  page's description and primary action sit in the content column. The sub-nav has one group:
  个性化 [技能, 连接器, 渠道, 插件]. Below 600 the template already turns it into the scrolling row
  of items. Skills | Connectors stop being head tabs: the sub-nav replaces them.
- **Content: the existing cards, unchanged.** The sub-pages keep their card content as it is today
  and only gain the shared sub-nav wrapper: `/skills` its `ObjectCard`s (owner chip, origin and
  version meta, on / off state, the admin's switch actions) and the upload `Dialog`; `/connectors`
  its `ObjectCard`s (auth and slug meta; active, needs configuration, connect your account,
  connected); `/channels` its `ChannelCard`s. Each stays one `CardGrid` on the page ground (one box
  per card), the same empty states and callouts. The card grid takes the content column beside the
  sub-nav from 841 up and the full width under the sub-nav below that.
- **Plugins: table → cards (maintainer decision 2026-12-05).** `/plugins` is a `DataTable` today;
  it becomes a `CardGrid` of `ObjectCard`s like the other three, so all four sub-pages read the
  same:
  - Package → the card's avatar (the plugin icon), title (display name), description (what it
    brings) and meta (`<id> · <version>`).
  - Availability (built in, all organizations, the organization's choice, this organization's
    upload) → a neutral chip.
  - Status → the card's state (enabled, off, built in · locked on, setup failed) and its primary
    action for admins (enable, configure); "needs configuration" → a `warn` chip on an enabled
    plugin, so it stays visible on a phone's grouped row; a pending request → a `warn` chip.
  - Opening a row → the card's link to `/plugins/<name>`.
  - Paging: the org catalog is read whole and paged on the client today; the grid draws every
    card and keeps the CardGrid's load-more for a list that outgrows one read (object lists keep
    load-more, AGENTS.md Web UI). The page / size URL keys go away.
  - Search → the head's search (it leads the content column's filter row when there are no tabs,
    as `SettingsPage` places it); the Marketplace tab stays a head tab.
  - Deployment extensions (its own table today) → a second `CardGrid` under its heading, the same
    card fields; the default providers, file previewers and the appearance pointer stay below as
    they are.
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
    when `createdBy` is the caller.
  - The member list returns every connection of the org without `config` and without `secrets`.
    A connection the member created also returns its `secrets` set flags and its config.
  - `unboundPolicy` stays an admin decision. A member-created connection takes the org default.
  - `channels.manage` stays `admin` for the rest: other people's connections, the unbound policy
    and webhook mode.
  - An org setting, `channels.memberConnect` (on by default), lets an admin turn member
    connections off. When it is off, `channels.connect` is refused for members and the 接入渠道
    button is hidden.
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
  - The org settings and Evals & runs stay desktop-only (decision 4 of the mobile layout spec is
    unchanged for them).
  - The gear is hidden on touch, like the More entry it replaces.
- **Medium rail:** the gear sits under the org initial. 个性化 is one rail icon.

## What changes, by package (implementation, after #46)

- **design:** `SidebarOrg.settingsHref` (in this PR) plus its reference block, catalog states and
  visual baselines.
- **web:**
  - `nav.tsx`: the `personalize` entry (routes, `hrefFor` guest); `channels` and `plugins` leave
    More and lose `desktopOnly`; `settings` leaves More.
  - The shell passes `settingsHref` for members and admins.
  - New `components/personalize-nav.ts`, a `useOrgSettingsNav` sibling with a test keeping
    `PERSONALIZE_HREFS` in step.
  - The four views move to `SettingsPage` with their cards unchanged, and the skills/connectors
    head tabs go; `/plugins` and its deployment extensions become `CardGrid`s (§3).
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
- 2026-12-05: the sub-pages keep their existing cards; `/plugins` changes from a table to cards
  (§3).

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
  sub-nav) and the org settings gear. The `/plugins` list is an object list of cards (load-more), no longer a
  paged DataTable.
- **Mobile and shells:** no rule change. The 个性化 pages are not management pages. The org
  settings and evals stay desktop-only on touch.
- **Channels, login, directory:** a member may create, edit and remove channel connections for
  agents they own, unless the org turns `channels.memberConnect` off. Other connections, the
  unbound policy and webhook mode stay `channels.manage`.
- **Platform tool:** the changed channel and plugin routes keep their operations in step
  (`check:platform-ops`, parity test). The new org setting may only be narrowed through Platform
  and token writes.
