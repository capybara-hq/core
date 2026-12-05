# Extension permission confirm page: mockups (2026-12-05)

> **This copy** keeps only what the maintainer approved (issue #1512): option A (`a-*.png`) and the
> entry points (`entry-*.png`). The other options (B, C), the renders of today's page
> (`current-*`), `proposed.css`, the HTML files and the render sources under `_render/` are not
> part of this copy, so the "Regenerating" section and the file lists of B and C below refer to
> files that are not here. The design follows
> [the option A spec](../../specs/2026-12-05-permission-confirm-option-a-design.md).

Route: `/admin/plugins/extensions/:name/permissions`. Current view:
`apps/web/src/app/(app)/admin/plugins/extensions/[name]/permissions/view.tsx` (`WizardPage` with one
step), which renders `components/plugins/review/PermissionReview.tsx` over the kernel's
`PermissionReviewView` (`GET /api/v1/admin/extension-permissions/:name/review`, web type
`ExtensionPermissionReview` in `lib/permission-review.ts`).

How these were made: every page is a server render of the real `@capybara-hq/design` components
(`packages/design/src`), in the admin `AppShell`, styled by the real `styles/index.css` in the light
theme. The only extra CSS is `proposed.css`: the two new design pieces the options need, written
with tokens and size-class widths only. Fixture data (`_render/data.ts`) has the shape of the
review response, with keys from `permissionKeys()`, risks from `PERMISSION_CATALOG` and forcing
keys from `executionDecision()`. The browser fixture reconstructs rc.27's declarations (26 tools,
10 HTTP routes, an embed, 3 device-access keys); its purpose sentences are written for the mockup,
grouped the way `covers` purposes repeat. Screenshots come from headless Chromium at 1280×800,
768×1024 and 390×844. `*-full.png` uses a 2400 px tall window so the whole column shows. I checked
every screenshot for overflow, clipping and overlap.

## Problems (as seen on prod, browser rc.27)

`current-browser-{1280,768,390}[-full].png` render today's page with the same data.

1. **Repetition hides what matters.** 常规 is a flat list of 26 `permissions.tools:*` rows, each
   with the key and a purpose that repeats (4 sentences across 26 rows). 敏感 does the same with 14
   rows. The full-access part, the one thing that needs a decision, is a single line at the top.
2. **The consent is far from the decision.** The ActionRow is pinned to the window bottom from 600
   up and sticky on compact, so 批准 is always visible. The checkbox, though, sits in the middle of
   the page and scrolls away. Once you have read down to the long list, 批准 stays disabled and
   nothing next to it says why.
3. **The top notice describes the host, not the plugin.** 「服务器隔离当前可用。」 is the host's state
   (`isolation`). For browser it suggests isolation, but browser runs in the kernel process because
   of its forcing keys (`execution.realms.server`). The page never says that plainly.

## What all three options share

- **运行位置 replaces the host notice.** It has one row per realm (服务器 and 浏览器 always, 设备
  only when it has full access). Each row gives the placement in words: 在内核进程中运行，未隔离 /
  在隔离进程中运行 / 没有服务端代码; 在应用页面中运行，未隔离 / 没有客户端代码. A full-access
  realm adds a sentence on what that means and why: its forcing keys counted by family (HTTP 路由 ·
  10 项, 嵌入页面, 设备访问 · 3 项, 提供 context@1（该扩展点还没有隔离形式）, 客户端代码, 界面组件
  · 4 项). The host state shows only where it changes the meaning: 「平台的服务器隔离可用，但这个插件
  仍会在内核进程中运行。」 for an in-process plugin; a `failing` or `not_configured` host becomes a
  reason (`host.no-isolation`) or an 不可用 mark.
- **Rows are grouped by identical purpose, then by family.** Each row has the family as its title,
  `N 项 · M 种用途` as its code, the purpose in prose, and the short keys in faint mono that wrap
  per key (`browser_click`, `POST /ui/stream-ticket`). The kernel-written
  `execution.full-access:*` rows are left out of the tiers, because 运行位置 already shows them.
- **Only the tiers that need reading are open.** 完全访问 / 资源管理 / 敏感 are open under
  需要注意的权限. 常规 and 信息 are closed `Disclosure`s whose summary counts entries and purposes
  (「常规 · 26 项，4 种用途」). For browser that turns 41 rows into 3 open families plus 1 closed
  line.
- **One acknowledgement sentence names every realm**: 「我确认授予服务器和浏览器完全访问权限。」 (en:
  "I acknowledge full access to the server and the browser."). It sends `realms` = all of
  `review.acknowledge`, as today. A plugin with nothing to acknowledge (todo) has no checkbox, and
  批准 is enabled at once. A blocked revision (`missing_purposes`) shows a `fail` Callout, keeps the
  review readable, and puts 「此版本不能批准」 where the consent would be.
