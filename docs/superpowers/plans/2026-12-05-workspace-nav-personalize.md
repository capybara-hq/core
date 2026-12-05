# Workspace navigation: 个性化 and the org settings gear — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking. In this repository, plan the execution first with the
> `wave-planned-subagent-development` skill. Wave K (permissions, cross-tenant projection) is a
> trust boundary: review it alone on the most capable model before its PR opens.

**Goal:** Ship the 个性化 entry (Skills, Connectors, Channels, Plugins under one sub-nav), the org
settings gear beside the org switcher, the new More and drawer contents, and member access to
Channels (connect their own agents) and Plugins (read-only).

**Architecture:** The kernel adds a member action `channels.connect`, an owner check on channel
writes, a member projection of the channel list and get without config or secrets, and the org
switch `channelsMemberConnect`. The web nav moves to the new entries. The design `ListPage` gains
a section sub-nav (the `SettingsPage` rail, shared) so each sub-page keeps its own head, tabs,
search and list beside the nav. Channels and Plugins join the wrapper after #46 batch 4 lands.

**Tech Stack:** NestJS + Kysely (kernel), Next + TanStack Query + `@capybara-hq/design` (web),
vitest, testcontainers.

**Spec:** `docs/superpowers/specs/2026-12-05-workspace-nav-personalize-design.md` (approved
2026-12-05; decisions 1–5, the sub-page heads and the search placement). Prototype:
`/dev/ui/pages/proto-nav-<view>?role=admin|member|guest`
(`apps/web/src/dev/catalog/workspace-nav-prototype.tsx`), the visual reference; deleted in Task W2.4.

## Global Constraints

- Pre-0.1.0: change formats directly; no compatibility layer. Applied migrations stay immutable.
- zh copy: 个性化, 组织设置, 智能体; never 企业 or the Latin word `agent`. en: **Customize**, Organization
  settings. Every new string in both `apps/web/messages/zh.json` and `en.json` (`pnpm check:i18n`).
- Nav icon for 个性化: `sliders`. Gear icon: `settings`, label `sidebar.orgSettings` (design i18n,
  already merged in core#1430).
- URLs unchanged: `/skills`, `/connectors`, `/channels`, `/plugins` and their detail pages.
- The four sub-pages are first-level routes (no path row from 600 up); their path is
  `<org> / 个性化 / <page>`; the head is the sub-page's own (title, primary actions).
- Search: from 600 up at the right end of the section tabs row, else leading the filter row;
  below 600 the head's search line (`SettingsPage` already does this, core#1496; `ListPage` with a
  section nav must do the same).
- The kernel decides; nav hiding is cosmetic. A member never receives another person's channel
  `config`, `secrets`, `webhookUrl`, `botUserId`, `tenantId`, `guideAck` or setup guide state.
- Org switch: `channelsMemberConnect: "on" | "off"`, absent = `on`; through the Platform tool or
  an API token it may only be turned off (`onlyNarrows`), like `externalSharing`.
- Platform operations mirror every changed route (`pnpm check:platform-ops`,
  `platform-parity.test.ts`).
- Org settings and Evals & runs stay desktop-only on touch; the gear carries `data-desktop-only`.
- Commits: Conventional Commits, body ≤ 100 chars per line, trailer
  `Co-Authored-By: Capybara <noreply@capybarahq.com>`.

## Review Focus

1. **A member reads another person's connection by id** (`GET /channels/:id`) → it gets the
   projected view (no config, no secrets), never 403 with details and never the full view. Test
   in Task K2.
2. **A member creates a connection for an agent another member owns**, or moves their connection
   to it with PATCH `agentId` → 403 `channel.not_owner`, nothing written. Test in Task K2.
3. **The org admin turns `channelsMemberConnect` off while members have connections** → members
   can no longer create, but their existing connections keep running and they may still delete
   them (removal is never blocked by the switch). Test in Task K3.
4. **A member account is demoted to guest** → `channels.connect` is refused on the next request;
   their connections stay (admins manage them). Test in Task K2.
5. **A guest opens `/channels` or `/plugins` by URL** → the no-access state, no data request
   leaks (route-table prefetch skips it). Test in Task W2.3.

---

## Wave K — Kernel and permissions (no #46 conflict; one PR)

### Task K1: `channels.connect`, the org switch, error codes

