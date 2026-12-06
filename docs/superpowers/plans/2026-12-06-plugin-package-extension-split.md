# Plugin package and extension: two pages — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking. In this repository, plan the execution first with the
> `wave-planned-subagent-development` skill. Nothing here crosses a trust boundary or changes a
> migration; member read views (W-org) only use kernel projections that already exist, so the
> review checks they request nothing admin-only.

**Start gate:** do not start before core#1533 (the full-width tab row in section-nav layouts,
another agent) merges: it touches the `/plugins` pages. Rebase each wave on `origin/main` after a
fresh `git fetch`; run `pnpm verify --fast` against that fresh `origin/main`.

**Goal:** The plugin page shows only the package (contents, declared permissions and approvals,
versions and upgrade, scope); every extension is configured on its own page at
`/admin/plugins/extensions/<name>` and `/plugins/extensions/<name>`, drawn from one skeleton.

**Architecture:** Web only, plus one kernel field. The existing deployment extension pages become
the extension pages for every extension (no forward to a tab); the plugin pages drop their 扩展 tab
and redirect `?tab=extension` there. The link helpers in `lib/plugin-surface.ts` move every entry
at once, so no capability page (模型, 登录方式, 渠道, overview, inbox) changes. The design package
made a `DetailPage` stack its `FormSection`s at every count (reverted 2026-12-06).

**Tech Stack:** NestJS (kernel), Next + TanStack Query + `@capybara-hq/design` (web), vitest.

**Spec:** `docs/superpowers/specs/2026-12-06-plugin-package-extension-split-design.md` (approved
2026-12-06, decisions 1–7). Prototype: `/dev/ui/pages/proto-pkg-index`
(`apps/web/src/dev/catalog/package-extension-prototype.tsx`, deleted in Wave F), the visual reference except its 模型
view (decision 7); deleted in Task F2.

## Global Constraints

- Pre-0.1.0: change formats directly; no compatibility layer beyond the `?tab=extension`
  redirects. A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- **No edit to the models pages** (decision 7): `app/(app)/admin/models/**`,
  `app/(app)/settings/models/**`, `components/ModelServiceSheet.tsx`,
  `components/OrgModelProviders.tsx` stay untouched; their links change only through
  `lib/plugin-surface.ts`. Their tests may change only where they assert an old href.
- Don't touch the section-nav tab row (core#1533).
- Neither kernel nor web branches on a plugin or extension name; the skeleton is generated from
  `provides`, `x-ui.capability`, guide `capability` and kernel state (spec §3 table).