- The four cases: browser (server only), memory (server + browser), collab (isolated server,
  browser full access), todo (isolated, nothing to acknowledge).

## Option A: one column, risk-first, consent in the ActionRow (recommended)

Files: `a-browser-*`, `a-browser-open-*` (常规 opened), `a-memory-*`, `a-collab-{1280,390}`,
`a-todo-{1280,390}`, `a-blocked-1280`.

The page is a `WizardPage` (one step) with four cards in order: 运行位置, 需要注意的权限, 其他权限
(a todo-like plugin with nothing to read gets one 权限 card, opened), 来源 (publisher, org scope,
client code size, version). The acknowledgement moves into the **ActionRow's left slot**, right
beside 批准.

| Class | Rules |
|---|---|
| Expanded ≥ 841 | Full sidebar. Content column at the content width. The ActionRow sits at the window bottom with the consent on the left and 取消 · 批准 on the right. It grows to two lines only if the sentence wraps. |
| Medium 600–840 | Rail sidebar, same column. The ActionRow is the same and the consent still fits on one line at 768. |
| Compact < 600 | One scroller. The sticky ActionRow stacks: consent line (body size, 44 px tap height from the checkbox), then 取消, then a full-width 批准. Realm rows and family rows wrap their prose. Tiers stay closed `Disclosure`s. The ActionRow costs about 150 px of an 844 px window. |

Trade-offs: the smallest change, and it reads top to bottom in risk order. The consent is always
visible next to the button, so problem 2 goes away at every size. A downside is that 运行位置
and 敏感 both list the forcing keys: one as counts, the other with purposes. That is deliberate,
since one explains placement and the other explains use, but it is some repetition.

## Option B: realm-first with a summary aside

Files: `b-browser-*`, `b-memory-1280`.

The main column has one card per full-access realm: 「服务器：在内核进程中运行，未隔离」 with the
explanation and **the forcing permissions themselves, grouped by purpose**. Next come
「其他需要注意的权限」 (the attention keys that are not forcing keys, if any) and 其他权限
(closed). A 300 px **审批摘要** aside holds placement per realm, counts per tier and the 来源 facts.
The consent stays in the ActionRow, as in A.

| Class | Rules |
|---|---|
| Expanded ≥ 841 | Two columns: content plus a 300 px aside (`layout.properties`), sticky under the head. |
| Medium 600–840 | One column. The aside becomes the first card, full width, not sticky. |
| Compact < 600 | Same as medium. The summary card is first and the realm cards follow; the sticky ActionRow stacks as in A. The summary takes most of the first screen (see `b-browser-390.png`), so a real build should fold it into a `Disclosure` on compact. |

Trade-offs: it answers "why is this not isolated" with the actual permissions in one place, and
nothing is listed twice. However, it needs a new template form (an aside beside a centred column;
`Body`'s inspector is a right pane that turns into a sheet below 1280, which is the wrong behaviour
for a summary), and the summary repeats numbers the column already shows. Isolated plugins (todo)
fall back to A's 运行位置 card, so the page has two shapes.

## Option C: one step per realm, then the permissions

Files: `c-browser-1-{1280,768,390}` (step 1), `c-browser-2-1280[-full]` (last step),
`c-memory-2-390` (memory, step 2 of 3).

A `WizardPage` with real steps: one per realm in `review.acknowledge` (「服务器完全访问」,
「浏览器完全访问」), then 「权限与批准」. Each realm step explains the placement, lists its forcing
permissions with their purposes, and ends with its own checkbox; 下一步 is disabled until it is
checked. The last step is A's column with 批准. With nothing to acknowledge (todo) there is a
single step and no step bar.

| Class | Rules |
|---|---|
| Expanded ≥ 841 | Step bar under the head. Each realm step is short, so the checkbox sits close to 下一步. |
| Medium 600–840 | Same. |
| Compact < 600 | The step bar becomes the 「1 / 2」 count (existing WizardPage behaviour). The sticky ActionRow stacks 取消 · 上一步 above 下一步 / 批准. |

Trade-offs: it forces a deliberate read per realm and keeps the consent beside its explanation
with no new components at all. However, it costs a click per realm (memory takes 3 steps), the
step count changes from plugin to plugin, and the per-realm checkboxes duplicate what one sentence
does. A review that is mostly reading turns into navigation.

## Recommendation

**Option A.** It fixes all three problems with the least new design surface: one new ActionRow
prop and a view-model change in the web. It keeps one page shape for all four cases, and on
compact it degrades into the existing sticky ActionRow. Option B's realm-first card is worth
borrowing later as the body of the 运行位置 row, if reviewers want the forcing permissions' purposes
next to the placement.