**Files:**
- Modify: `packages/kernel/src/orgs/roles.ts` (OrgAction union, `ACTION_MIN_ROLE`)
- Modify: `packages/kernel/src/orgs/settings.service.ts` (`OrgSettingsSchema`,
  `OrgSettingsPatchSchema`, `assertOnlyNarrows`, the view)
- Modify: `packages/kernel/src/errors.ts`
- Modify: `packages/kernel/src/platform/ops/org-settings.ops.ts` (description + error entry)
- Test: `packages/kernel/test/orgs/settings-member-channels.http.test.ts` (new, integration)

**Interfaces:**
- Produces: `OrgAction "channels.connect"` (min role `member`, human only); `OrgSettings.channelsMemberConnect: "on" | "off"`
  (schema `.default("on").catch("on")`); patch field `channelsMemberConnect: "on" | "off" | null`
  (null = on); error codes `channel.not_owner` 403, `channel.member_connect_off` 403,
  `channel.admin_only_field` 403, `org.member_channels_not_allowed` 403.

- [ ] **Step 1: Write the failing tests** in the new file:
  `it("reads channelsMemberConnect as on by default")` → `GET /orgs/:id/settings` returns
  `settings.channelsMemberConnect === "on"`;
  `it("an admin session turns it off and on")` → PATCH `"off"` then `"on"`, both 200;
  `it("an API token may only turn it off")` → with a PAT, PATCH `"off"` 200, then PATCH `"on"`
  403 `org.member_channels_not_allowed`.
- [ ] **Step 2:** `pnpm exec vitest run packages/kernel/test/orgs/settings-member-channels.http.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Add the action with the comment
  `// connect a channel to an agent one owns; edit and remove only one's own connections`.
  Add the setting and the narrowing branch next to `externalSharing` (`patch.channelsMemberConnect === "on"`
  while `before.channelsMemberConnect !== "on"` under `onlyNarrows` → `org.member_channels_not_allowed`).
  Register the four codes. Extend `org-settings.update`'s description with one sentence:
  "channelsMemberConnect (on or off; null clears it, on) may only be turned off through this tool."
  and its `errors` with `org.member_channels_not_allowed`.
- [ ] **Step 4:** run the test → PASS; `pnpm check:platform-ops` → PASS.
- [ ] **Step 5: Commit** `feat(kernel): add channels.connect and the member channels switch`.

### Task K2: Member channel routes — projection and owner checks

**Files:**
- Modify: `packages/kernel/src/channels/connections.controller.ts`
- Modify: `packages/kernel/src/channels/connections.service.ts`
- Modify: `packages/kernel/src/extensions/guide-places.ts` (`"channel-connection": { admin: "channels.manage", member: "channels.connect" }`)
- Modify: `packages/kernel/src/setup/setup-guides.service.ts:191` (members list only their own connections)
- Modify: `packages/kernel/src/platform/ops/channels.ops.ts` (authz + member projection)
- Test: `packages/kernel/test/channels/member-connections.http.test.ts` (new, integration, fake-im)

**Interfaces:**
- Consumes: K1's action, setting and codes.
- Produces: `ChannelConnections.assertOwnAgent(orgId: string, agentId: string, accountId: string): Promise<void>`
  (403 `channel.not_owner` unless `agents.owner_account_id = accountId` in the org);
  `memberView(view: ChannelConnectionView): ChannelConnectionView` in `connections.service.ts`
  (config `{}`, secrets `[]`, `webhookUrl`, `botUserId`, `tenantId`, `guideAck` null); the
  controller applies it to every connection whose `createdBy` is not the caller when the caller
  lacks `channels.manage`, and sets that connection's `setupGuide` / `guideDrift` to null.

Route actions after this task (the service re-checks; `authzNote: "service-enforced"` where
an op names `channels.manage` for admin-only fields):

| Route | Decorator | Member rule |
|---|---|---|
| `GET /channels`, `GET /channels/:id` | `channels.connect` | others projected (`memberView`) |
| `GET /channels/schema/:plugin` | `channels.connect` | allowed |
| `POST /channels` | `channels.connect` | switch on; `assertOwnAgent`; `unboundPolicy` given or `inboundMode: "webhook"` → `channel.admin_only_field`; policy = org default |
| `PATCH /channels/:id` | `channels.connect` | own only (`createdBy`), else `channel.not_owner`; new `agentId` owned; `unboundPolicy` / `inboundMode` → `channel.admin_only_field` |
| `POST /channels/:id/guide-ack` | `channels.connect` | own only |
| `DELETE /channels/:id` | `channels.connect` | own only; allowed with the switch off |