- Section order: 运行状态 / 扩展状态 → one section per provided capability (panel, fields, its
  guides, links) → 配置 → 接入指南 → 扩展详情. One name 配置 on both levels; 共用设置 is gone (#1510).
- zh copy: 智能体, 平台, 超级管理员; never 企业 or the Latin word `agent`. Every new string in
  `apps/web/messages/zh.json` and `en.json` (`pnpm check:i18n`), added in Wave W1 only.
- Pages: template + design components, no styles; one section kind per tab (`findMixedSections`);
  admin config actions keep `desktopOnly` on touch.
- Each PR: a changeset on `@capybara-hq/capybara` (patch) naming the user-visible change.
  `@capybara-hq/design` and `@capybara-hq/web` are private. No SDK change (the guide
  `capability` field is in the SDK since 0.1.0-rc.105), so no `gen:sdk-api`.
- Commits: Conventional Commits, body ≤ 100 chars per line, trailer
  `Co-Authored-By: Capybara <noreply@capybarahq.com>`. PR bodies end with
  `🤖 Generated with [Capybara](https://github.com/capybara-hq/core)`.

## Review Focus

1. **An old link** `/admin/plugins/<id>?tab=extension&from=inbox#capability-directory` lands on
   `/admin/plugins/extensions/<name>?from=inbox#capability-directory` (query and hash kept), and
   the org's `/plugins/<id>?tab=extension` likewise. Tests in W-platform P2 and W-org O2.
2. **A member** opens `/plugins/<id>` and `/plugins/extensions/<name>`: no switch, no config, no
   permissions, no request to an admin-only route (route-table prefetch included). Test in O1, O3.
3. **A plugin shipping no extension** still opens its package page; one whose extension several
   plugins ship links to the shared extension page from 组件. Tests in P2, O2.
4. **The skeleton for a made-up extension** (`acme-thing`, `provides: ["thing@1"]`, two unhinted
   fields, one guide naming `thing@1`) draws 运行状态 · Thing (fields + guide) · 扩展详情 on both levels;
   no section title or branch keys on the name. Test in W1.
5. **Decision 7** covers the models pages' content and entries only: a models detail page
   keeps the template layout rule (Wave D reverted 2026-12-06).

---

## Wave K — Kernel: the guide's capability (one PR, parallel with D)

### Task K1: `capability` on rendered setup guides

**Files:**
- Modify: `packages/kernel/src/extensions/plugin-guides.ts` (`RenderedSetupGuide.capability:
  string | null`, set from the manifest guide for `extension-deployment`, null elsewhere)
- Modify: `packages/kernel/src/platform/ops/extensions-admin.ops.ts` (`extensions.platform-guides`
  description names the field; the descriptions and the handoff title stop saying "the plugin's
  Extension tab": "the extension's page")
- Test: `packages/kernel/test/setup/deployment-checks.http.test.ts` (a guide with `capability`
  returns it; one without returns null), `packages/kernel/test/platform/setup-ops.test.ts` if it
  snapshots the op output

- [ ] Write the failing test, run it red: `pnpm exec vitest run packages/kernel/test/setup/deployment-checks.http.test.ts`.
- [ ] Add the field where the guide is rendered (next to `template` / `templates`).
- [ ] Update the op text; `pnpm check:platform-ops`; `platform-parity.test.ts` passes.
- [ ] Changeset; PR "feat(kernel): name a deployment guide's capability (#1509)".

---

## Wave D — Design: a DetailPage stacks its sections (one PR, parallel with K) — REVERTED 2026-12-06

Shipped in core#1540, then reverted at the maintainer's word: the template keeps "fewer than three
sections stack, three or more two columns". Later waves must not rely on one-column detail pages.

### Task D1: the template rule

**Files:**
- Modify: `packages/design/src/templates/section-layout.ts` (`formSectionLayout` returns `stacked`
  for `data-template="DetailPage"` as for `SettingsPage`; `assertSectionGroups` skips it)
- Modify: `packages/design/src/styles/templates.css` (the three "Columns by count" rules exclude
  `[data-template="DetailPage"]`)
- Modify: `packages/design/src/templates/form-page.tsx` (FormSection doc comment)
- Modify: `docs/design/spec.md` §5.3 "Columns by count" and §5.2 (the DetailPage exception next to
  SettingsPage's)
- Test: `packages/design/test/section-layout.test.tsx` (red first: a DetailPage with three sections
  is `stacked`; a FormPage with three stays `columns`)
- Test: `apps/web/test/device-page.test.tsx` ("概览 is sections in columns" becomes stacked)

- [ ] Red test, then the rule; `pnpm exec vitest run packages/design/test/section-layout.test.tsx apps/web/test/device-page.test.tsx`.
- [ ] Render every DetailPage route with three or more sections and list the moved ones in the PR
  (expected: the extension pages, the device page's 概览, plugin pages under `/p/**` that use a
  DetailPage, `/admin/models/<plugin>` and `/settings/models/<plugin>` if they hold three or more
  sections; restacking them is accepted, maintainer 2026-12-06).
- [ ] Changeset; PR "feat(design): a detail page stacks its sections at every count"; the
  `visual-update` workflow renders the moved baselines (list below).

---

## Wave W1 — Web: shared links, skeleton and strings (one PR, after K and D merge)

### Task W1.1: links and the route table

**Files:**
- Modify: `apps/web/src/lib/plugin-surface.ts` (`adminExtensionHref` / `extensionHref` always the
  extension page; fold in `adminDeploymentExtensionHref` / `deploymentExtensionHref`; drop
  `EXTENSION_TAB`, the canonical branch, the extension case of the tab types;
  `ADMIN_PLUGIN_TABS = ["components", "permissions", "versions", "scope"]`, `orgs` parses as
  `scope`; org tabs `overview | components | permissions | versions`)
- Modify: `apps/web/src/components/plugins/PluginStatus.tsx` (status links to the extension page)
- Modify: `apps/web/src/lib/query/routes.ts` (prefetch the extension reads on the extension page
  routes, drop the `?tab=extension` steps; open `/plugins/<id>` and `/plugins/extensions/<name>`
  to members with member-safe reads only)
- Modify: every importer of the removed names (compile-driven; models files only if an import
  name changes, never their behaviour)
- Test: `apps/web/test/query-routes.test.ts`, `apps/web/test/model-setup.test.tsx`,
  `apps/web/test/extensions-switch.test.tsx`, `apps/web/test/login-method-sheet.test.tsx`,
  `apps/web/test/catalog-pages.test.tsx` (href expectations only)

- [ ] Change the expectations first (red), then the helpers; `pnpm typecheck`.

### Task W1.2: the skeleton

**Files:**
- Modify: `apps/web/src/lib/capability-sections.ts` (`shared` and `config` become one group
  `config`, titled 配置; a point named by a guide's `capability` gets a section)
- Modify: `apps/web/src/components/plugins/ExtensionCapabilitySection.tsx`,
  `apps/web/src/components/plugins/capability-frame.tsx` (a capability section draws its guides
  after its fields and before its links)
- Modify: `apps/web/src/lib/setup-guides.ts` (`capability: string | null` in the mirror)
- Test: `apps/web/test/capability-sections.test.ts` (Review Focus 4; one 配置 name; guide placement)

### Task W1.3: shared parts and strings

**Files:**
- Create: `apps/web/src/components/plugins/PackagePermissions.tsx` (运行位置, 声明的权限 grouped as the
  confirm page groups them, and, for the platform, 各版本的批准 from the permission inventory;
  `audience: "platform" | "org"`)
- Modify: `apps/web/src/components/plugin-contents/from-manifest.ts`, `PluginContents.tsx`,
  `rows.tsx` (an `extension` slot: state words and the link to the extension page)
- Modify: `apps/web/messages/zh.json`, `apps/web/messages/en.json` (every string of W-platform and
  W-org: tab labels 权限 / 范围, 扩展 badge, 「插件包 X 中的扩展」, 运行方式, 插件包, the newer-version line,
  the "follows the package" caption, 打开扩展页, 「运行在 vX 的授权下」, member lines; remove the
  共用设置 and Extension tab keys when W-platform / W-org drop their last use)
- Test: `apps/web/test/package-permissions.test.tsx` (new, in the web project)

- [ ] Changeset; PR "feat(web): one extension page skeleton and package page parts (#1530)".

---

## Wave W-platform and Wave W-org (two PRs in parallel, after W1; disjoint files)

**Already done in W1 (core#1553).** Dropping the extension case of the tab types (W1.1) left
neither plugin page compiling with its extension tab, so W1 took these items from P2 and O2:

- both plugin pages lost their extension tab, and `?tab=extension` is redirected to the extension
  page with query and hash (`retiredTabTarget`). The admin extension page no longer forwards;
- the admin plugin page has tabs 组件 · 权限 · 版本 · 范围 (`?tab=orgs` reads as 范围). 权限 renders
  `PlatformPackagePermissions`, and its prefetch reads the permission inventory on `?tab=permissions`;
- the delete confirm's "open extension" link goes to the extension page;
- the components tab's extension row links to the extension page (only while the extension is on
  the deployment);
- the org plugin page shows the overview only, with no tab row. Its 扩展 fact links to the
  extension page;
- both extension pages name the package in the head (「插件包 X 中的扩展」). The org page names the
  extension after its package when it has no display name, and says when the package's install
  failed;
- the Platform tool's `plugins.update` handoff and the e2e specs open the extension page.

**Left for the waves.**
- P2: the 范围 tab (`OrgsTab`) still draws the directory columns (move them to P1's page); the
  facts' 权限 row with 待确认; 版本's 状态 and 权限变化 columns; the admin plugin page's leave guard,
  which only tab switches used.
- O2: the tabs 组件 · 权限 · 版本, and the overview sections. The org contents' `extension` slot
  exists in `fromOrg` but is not wired yet.
- O1 and O2: open the members' reads in the view and in the route-table prefetch together
  (AGENTS.md: `/plugins/**` is gated in both). W1 kept both org routes admin-only.
- Guide points on the org extension page: none. The only extension guides are `extension-deployment`
  guides, which only the platform renders (`deploymentGuidesQuery`). The org page draws no extension
  guides, so `OrgExtensionTab` passes no guide points.

### Task P1 (W-platform): the platform extension page

**Files:**
- Modify: `apps/web/src/app/(app)/admin/plugins/extensions/[name]/view.tsx` (no forward; head:
  path `平台 / 插件 / <package> / 扩展` or `平台 / 插件 / <name>`, 扩展 badge, description, ⋯ 清空配置 /
  卸载扩展 (disabled with its reason while enabled); loading shape)
- Modify: `apps/web/src/components/plugins/PlatformExtensionTab.tsx` (no 升级; 运行方式 and 插件包 in
  the KeyValue, the newer-version line, the caption; uninstall and clear move to the head; 各组织的同步
  after 通讯录 for every directory extension; 扩展详情 links to the package's 权限 tab)
- Modify: `apps/web/src/components/plugins/DirectoryOrgs.tsx` (used by the extension page only)
- Test: `apps/web/test/admin-extensions.test.tsx`, `apps/web/test/platform-extension-capabilities.test.tsx`,
  `apps/web/test/admin-extension-db-login.test.tsx`

### Task P2 (W-platform): the platform package page

**Files:**
- Modify: `apps/web/src/app/(app)/admin/plugins/[itemId]/view.tsx` and `page.tsx` (tabs 组件 · 权限 ·
  版本 · 范围; `?tab=extension` → `router.replace` to the extension page with query and hash; the
  facts' 权限 row with 待确认; 版本's 状态 and 权限变化 columns; 范围 without directory columns; the
  delete confirm's "open extension" goes to the extension page)
- Test: `apps/web/test/admin-ssr.test.tsx`, `apps/web/test/admin-plugin-orgs-directory.test.tsx`
  (the directory columns move to P1's page)

### Task P3 (W-platform): catalog fixtures

**Files:** `apps/web/src/dev/catalog/super-admin-pages.tsx`, `routes.tsx` entries `pages/platform-*`
(rename `platform-plugin-extension` → `platform-extension`; add `platform-plugin`,
`platform-plugin-permissions`), `apps/web/visual/responsive.spec.ts` if it lists them.

### Task O1 (W-org): the org extension page

**Files:**
- Modify: `apps/web/src/app/(app)/plugins/extensions/[name]/view.tsx` (members allowed; head path
  `<org> / 个性化 / 插件 / <package> / 扩展`)
- Modify: `apps/web/src/components/plugins/ExtensionTab.tsx` (`OrgExtensionTab` read-only for
  members: state words, capability panels' member lines (渠道: own connections and 接入我的智能体 while
  `channelsMemberConnect` is on), no config, no permissions; 扩展详情 links to the package)
- Test: `apps/web/test/org-extension-capabilities.test.tsx`, `apps/web/test/extensions-switch.test.tsx`
  (member cases; Review Focus 2)

### Task O2 (W-org): the org package page

**Files:**
- Modify: `apps/web/src/app/(app)/plugins/[itemId]/view.tsx`, `page.tsx` (members allowed; tabs
  概览 · 组件 · 权限 (admins) · 版本 (own uploads); `?tab=extension` redirect; 概览 all `FormSection`s:
  插件状态 (switch for admins, state for members) with 打开扩展页, 详情, installs, connectors)
- Test: `apps/web/test/catalog-pages.test.tsx`, `apps/web/test/org-plugin-upload.test.tsx`

### Task O3 (W-org): catalog fixtures and roles

**Files:** `apps/web/src/dev/catalog/admin-pages.tsx`, `member-pages.tsx`, `routes.tsx` entries
`pages/org-*` and `pages/member-*` (rename `org-plugin-extension` → `org-extension`; add
`member-plugin`, `member-extension`); `apps/web/test/roles.test.tsx` (member routes).

`routes.tsx` is touched by P3 and O3: P3 edits only `pages/platform-*` lines, O3 only
`pages/org-*` / `pages/member-*` lines; whoever merges second rebases.

- [ ] Each PR: changeset; PR titles "feat(web): the platform extension and package pages (#1530)"
  and "feat(web): the org extension and package pages, readable by members (#1530)".

---

## Wave F — Wording and clean-up (one PR, last)

### Task F1: skills and specs

**Files:**
- `.agents/skills/writing-web-ui/SKILL.md` (the `/admin/plugins/**` line: the extension page holds
  run state and config; the plugin page holds the package)
- `.agents/skills/writing-kernel-api/SKILL.md` (`catalog*` row), `.agents/skills/writing-extensions/SKILL.md`,
  `.agents/skills/writing-extension-ui/SKILL.md` (every "Extension tab")
- `docs/superpowers/specs/2026-11-05-plugin-component-management-design.md` (the line "Its
  Extension tab holds deployment status, permissions and config": superseded, pointing here),
  `docs/superpowers/specs/2026-12-04-multi-capability-extension-page-design.md` (a note: 共用设置 →
  配置, guides in their capability, the page is the extension page)
- AGENTS.md: no change (`pnpm check:agent-docs-budget` stays green).

### Task F2: remove the prototype

**Files:** delete `apps/web/src/dev/catalog/package-extension-prototype.tsx`; remove its lines from
`apps/web/src/dev/catalog/index.tsx` and `routes.tsx`.

- [ ] PR "docs: the plugin and extension pages in the skills (#1530)"; closes #1530, #1509, #1510.

---

## Visual baselines that move

Rendered by the `visual-update` workflow only (never locally). Expected:

| Wave | Baselines (`apps/web/visual/*-snapshots`) |
|---|---|
| D | `responsive-platform-plugin-extension`, `responsive-platform-deployment-extension`, `responsive-platform-slack-extension`, `responsive-org-plugin-extension`, `responsive-org-deployment-extension`, `responsive-org-slack-extension` (1440, maybe 768; dark and light); any other DetailPage route the D1 render finds |
| P | the platform extension routes again (head, ⋯ menu, no 升级, 运行方式 row), new `responsive-platform-extension`, `responsive-platform-plugin`, `responsive-platform-plugin-permissions`; `responsive-platform-plugin-extension` is removed |
| O | `responsive-org-plugin` (tabs, 概览 sections), new `responsive-org-extension`, `responsive-member-plugin`, `responsive-member-extension`; `responsive-org-plugin-extension` is removed |
| — | `templates-detail` (no `FormSection`s: no move), the 模型 detail pages (re-rendered if the D rule restacks them; their content must not change), `plugin-full-access-disclosure`, `admin-permission-inventory` (links only: no move) |

## Test plan summary

- Kernel: K1 integration. Design: D1 unit. Web: jsdom per task (redirects with query and hash,
  hrefs, skeleton order for made-up extensions, one 配置 name, guide placement, member read-only
  views, prefetch gating), `findMixedSections` and `findNestedBoxes` on every changed page.
- Each PR runs `pnpm verify --fast` against a fresh `origin/main` and the changed tests; CI is the
  gate.
