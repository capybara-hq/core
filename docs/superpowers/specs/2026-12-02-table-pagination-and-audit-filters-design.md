# Table pagination and audit filters

Date: 2026-12-02. Status: decided by the maintainer during launch acceptance (tracker item #40, §6):
"审计页面的筛选要做，表格也应该有分页的。应该形成一种规范". This document is that convention and the
audit log's filters.

## 1. Why

- The design system has a Pagination component (§6.4 of `docs/design/spec.md`: 「共 N 个 · 第 x / y
  页」, a per-page select, previous / next) and DataTable takes it, but no page uses it. Every table
  that reads more than one page (accounts, agents, connectors, the platform and org audit logs,
  trajectories, eval runs) draws 「加载更多」 under the table (§6.6 "More pages").
- With load-more a person cannot tell how much there is (the audit head says 「20+」), cannot come
  back to where they were (a reload or a shared link starts over) and scrolls an ever longer page.
- The audit log has no filter at all: finding "who switched off this plugin last week" means
  pressing 加载更多 until it shows up. Its object column shows raw ids (a plugin item's uuid).

## 2. The convention

### 2.1 Which list paginates

| List | From 600 up | Below 600 |
|---|---|---|
| A **DataTable** whose rows can outgrow one page (records: accounts, members, audit events, agents, connectors, trajectories, eval runs, tokens, automation runs, …) | **Pagination** under the table | Infinite scroll at the end of the grouped rows (unchanged, mobile interaction model D6) |
| A DataTable that never outgrows one page (a plugin's versions, a skill's files, health checks) | No pagination, no load-more (the whole list) | The whole list |
| **Card layouts: ObjectList / CardGrid / ItemList** (plugins, marketplace entries, files grid) | Load more (unchanged) | Infinite scroll (unchanged) |
| **Feeds** (the conversation list, the inbox, a conversation's thread) | Infinite scroll / load more (unchanged) | Unchanged |

Rule of thumb (maintainer, Q3): a table is something people search, sort and come back to a place in, so it pages;
a list of objects or a feed is browsed, so it continues. Below 600 every list continues, as decided
for the mobile interaction model (D6); the size class picks the form inside DataTable, never the
page (AGENTS.md, Mobile and shells).

A table that pages on the server never also offers load-more; a table that loads whole may still
page on the client when it holds more than one page (§2.4).

### 2.2 What pagination looks like

From §6.4: 「共 N 个 · 第 x / y 页」 at the left (`small`, `muted`, tabular figures), the per-page
select (20 / 50 / 100, default 20), previous / next at the right edge. Additions:

- A total over the count cap (§2.3) reads 「超过 10,000 个 · 第 x 页」 / "Over 10,000 · page x"; next
  is enabled while the server says there is a next page.
- While a page loads, the table keeps the previous rows dimmed with the loading bar (no skeleton
  flash between pages); a failed page shows the table's error state with 重试.
- Changing the page scrolls the table's head into view when it is above the viewport.
- The page head's count chip (「审计日志 20+」) shows the total (「审计日志 1,284」), or 「10,000+」 over
  the cap.
- When rows were added since the snapshot (§2.3), a quiet line above the table says 「有 N 条新记录」
  with 刷新, which reads page 1 of a new snapshot.

### 2.3 How a page is read (kernel): page numbers on a snapshot

A paged route is read by page number (maintainer decision 2026-12-02, Q2: "第三页刷新就应该在第三
页呀，分页查询，后端分页"). It takes `page` (1-based, default 1), `size` (20, 50 or 100; other
values 400 `validation_failed`), the filters, and `asOf`, and answers:

```ts
{ items: T[]; page: number; size: number; total: number; totalCapped: boolean;
  asOf: string; newer: number }
```

- **Snapshot.** Rows are ordered newest first by a stable key (the id for append-only tables such
  as audit events; `(sort column, id)` for a sortable table). The first read (no `asOf`) fixes
  `asOf` to the newest key it saw and returns it; later reads pass it back and see only rows at or
  below it, so page 3 stays the same page 3 while new rows arrive (an audit log gains rows all the
  time). `newer` counts rows above `asOf` matching the filters (capped at 1,000) for the line in
  §2.2. Tables whose rows are edited or deleted in place (accounts, agents) read without `asOf`:
  a removed row shifts later pages by one, which is acceptable for them.
- **Offset.** `OFFSET (page - 1) * size LIMIT size` under the snapshot condition, served by the
  same indexes as today's keyset reads. Pages past the cap are refused (`page` beyond
  `ceil(10,000 / size)`: 400 `validation_failed`, message: narrow the filters).
- **Total.** `count(*)` of the matching rows under the snapshot, stopped at 10,000
  (`SELECT count(*) FROM (… LIMIT 10001)`): above it `total` is 10,000 and `totalCapped` true.
  Counted on every read (pages are small; the count is what makes 「第 x / y 页」 true).
- Today's `after` / `nextCursor` parameters on these routes are removed (before 0.1.0, no
  compatibility path). Feeds and object lists (§2.1) keep their cursors.

### 2.4 Pages that load whole

A table that loads its whole list (an account's tokens, automations, a plugin's versions) pages on the client
once it holds more than one page: the same Pagination, from the same DataTable prop, with no server
change. A route that may return more than 1,000 rows moves to §2.3 instead of loading whole.

### 2.5 State in the URL

The page, size, snapshot and filters live in the URL query, so a reload, the back button and a
shared link land on the same page: `?page=3&size=50&asOf=<key>&actor=…&action=…&from=…&to=…&q=…`.
A reload on page 3 is page 3 with the same rows; previous is page 2. Any filter or size change
resets to page 1 and drops `asOf`. A shared link with an `asOf` older than the retention of the
table simply reads what is left.

### 2.6 Design system and checks

- DataTable gets one paging prop for both forms: `paging={{ page, size, total, totalCapped,
  onPage, onSize, loading, error }}`. From 600 up it draws Pagination; below 600 it draws the
  infinite-scroll end (D6) and calls `onPage(page + 1)` when the sentinel arms, appending rows (the
  client hook keeps the pages it read). The four `ListMoreProps` stay on ObjectList, CardGrid and
  ItemList and are removed from DataTable.
- **Table filters are toolbar controls, not form fields** (acceptance item #41: the admin 智能体
  page's 组织 filter is a labelled `Field` whose `Select` stretches across the page). A table's
  filters sit in its toolbar row beside the search, each a select that hugs its value with the
  name inside (「组织：全部」), wrapping onto a second row when they do not fit; below 600 they fold
  into the 「筛选」 sheet (§3). One design component (a filter select / filter bar inside
  DataTable's toolbar or ListPage `filters`) replaces the `Field` + `Select` the pages build today
  (admin 智能体, admin 连接器, 轨迹, the audit logs), and a check forbids a `Field` in a table's
  filters.
- A web hook `usePagedQuery(def, filters)` replaces `useCursorPages` for tables: URL sync, the
  snapshot, prefetch of the next page, appending below 600.
- `web-ui-load-more` (the check that forbids a hand-drawn load-more button) gains a sibling rule:
  a DataTable never takes `onLoadMore`; a table that reads more than one page passes `paging`.
- `/dev/ui` shows the table with pagination, with a capped total, loading between pages, the
  new-rows line and the compact infinite-scroll form; visual baselines are regenerated by
  `visual-update`.

## 3. Audit log filters

Both audit pages (the platform's at 管理后台 › 审计日志 and the org's at 设置 › 审计日志) get the same
filter bar, in the DataTable toolbar:

| Filter | Control | Query parameter | Notes |
|---|---|---|---|
| Time | Segmented-like select: 24 小时 / 7 天 / 30 天 / 全部 / 自定义 (two date inputs) | `from`, `to` (ISO) | Default 全部 |
| 操作者 | Select with search over accounts that appear in the log, plus 系统 | `actor` (account id or `system`) | The platform page adds tokens by name |
| 操作 | Select grouped by area (插件、扩展、成员、连接器、模型、设备、安全、…), each group selectable whole | `action` (existing prefix) | Groups come from the action names' first segment; the labels are the i18n action names already used in the table |
| 对象 | Search field | `q` | Matches the target id exactly, or the target's display name (§3.1) |
| 组织 | Select (platform page only) | `orgId` (existing) | Today's org switch moves here |

- Filters combine with AND. 「清除筛选」 appears when any is set; no results draw the table's "No
  matching results" state (§6.6) naming the filters.
- Below 600 the filters collapse into one 「筛选」 button with a count, opening a sheet with the same
  fields (the toolbar's compact form, as other filterable tables).
- Kernel: `GET /api/v1/admin/audit` and `GET /api/v1/orgs/:orgId/audit` take `from`, `to`,
  `actor`, `q` next to `action` and `orgId`; they answer per §2.3. A new index
  `(org_id, actor_account_id, id DESC)` serves the actor filter; the time filter uses the existing
  `(org_id, at DESC)`; the platform rows (`org_id IS NULL`) get the same two. A migration adds them
  (`IF NOT EXISTS`).
- The Platform tool operations `audit.list` / `orgs.audit` take the same filters (the parity test
  follows the shared schemas).

### 3.1 Readable objects

The 对象 column shows the object's name, not its id, when the kernel knows it: a catalog item's
name, an extension's name (already a name), an account's or member's display name, an org's name,
a connector's name. The route resolves names for the rows of the page in one query per kind and
returns `targetLabel` next to `target`; the id stays in the row's detail and copy menu. A deleted
object shows its id and 「已删除」.

## 4. What does not change

- Infinite scroll below 600 (D6) and load-more on card layouts (ObjectList, CardGrid, ItemList)
  and feeds, with their cursor reads.
- The audit events table itself and what is audited.

## 5. Rollout

The audit filter bar is a visible layout change: mockups at expanded, medium and compact go to the
maintainer before it is built. Then one design-system change (DataTable `paging`, Pagination
states, the check), and the routes and pages in two batches:

1. Kernel paged-route shape (§2.3) and audit filters + names; the audit pages (platform and org)
   with filters and pagination.
2. The other tables: the ones read by cursor today (accounts, agents, connectors, trajectories,
   eval runs), and the platform's orgs list and an org's members, which load whole today but grow
   without bound (an enterprise org has thousands of members), so they move to §2.3 with a search
   field; then the client-paged ones (§2.4), among them the admin component tables (技能, 连接器模板,
   主题: one shared `ComponentsTable`, paged per owner tab).

## 6. Decisions (maintainer, 2026-12-02)

- **Q1.** Below 600, tables keep infinite scroll (「保持自动加载」).
- **Q2.** A reload on page 3 is page 3: the server pages by page number (「第三页刷新就应该在第三页呀，
  分页查询，后端分页」); §2.3's snapshot keeps the pages still while rows arrive.
- **Q3.** Card layouts load more, table components page (「卡片布局可以加载更多，表格组件可以分页」).

## AGENTS.md rules touched

- **Web UI** gains: "A DataTable that reads more than one page passes `paging` (Pagination from
  600 up, infinite scroll below), never load-more; object lists and feeds keep load-more; the page
  and filters live in the URL." (`web-ui-load-more` and its new sibling rule check it.)
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