- [ ] **Step 1: Write the failing tests** (two orgs, an admin, members A and B, a guest; agents
  owned by A and by B; one admin connection):
  - `it("a member lists every connection; others' without config or secrets")` — A's list holds
    the admin connection with `config` `{}`, `secrets` `[]`, `webhookUrl` null, and A's own
    connection with its config.
  - `it("a member reads another's connection projected")` (Review Focus 1).
  - `it("a member connects an agent they own; the policy is the org default")`.
  - `it("a member cannot connect or move to an agent they do not own")` → 403 `channel.not_owner`,
    no row (Review Focus 2).
  - `it("a member cannot set unboundPolicy or webhook mode")` → 403 `channel.admin_only_field`.
  - `it("a member edits and deletes only their own connections")` → PATCH/DELETE on the admin's
    connection 403 `channel.not_owner`; on their own 200 / 204.
  - `it("a guest is refused")` → 403 on list and create; after A is demoted to guest, A's create
    is 403 (Review Focus 4).
  - `it("an admin still manages every connection")` → full view, PATCH unboundPolicy 200.
  - `it("nothing crosses orgs")` → org 2's member sees no org 1 connection, GET by id 404.
- [ ] **Step 2:** `pnpm exec vitest run packages/kernel/test/channels/member-connections.http.test.ts` → FAIL.
- [ ] **Step 3: Implement** the table above. The owner check reads `channel_connections.created_by`
  under the org scope; keep every query org-filtered (`check:org-filter`). Ops: `channels.list`,
  `channels.get`, `channels.schema`, `channels.create`, `channels.update`, `channels.guide-ack`,
  `channels.delete` take `orgAction: "channels.connect"` and apply the same projection and checks
  (the op calls the service, no new logic; `channels.update` refuses the admin-only fields for a
  member like the route).
- [ ] **Step 4:** run the new test and `packages/kernel/test/channels/connections.http.test.ts`
  → PASS; `pnpm check:platform-ops`, `pnpm check:org-filter` → PASS.
- [ ] **Step 5: Commit** `feat(kernel): let members connect channels to their own agents`.

### Task K3: Switch off, plugin reads for members, docs

**Files:**
- Modify: `packages/kernel/src/channels/connections.service.ts` (create refuses with the switch off)
- Test: `packages/kernel/test/channels/member-connections.http.test.ts` (extend)
- Test: `packages/kernel/test/catalog/member-plugin-reads.http.test.ts` (new, integration)
- Modify: `AGENTS.md` (Web UI and Channels lines per spec "AGENTS.md rules touched")
- Modify: `.agents/skills/writing-channels/SKILL.md` (member connections paragraph)

- [ ] **Step 1: Write the failing tests:**
  `it("with the switch off a member cannot create but keeps and may delete their connections")`
  (Review Focus 3: create 403 `channel.member_connect_off`; existing connection still listed and
  `active`; DELETE 204; admin create still 201);
  `it("a member reads the org catalog and extensions without config or secrets")` —
  `GET /orgs/:id/catalog` 200 and `GET /orgs/:id/extensions` 200 for a member, and no response
  body contains `"config"` values or `"secrets"`; `GET /orgs/:id/marketplaces/entries` 403 (`catalog.decide`, admin).
