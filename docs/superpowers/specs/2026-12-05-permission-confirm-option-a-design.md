# Extension permission confirm page: option A, entry points, in-flow acknowledgement

Date: 2026-12-05. Status: decided by the maintainer (option A of the mockups), issue
[#1512](https://github.com/capybara-hq/core/issues/1512). Mockups (option A and the entry points):
[`docs/superpowers/mockups/2026-12-05-permission-confirm/`](../mockups/2026-12-05-permission-confirm/README.md).
It builds on the extension permission model (plan tasks 1.3a, 1.3d and 1.4a: the revision review,
the per-realm full-access acknowledgement and the `/api/v1/admin/extension-permissions` routes).

## 1. Problem (prod, 2026-12-05)

The super admin's confirm page (`/admin/plugins/extensions/:name/permissions`):

1. lists every standard permission flat (browser rc.27: 41 rows, 3–4 purposes repeated), so the
   full-access and sensitive items drown;
2. puts the full-access checkbox mid-page, where it scrolls away from 批准, and the disabled 批准
   does not say why;
3. opens with 「服务器隔离当前可用。」, which is the host's state, not this plugin's: a full-access
   plugin runs in the kernel process anyway. The page never says per realm where the plugin runs
   and why;
4. has no way in for a revision the new grant model holds back while the legacy approval is fine
   (`awaiting_acknowledgement`, `missing_grant`, `missing_purposes`): the Extension tab shows 批准权限
   only for `pending_approval` or added permissions, and the 待确认 page links such revisions to the
   plugin page;
5. is the only place to confirm after `PUT /api/v1/admin/catalog/items/:id/update`, which takes no
   acknowledgement (the staged-import update already takes `fullAccessAcknowledgement`).

Also, the compact `ObjectRow` meta line starts with a stray 「·」 and runs the state word into the
version (`entry-pending-390.png`).

## 2. Decision: option A

One column ordered by risk, inside the existing `WizardPage` (one step, no step bar). Four cards:

1. **运行位置**: one `ItemList` row per realm. 服务器 and 浏览器 are always listed, 设备 only when it
   has full access. Each row has the realm as its title, a `warn` 完全访问 badge (or a default 隔离
   badge, or a `fail` 不可用 badge) and one sentence for the placement:

   | Placement | 服务器 | 浏览器 | 设备 |
   |---|---|---|---|
   | `full-access` | 在内核进程中运行，未隔离 | 在应用页面中运行，未隔离 | 在设备沙箱之外运行 |
   | `isolated` | 在隔离进程中运行 | 在隔离环境中运行 | (not listed) |
   | `none` | 没有服务端代码 | 没有客户端代码 | (not listed) |
   | `unavailable` | 隔离进程当前不可用，修复前不会运行 | (cannot happen) | (cannot happen) |

   A full-access row adds what that means and why: the forcing keys (`review.display.execution.realms`)
   counted by family (`HTTP 路由 · 10 项`, `嵌入页面`, `设备访问 · 3 项`, `提供 context@1（该扩展点
   还没有隔离形式）`, `客户端代码`, `界面组件 · 4 项`). `host.no-isolation` is a reason of its own
   (「平台没有配置服务器隔离」, with the host guidance link and the `capybara doctor isolation` code
   block that the page shows today). The host's state shows only where it changes the meaning: an
   in-process server realm on a host whose isolation is available says 「平台的服务器隔离可用，但这个
   插件仍会在内核进程中运行。」. The old top Callout (`liveIsolation.*`) goes away.
2. **需要注意的权限**: the tiers 完全访问 / 资源管理 / 敏感 (`fullAccess`, `custodian`, `sensitive`),
   each a heading with its count, then rows grouped by **identical purpose, then family**: the
   family label as the title, `N 项` as its code, the purpose in prose, the short keys (the part
   after the family prefix: `browser_click`, `POST /ui/stream-ticket`) as faint mono that wraps per
   key, and the English `reason` under it in the English UI as today. The kernel-written
   `execution.full-access:*` rows are left out: 运行位置 shows them.
3. **其他权限**: 常规 and 信息 (`standard`, `informational`, plus unknown keys' rows) as closed
   `Disclosure`s whose summary counts entries and purposes (「常规 · 26 项，4 种用途」). A plugin with
   nothing in card 2 gets one card titled 权限 with its disclosures open.
4. **来源**: `KeyValue` facts: publisher evidence, org scope (offered to), client code (files and
   total size, when present), version.

   The full client file list (paths and sizes) stays under the cards, as the client extensions
   spec requires of the permission confirmation.

The upgrade changes block (`permissionUpgradeDiff`) stays, above card 2, when the review has a
previous approval. The destructive migration warnings (legacy `warnings` with their own checkbox)
stay as today, above the cards.

**The acknowledgement moves into the ActionRow.** One sentence names every realm in
`review.acknowledge`: 「我确认授予服务器和浏览器完全访问权限。」 / "I acknowledge full access to the server
and the browser." Checking it sends `fullAccessAcknowledgement { reviewHash, realms: acknowledge }`
as today. No checkbox when `acknowledge` is empty (批准 is enabled at once). A blocked review
(`review.blocked`: missing purposes or unknown keys) shows a `fail` Callout above the cards, keeps
the cards readable, puts the note 「此版本不能批准」 where the consent would be and disables 批准.

Size classes (from the mockup README):

| Class | Rules |
|---|---|
| Expanded ≥ 841 | Full sidebar, the content column at the content width. The ActionRow sits at the window bottom: consent on the left, 取消 · 批准 on the right; it grows to two lines only if the sentence wraps. |
| Medium 600–840 | Rail sidebar, same column and ActionRow; the consent still fits one line at 768. |
| Compact < 600 | One scroller. The sticky ActionRow stacks: the consent line (body size, 44 px tap height from the checkbox), then 取消, then a full-width 批准. Realm and family rows wrap their prose; the tiers stay closed `Disclosure`s. |

The page adapts only through the design package: the page passes `consent` / `note` to the
ActionRow (section 5); it reads no size class.

## 3. Entry points

The rule is the 待确认 page's: an inventory entry needs action when `isPendingRevision(entry)`
(`lib/admin-permission-inventory.ts`).

- **待确认 (`/admin/plugins/pending`)**: a held-back revision's `ObjectRow` `href` and its action
  「确认权限」 go to `extensionPermissionConfirmHref(plugin)`. The state word is the existing
  `permissionInventory.status.*` copy. The description is short enough for one line at 390:
  「需要确认服务器完全访问权限」, 「需要服务器和浏览器完全访问权限」, 「需要审阅权限」,
  「N 项权限缺少用途，需重新发布」. A `missing_purposes` row cannot be confirmed: its action is 「查看」
  to the plugin page (`inventoryPluginHref`).
- **The plugin's 扩展 tab** (`PlatformExtensionTab` / `AdminExtensionPanels`): whenever the
  extension's inventory entry needs action, a `warn` Callout sits above 部署状态 — 「v0.1.0-rc.27
  需要服务器完全访问权限。确认前继续运行已批准的 v0.1.0-rc.26。」 (the second sentence only when an
  approved revision exists) — with the action 「确认权限」 to the confirm page. `missing_purposes`
  gets a `fail` Callout without an action. The legacy 批准权限 button keeps its rule
  (`pending_approval` or added permissions) and goes to the same page.

## 4. Kernel

### 4.1 `placement` in the review response

`GET /api/v1/admin/extension-permissions/:name/review` (`PermissionReviewView`) gains

```ts
placement: Record<"server" | "browser" | "device", "none" | "isolated" | "full-access" | "unavailable">;
```

It is `executionDecision()` (`extensions/execution-realm.ts`) for the reviewed revision with the
host's **live** isolation (`IsolationStatusReader.hostIsolation()`, `unknown` counted as failing),
each realm's `mode`. Nothing else decides it: the inputs (keys, client entry, config schema fit)
come from one helper shared with the review's own decision, so the two cannot drift. The review's
display (`display.execution`) keeps binding the host *profile* (configured or not) and stays the
hashed record; `placement` is display beside it, like `isolation`, so it is not in the review hash
and `REVIEW_CONTRACT_VERSION` does not change. The web reads the forcing keys from
`display.execution.realms` and the mode from `placement`. The kernel does not publish this type
(`permissions.schemas.ts` is not part of a published package's API), so no API report or changeset
is needed for it.

### 4.2 The catalog item update takes the acknowledgement

`PUT /api/v1/admin/catalog/items/:id/update` (`CatalogUpdateBody`) gains
`fullAccessAcknowledgement: FullAccessAcknowledgementBody.optional()`, the field the staged-import
update (`imports/:stagingId/update`) and the import confirm already take.

- **Preview.** `POST items/:id/update/preview` adds `extension.review` when the update moves the
  extension to a new revision: `{ hash, acknowledge, consent, blocked?, display, warnings }`, the
  permission review the target revision gets once installed (its display, and the package's risky
  migration statements), computed by `ExtensionPermissions` from the package the diff installs
  (its sha256, never looked up by version: a `+git.<sha12>` re-import shares its manifest
  version), the item's scope and the publisher evidence the update records (verified for an
  official marketplace revision the update proves, whose proof it writes in its transaction), the
  same review
  `GET …/extension-permissions/:name/review` returns after the install. It is not in `diffHash`
  (display only, like `guideChanges`). The staged-import preview leaves it out (its import review
  carries the review).
- **Update.** With an acknowledgement:
  1. Before anything is written, the acknowledgement is checked against the target's review
     (`checkAcknowledgement`: another hash, a missing or extra realm → 409
     `plugin.full_access_ack_invalid`). A target with no extension move refuses any
     acknowledgement with the same code.
  2. After the extension step (the install of the target revision, before the update's
     transaction) the installed revision's review is read again; its hash must still equal the
     acknowledged one (else 409 `plugin.full_access_ack_invalid`; the update's rollback puts the
     extension back as for any refusal).
  3. Inside the update's transaction (`PlatformPluginUpdater.commit`, after the diff recheck and
     the writes) the revision is approved through `ExtensionPermissions`' existing approval path
     (`approveIn`: the super admin re-checked, the install lock, the sha256 recheck,
     `RevisionReviews.confirm` with the acknowledgement, the legacy approval until plan task 1.5a).
     A stale review there throws and rolls the whole update back. So the grant commits with the
     update or not at all. `notifyApproved` runs after the commit (a hint).
  4. The result adds `grant` (the `PermissionApproveResult["grant"]` outcome) when an
     acknowledgement was sent.

  Without an acknowledgement nothing changes: the revision waits for the confirm page when it
  needs action (section 3 leads there).
- **Who may acknowledge.** Only a super admin's web session. A request authenticated by a
  personal access token that carries `fullAccessAcknowledgement` is refused (403
  `extension.full_access_ack_token_refused`, "acknowledge full access in the web console") on
  every route that takes one: `PUT items/:id/update`, `POST imports/:stagingId/confirm`,
  `POST imports/:stagingId/update` and `POST extension-permissions/:name/approve` (token writes
  may only narrow). The same calls without an acknowledgement keep working from a token. The
  Platform tool never sends one: `plugins.update` lists `fullAccessAcknowledgement` in its `omits`
  (the parity test then accepts the route field it leaves out), and hands off to the plugin's
  Extension tab (whose callout leads to the confirm page) when its result's extension still needs
  the legacy approval or `permissionReviewPending` (the moved revision's review is not a
  continuation and this update recorded no grant).
- **Blocked reviews.** A review blocked by missing purposes or unknown keys mints no grant, so a
  full-access acknowledgement of it is refused (409 `extension.permission_review_blocked`) on the
  update and on the approve route. A plain approve (no acknowledgement) of a blocked review keeps
  writing the legacy snapshot with the grant skipped: it governs admission until plan task 1.5a,
  and the fake extensions and purpose-less plugins rely on it. (The import confirm keeps
  completing a blocked import with its grant skipped.)
  Approving permissions stays a human security consent: no agent or unattended path writes a
  grant. `imports/:stagingId/update` and `imports/:stagingId/confirm` stay `human-only`
  exclusions.

A revision's publisher evidence is read from its catalog version row (item and extension package,
the newest import of that package), for the installed revision and for an update's target alike; it was read from the
enabled installs only, so a disabled install read `none`.