## Entry points (in A's language)

Files: `entry-pending-{1280,768,390}`, `entry-extension-tab-{1280,768,390}`,
`entry-extension-tab-missing-1280`.

Today a revision held back by the new grant model, while the legacy approval is fine, has no path
to this page. Two places hide it. `AdminExtensionPanels.tsx` shows 批准权限 only for
`status === "pending_approval" || added.length > 0`. The 待确认 page links such a revision to the
plugin page (`inventoryPluginHref`), not to the confirm page.

- **待确认 (`/admin/plugins/pending`)**: one `ObjectRow` per held-back revision. Its `href` and its
  action 「确认权限」 both go to `extensionPermissionConfirmHref(plugin)`. The state word is the
  existing `permissionInventory.status.*` copy: 待确认完全访问权限 (`awaiting_acknowledgement`),
  待审阅 (`missing_grant`, also for a `candidate`), 补充用途后重新发布 (`missing_purposes`; that row's
  action is 「查看」 to the plugin page, since it cannot be confirmed). The description is short
  enough for one line at 390, which `ObjectRow` truncates: 「需要确认服务器完全访问权限」,
  「需要服务器和浏览器完全访问权限」, 「3 项权限缺少用途，需重新发布」. Expanded and medium show the
  state and the action button on the right; compact puts the state in the meta line and the whole
  row is the link.
- **The plugin's 扩展 tab** (`/admin/plugins/[itemId]?tab=extension`): whenever the inventory
  entry needs action (`isPendingRevision`, the same rule the 待确认 page uses), a `warn` Callout
  sits above 部署状态: 「v0.1.0-rc.27 需要服务器完全访问权限。确认前继续运行已批准的
  v0.1.0-rc.26。」 with the action 「确认权限」. `missing_purposes` gets a `fail` Callout without an
  action. 部署状态 adds 待确认 (version · status) and 运行位置 (内核进程，未隔离 / 隔离进程)
  facts. The Callout keeps its tinted bar at every class; on compact it wraps and the button stays
  at the right.

Observed in the existing compact `ObjectRow` (not part of this proposal): the meta line draws a
leading 「·」, and the state word sits right after the version with no separator
(`entry-pending-390.png`). It may be worth a separate look.

## Reuse vs. new

Reused as is: `WizardPage` (and its step bar for C), `Card`, `ItemList` / `ItemListItem` (title,
`code`, `marks`, `meta`, body), `Subsection` with `count`, `Disclosure`, `Badge` (`warn` 完全访问,
default 隔离, `fail` 不可用), `Checkbox`, `Callout` (with `action`), `KeyValue`, `Stack wrap`,
`ListPage` + `ObjectRow`, `DetailPage` + `FormSection`.

New design work:

- **A, B: `ActionRow` `consent` prop.** Checkboxes in the info slot, in ink, letting the row grow
  past 40 px when they wrap; compact stacks them above the buttons (`proposed.css`,
  `.cb-actionrow[data-consent]`). WizardPage passes it through. This is the only design-package
  change A needs.
- **B only: a template aside**, a summary column beside a centred body: sticky from 841, first and
  static below. It is either a WizardPage `aside` prop or a new `ReviewPage` template, plus a
  size-matrix test.
- **Web view model (all options):** group rows by purpose and then family; leave out
  `execution.full-access:*`; count forcing keys per family. Family labels need new zh/en i18n keys
  (`permissionFamily.*`, e.g. HTTP 路由 / HTTP routes, 嵌入页面 / embedded pages, 设备访问 / device
  access). The catalog's `reason` texts are English only.
- **Kernel (small):** the review response does not say where each realm runs when it is *not*
  full access (isolated vs. no code). `executionDecision()` already computes it, so expose
  `placement: { server, browser, device }` (`none | isolated | full-access | unavailable`) beside
  `isolation`. It derives from the revision and the host, so it can stay out of the review hash;
  if it goes into the display, bump `REVIEW_CONTRACT_VERSION`.
- **Copy:** `admin.extensions.approve` gains the placement sentences and the combined
  acknowledgement; `catalog.admin.permissionReview.liveIsolation.*` is no longer shown on this page.

## Regenerating

From `_render/`: link `node_modules` to `../../../../../packages/design/node_modules`, bundle
`pages.tsx` with the repo's esbuild
(`node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild pages.tsx --bundle --platform=node
--jsx=automatic --format=cjs --outfile=out/pages.cjs`), run `node out/pages.cjs` (writes the HTML
here), then `node shoot.cjs [page …]`. The script uses the web app's Playwright, headless Chromium
only, and prints any overflow or clipping it finds.