- [ ] **Step 2:** run both files → the switch test FAILs (the plugin read test may already pass:
  it then pins today's projection).
- [ ] **Step 3: Implement** the switch check in `create` only (`settings.channelsMemberConnect === "off"`
  and the caller lacks `channels.manage`). Edit AGENTS.md exactly as the spec's
  "AGENTS.md rules touched" says (Web UI: `/plugins/**` readable by members, management admin
  only; the 个性化 nav and the gear; the tabs-row search. Channels: member connections and the
  switch).
- [ ] **Step 4:** run the tests → PASS; `pnpm check` → PASS.
- [ ] **Step 5: Commit** `feat(kernel): member channels switch off; document member access`.

**Wave K gate:** `pnpm verify --fast`, the three new test files, then a review of the whole
diff alone on the most capable model (cross-tenant projection, owner checks, narrowing). Check
`ls packages/kernel/src/migrations | tail -1` against `origin/main` right before pushing (this
wave adds no migration: the switch lives in the org settings JSON).

---

## Wave W1 — Web nav, gear, section nav for Skills and Connectors (no #46 conflict; one PR)

### Task W1.1: Design — `ListPage` section nav

**Files:**
- Create: `packages/design/src/templates/section-nav.tsx` (the rail and the compact row,
  moved out of `settings-page.tsx`)
- Modify: `packages/design/src/templates/settings-page.tsx` (uses `SectionNav`)
- Modify: `packages/design/src/templates/list-page.tsx`
- Modify: `packages/design/src/styles/templates.css`
- Test: `packages/design/test/list-page-section-nav.test.tsx` (new, design project)

**Interfaces:**
- Produces: `SectionNav({ nav, activeNav }: { nav: SettingsNavGroup[]; activeNav: string })`;
  `ListPage` props `sectionNav?: { nav: SettingsNavGroup[]; active: string }`. With it, from 841
  up the body is the settings grid: the nav, then a content column holding the head's
  description, callout, the tabs row (tabs, then the search at its right end), scope, filters and
  the list; 600–840 the nav stands above the content column; below 600 the nav is the compact
  scrolling row and the head keeps its search line. Path, title and actions stay in the head.

- [ ] **Step 1: Write the failing tests:**
  `it("at 1280 the nav and the content column sit side by side; tabs and search in the column")`,
  `it("at 720 the nav stands above the content")`,
  `it("at 390 the nav is one scrolling row; the head keeps the search line")`,
  `it("cards and a DataTable render inside the content column")`,
  `it("without sectionNav ListPage renders as before")` (snapshot of parts present),
  `it("SettingsPage still draws the same nav")` (existing settings tests stay green).
- [ ] **Step 2:** `pnpm exec vitest run packages/design/test/list-page-section-nav.test.tsx` → FAIL.
- [ ] **Step 3: Implement**, reusing the `cb-settings-grid` / `cb-settings-nav` classes; no new
  tokens. Catalog: add a `ListPage` + section nav state to `/dev/ui` templates.
- [ ] **Step 4:** run the new test and `packages/design/test/head-search-row.test.tsx`,
  `templates-compact.test.tsx` → PASS.
- [ ] **Step 5: Commit** `feat(design): give ListPage a section sub-nav`.

### Task W1.2: Sidebar, More and drawer contents; the gear

**Files:**
- Modify: `apps/web/src/components/shell/nav.tsx` (`NAV`, `useDrawerNav`)
- Modify: `apps/web/src/components/shell/AppFrame.tsx` (`sidebarOrg`: `settingsHref`)
- Modify: `apps/web/src/components/shell/levels.ts` (first-level routes stay complete)
- Modify: `apps/web/messages/zh.json`, `en.json` (`nav.personalize`: 个性化 / Customize)
- Modify: `packages/design/src/shell/nav-drawer.tsx` (doc of `primaryExtensions`: built-in rows first)
- Test: `apps/web/test/nav.test.tsx`, `apps/web/test/compact-shell.test.tsx`

**Interfaces:**
- Produces: nav item `{ id: "personalize", key: "personalize", href: "/skills", hrefFor: { guest: "/connectors" }, routes: ["/skills", "/connectors", "/channels", "/plugins"], audience: "all", icon: "sliders", section: "primary", drawer: "row" }`
  placed after `automations`; `channels`, `plugins`, `settings` leave `NAV` (their routes stay in
  `NAV_HREFS` through `personalize.routes` and `ORG_SETTINGS_HREFS`); `skills-connectors` is
  removed. Drawer: the `row` entries come first in `primaryExtensions`; `more` holds Files,
  Devices and the org's other plugin pages; `moreLabel` 文件、设备… / Files, devices…
- Gear: `sidebarOrg` sets `settingsHref: "/settings/organization"` for member and admin levels,
  none for guests.

- [ ] **Step 1: Write the failing tests:**
  `it("primary: agents, automations, personalize, then plugin pages")` per level (guest has no
  automations; personalize leads guests to /connectors);
  `it("more: plugin pages, then files, devices, evals (admin)")`;
  `it("personalize is current on /skills, /connectors, /channels, /plugins and their details")`;
  `it("the gear links to org settings for members and admins, not guests")`;
  `it("the drawer's first level has 个性化 after the sections; more has files and devices")`.
- [ ] **Step 2:** run the two test files → FAIL.
- [ ] **Step 3: Implement.** Add `drawer: "row"` to the item type; `useDrawerNav` maps `row`
  items to the first-level rows before the org's primary pages.
- [ ] **Step 4:** run → PASS; `pnpm check:web-ui`, `pnpm check:i18n` → PASS.
- [ ] **Step 5: Commit** `feat(web): 个性化 in the sidebar, the org settings gear, the new More`.

### Task W1.3: Skills and Connectors inside the 个性化 section nav

**Files:**
- Create: `apps/web/src/components/personalize-nav.ts`
- Modify: `apps/web/src/app/(app)/skills/view.tsx`, `apps/web/src/app/(app)/connectors/view.tsx`
- Delete: `apps/web/src/lib/skills-connectors-tabs.ts` (and its test, if any)
- Modify: `apps/web/src/components/shell/path.ts` (path word `personalize`)
- Test: `apps/web/test/personalize-nav.test.tsx` (new), the skills / connectors view tests

**Interfaces:**
- Consumes: W1.1 `ListPage.sectionNav`.
- Produces: `PERSONALIZE_HREFS = ["/skills", "/connectors", "/channels", "/plugins"] as const`;
  `usePersonalizeNav(): SettingsNavGroup[]` — one group 个性化; admin: all four; member: skills,
  connectors (channels and plugins join in W2.2); guest: connectors.

- [ ] **Step 1: Write the failing tests:**
  `it("lists the sub-pages by level")`; skills view `it("renders inside the section nav with its head, filter and cards")`;
  connectors view `it("keeps its scope tabs in the content column")`; both
  `it("has no Skills | Connectors head tabs")`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement**: pass `sectionNav={{ nav: usePersonalizeNav(), active: "skills" }}`
  (resp. `"connectors"`), drop `tabs: skillsConnectorsTabs(...)`, path
  `[...scope, pw("personalize"), pw("skills")]`. Everything else in the views stays as it is.
- [ ] **Step 4:** run → PASS; visual baselines that change are rendered by the `visual-update`
  workflow on the PR.
- [ ] **Step 5: Commit** `feat(web): skills and connectors under 个性化`.

**Wave W1 gate:** `pnpm verify --fast`, the changed design and web tests, review of the wave
(standard tier).

---

## Wave W2 — Channels, Plugins, member views (after #46 batch 4 merges; rebase on it; one PR)

### Task W2.1: Channels and Plugins inside the section nav

**Files:**
- Modify: `apps/web/src/app/(app)/channels/view.tsx`, `apps/web/src/app/(app)/plugins/view.tsx`
- Test: their view tests

- [ ] **Step 1: Failing tests:** channels `it("renders inside the section nav with 全部 / 出错 in the column")`;
  plugins `it("keeps 已安装 / 市场, the search on the tabs row, the table and deployment extensions")`.
- [ ] **Step 2:** run → FAIL. **Step 3:** add `sectionNav` (active `channels` / `plugins`) and the
  path word; nothing else changes. **Step 4:** run → PASS.
- [ ] **Step 5: Commit** `feat(web): channels and plugins under 个性化`.

### Task W2.2: Member views of Channels and Plugins; the switch

**Files:**
- Modify: `apps/web/src/app/(app)/channels/view.tsx`, `channels/new/*`, `channels/[id]/*`
- Modify: `apps/web/src/app/(app)/plugins/view.tsx`, `plugins/[name]/*` (read-only for members)
- Modify: `apps/web/src/components/AgentChannels.tsx` (members see their agent's connections;
  接入渠道 when they own the agent and the switch is on)
- Modify: `apps/web/src/components/personalize-nav.ts` (members: all four)
- Modify: `apps/web/src/app/(app)/settings/organization/view.tsx` (a section 渠道 with the
  switch 成员可以接入渠道 / Members can connect channels; read-only for members)
- Modify: route table prefetch for `/channels` and `/plugins` (member level)
- Test: the view tests above, `apps/web/test/personalize-nav.test.tsx`

- [ ] **Step 1: Failing tests:** channels as member `it("lists every connection; opens only their own; 接入渠道 picks only owned agents")`,
  `it("hides 接入渠道 with the switch off")`; plugins as member
  `it("reads the table without switches, upload, market tab, defaults or previewers")`;
  AgentChannels `it("a member owner sees the section and 接入渠道")`; settings
  `it("an admin toggles 成员可以接入渠道; a member reads it")`.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement with `useWorkspace({ min: "member" })` on both
  pages; admin-only parts gated by `canUpdateOrg` / level. **Step 4:** run → PASS.
- [ ] **Step 5: Commit** `feat(web): members use channels and read plugins`.

### Task W2.3: Touch rules and guests

**Files:**
- Modify: the channels / plugins views (no page-level `desktopOnly`; admin config actions keep
  `data-desktop-only`)
- Test: `apps/web/test/compact-shell.test.tsx`, route-table tests

- [ ] **Step 1: Failing tests:** `it("on touch members read channels and plugins")`;
  `it("on touch the plugin upload and config actions are hidden")`;
  `it("a guest gets no-access on /channels and /plugins and no prefetch")` (Review Focus 5).
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** `feat(web): channels and plugins on touch`.

### Task W2.4: Delete the prototype

**Files:**
- Delete: `apps/web/src/dev/catalog/workspace-nav-prototype.tsx`
- Modify: `apps/web/src/dev/catalog/index.tsx`, `routes.tsx` (remove `pages/proto-nav-*`)
- Modify: the spec's prototype line ("removed in W2.4")

- [ ] **Step 1:** delete and unregister; **Step 2:** `pnpm typecheck`, `pnpm check:web-ui` → PASS.
- [ ] **Step 3: Commit** `chore(web): remove the workspace nav prototype`.

**Wave W2 gate:** rebase on `origin/main` after #46 batch 4; `pnpm verify --fast`; changed tests;
review of the wave.

## Wave W3 — Admin configuration absent on touch (after W2; one PR)

Maintainer decision 2026-12-05 (「手机上可以没有管理员的配置操作」): on a touch device the admins'
configuration actions on the 个性化 pages are absent, not disabled. Members' own actions stay.

### Task W3.1: Design — desktop-only actions

**Files:**
- Create: `packages/design/src/shell/desktop-only.tsx` (`DesktopOnly`, the filters)
- Modify: `page-header.tsx`, `card-grid.tsx`, `object-list.tsx`, `empty-state.tsx`,
  `styles/touch.css`, `shell/index.ts`; `docs/design/spec.md` §6.72
- Test: `packages/design/test/desktop-only-actions.test.tsx`

- [x] `desktopOnly` on head, card, row, menu and empty-state actions; `DesktopOnly` with an
  optional `fallback` for other content. The pointer decides (`TOUCH_QUERY` / `useTouch`). The
  server render marks desktop-only content for CSS; after hydration a touch device does not
  mount it.

### Task W3.2: The 个性化 pages

**Files:** the skills, connectors, channels (list and detail) and plugins views,
`ComponentSwitch.tsx` (`desktopOnly` option), `PluginSwitch.tsx` (`rowActions` passes it on),
`ConnectionActions.tsx` (`connectorAdminItem`).
**Tests:** `channels.test.tsx`, `catalog-pages.test.tsx`, `skills.test.tsx`,
`connectors.test.tsx` (absent on touch, present with a fine pointer).

- [x] Mark each admin configuration action. The PR body lists them.

### Task W3.3: The admin channel form on touch (follow-up)

**Files:**
- Modify: `channels/new/view.tsx` (the admin path: `DesktopOnly` with the notice as fallback),
  `AgentChannels.tsx` (an admin's "Connect channel" desktop-only)
- Create: `components/shell/desktop-only-notice.ts` (`useDesktopOnlyNotice`, shared with
  `AppFrame`)
- Test: `channels.test.tsx`, `agent-page-sections.test.tsx`

- [x] On touch an admin gets the notice on `/channels/new` and no "Connect channel" on the agent
  page; a member's form and their own "Connect channel" stay. The connection detail was already
  covered in W3.2.

## Order and PRs

| Wave | Starts | Depends on | PR |
|---|---|---|---|
| K | now | — | `feat/workspace-nav-kernel` |
| W1 | now, parallel to K (disjoint files) | — | `feat/workspace-nav-web` |
| W2 | after #46 batch 4 merges | K, W1 merged | `feat/workspace-nav-channels-plugins` |
| W3 | after W2 | W2 | `feat/workspace-nav-touch-actions` |

Each PR: `pnpm verify --fast` plus its changed tests, CI green, not merged by the implementer.