### 4.3 Errors and audit

No new error codes: `plugin.full_access_ack_invalid` (409) and
`extension.permission_review_stale` (409) exist. The grant audits as the confirm page's
(`extension.revision_granted` / `extension.full_access_continued`, `extension.permissions_approved`
for the legacy snapshot) beside `plugin.platform_updated`, in the same transaction.

## 5. Design package

- **`ActionRow` `consent` and `note`** (design spec §4.4, new state `consent`):
  `consent?: { label, checked, onChange, disabled? }[]` draws checkboxes in the info slot, in ink,
  the row growing past 40 px when one wraps; compact stacks them above the buttons at body size.
  `note?: string` is a muted sentence in the info slot. `WizardPage` passes both through
  (`actionRow`); a loading row drops them. Reference block `action-row-consent`, a `/dev/ui`
  catalog entry, jsdom tests. Baselines come only from the `visual-update` workflow.
- **`ObjectRow` compact meta**: separators only between present parts (「v0.1.0 · 待确认」), never
  leading.

No other new component: the page uses `Card`, `ItemList` / `ItemListItem`, `Badge`, `Disclosure`,
`KeyValue`, `Callout`, `Checkbox` (inside the ActionRow), `Text`, `Stack`.

## 6. Web

- `lib/permission-review.ts`: the `placement` field; a pure view model `permissionReviewModel`
  (realm rows with forcing families, tiers with purpose groups, quiet tiers with counts) unit
  tested; family labels through new i18n keys `catalog.admin.permissionReview.family.*` (zh and en;
  the catalog's `reason` texts stay English only, as today).
- `components/plugins/review/PermissionReview.tsx` renders the model as the four cards; the
  acknowledgement leaves it: the page passes `consent` to the ActionRow. The import review page
  (`/admin/plugins/import`) shares the component, so it gets the same cards and also takes its
  consent into its ActionRow.
- The confirm page view, the 待确认 page and the 扩展 tab as in sections 2 and 3.
- `PlatformUpdateDialog` (the plugin page's 更新到): when `preview.extension.review` needs
  acknowledging (non-empty `acknowledge`, not blocked, consent `review`) the confirmation happens
  in the dialog, as on the confirm page: a `warn` Callout naming the realms, the review's parts
  from the same view model (`PermissionReviewSections`: the cards' parts under headings, since the
  dialog is a box), the target's risky migration statements with their 我已了解敏感项 checkbox, and
  the acknowledgement checkbox; 更新 stays disabled until both are checked and the body sends
  `fullAccessAcknowledgement`. A blocked target says it will wait for a republished
  version. Otherwise unchanged.
- i18n zh and en for every string; zh says 平台 / 超级管理员 / 智能体.

## 7. Tests

- Kernel unit: `placement` modes for an isolated, a full-access, a client-only and a failing-host
  revision (the decision helper shared with the review).
- Kernel integration: the review route returns `placement`; `PUT items/:id/update` with a
  full-access target: refused with 409 `plugin.full_access_ack_invalid` when the acknowledgement is
  for another hash or misses a realm, nothing written (catalog version, install, grant unchanged);
  accepted with the right one, the grant and `plugin.platform_updated` committed together; without
  one the update completes and records no grant. Platform: `plugins.update` input has no
  acknowledgement (parity test), its handoff points at the confirm page.
- Web: the confirm page from the hydrated cache (no browser read) and from an empty cache (the
  loading state), grouping (purposes collapsed, 常规 closed with counts), the consent in the
  ActionRow gating 批准, no checkbox without realms, the blocked note; the 待确认 rows' links; the 扩展
  tab callout; the update dialog sending the acknowledgement; the view model unit tests.
- Design: the ActionRow consent and the ObjectRow compact meta (jsdom).

## 8. Out of scope

- Option B's realm-first card and template aside, option C's steps.
- Changing what needs approval, the enforcing cutover (plan task 1.5a), or the legacy approval.
- The org-facing disclosure (`FullAccessDisclosure`).

## AGENTS.md rules touched

- **Plugins and the catalog** (the review binds the revision grant, full access acknowledged per
  realm): the catalog item update records the grant only with an acknowledgement naming the
  reviewed hash and exactly its realms, checked before any write and again against the installed
  revision, through the existing approval path.
- **Platform tool** (approving extension permissions is a human security consent with no
  operation): `plugins.update` omits the acknowledgement and hands off to the confirm page; the
  staged routes stay `human-only` exclusions; `pnpm check:platform-ops` and the parity test cover
  it.
- **Multi-replica discipline** (writes in `@Transactional()`, locks never inside a transaction,
  post-commit work): the grant joins the update's existing transaction (no new lock outside it; the
  install lock is the transaction-scoped `XactLock` the approval already takes); `notifyApproved`
  stays an after-commit hint.
- **Web UI** (page = template + design components, apps/web writes no styles, no size-class
  branches, `/admin/plugins/**` super admin only): the consent slot is a design-package change
  through the spec, reference and catalog flow; the page passes data only.
- **Language** (UI text through i18n in zh and en; 平台 / 超级管理员 / 智能体): every new string.
- **Public API reports**: no published package's API changes (`plugin-sdk` and `plugin-client`
  are untouched), so no report or changeset; the kernel image change gets a changeset on
  `@capybara-hq/capybara`.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
