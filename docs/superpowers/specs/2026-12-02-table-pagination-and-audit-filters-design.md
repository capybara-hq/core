# Table pagination and audit filters

Date: 2026-12-02. Status: proposed by the maintainer during launch acceptance (tracker item #40):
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
| **ObjectList / CardGrid / ItemList** (plugins, marketplace entries, files grid) | Load more (unchanged) | Infinite scroll (unchanged) |
| **Feeds** (the conversation list, the inbox, a conversation's thread) | Infinite scroll / load more (unchanged) | Unchanged |

Rule of thumb: a table is something people search, sort and come back to a place in, so it pages;
a list of objects or a feed is browsed, so it continues. Below 600 every list continues, as decided
for the mobile interaction model (D6); the size class picks the form inside DataTable, never the
page (AGENTS.md, Mobile and shells).

A table that pages on the server never also offers load-more; a table that loads whole may still
page on the client when it holds more than one page (§2.4).

### 2.2 What pagination looks like

Unchanged from §6.4: 「共 N 个 · 第 x / y 页」 at the left (`small`, `muted`, tabular figures), the
per-page select (20 / 50 / 100, default 20), previous / next at the right edge. No page-number
buttons (they would need offset reads, §2.3). Additions:

- A total over the count cap (§2.3) reads 「超过 10,000 个 · 第 x 页」 / "Over 10,000 · page x"; next is
  enabled while the server says there is a next page.
- While a page loads, the table keeps the previous rows dimmed with the loading bar (no skeleton
  flash between pages); a failed page shows the table's error state with 重试.
- Changing the page scrolls the table's head into view when it is above the viewport.
- The page head's count chip (「审计日志 20+」) shows the total (「审计日志 1,284」), or nothing when
  the total is over the cap.

### 2.3 How a page is read (kernel)

Keyset paging stays: it does not drift when rows are added while someone reads (an audit log gains
rows all the time) and it is cheap on large tables. A paged list route answers:

```ts
{ items: T[]; next: string | null; total: number | null; totalCapped: boolean }
```

- `next` is the opaque cursor of the next page (today's `after` / `nextCursor`, renamed to one
  name across routes; before 0.1.0, no compatibility path).
- `total` is the count of rows matching the filters, counted only on the first page request of a
  filter set (`cursor` absent) and returned as `null` on later pages (the client keeps the first
  page's). The count stops at 10,000 (`SELECT count(*) FROM (… LIMIT 10001)`): above it `total` is
  10,000 and `totalCapped` is true.
- `limit` is 20, 50 or 100 (other values: 400 `validation_failed`).

Previous needs no `before` cursor: the client keeps the cursors of the pages it has visited (page 1
has none) and goes back by them. Page x / y is computed from that stack and the total.

### 2.4 Pages that load whole

A table that loads its whole list (members of a small org, tokens, automations) pages on the client
once it holds more than one page: the same Pagination, from the same DataTable prop, with no server
change. A route that may return more than 1,000 rows moves to §2.3 instead of loading whole.

### 2.5 State in the URL

The page and filters live in the URL query so a reload, the back button and a shared link keep
them: `?q=…&actor=…&action=…&from=…&to=…&size=50&cursor=<c>&page=3`. `cursor` and `page` are
written together. A reload on page 3 has the cursor but not the stack: it shows 「第 3 / 9 页」, next
works, and previous goes to page 1 (open question Q2). Any filter or size change resets to page 1.

### 2.6 Design system and checks

- DataTable gets one paging prop for both forms: `paging={{ total, totalCapped, page, size,
  hasNext, onPage, onSize, loading, error }}`. From 600 up it draws Pagination; below 600 it draws
  the infinite-scroll end and calls `onPage(page + 1)` when the sentinel arms, appending rows (the
  client hook keeps the pages). The four `ListMoreProps` stay on ObjectList, CardGrid and ItemList
  and are removed from DataTable.
- A web hook `usePagedQuery(def, filters)` replaces `useCursorPages` for tables: cursor stack, URL
  sync, total kept from the first page, prefetch of the next page.
- `web-ui-load-more` (the check that forbids a hand-drawn load-more button) gains a sibling rule:
  a DataTable fed by a paged query passes `paging`, never `onLoadMore`.
- `/dev/ui` shows the table with pagination, with a capped total, loading between pages and the
  compact infinite-scroll form; visual baselines are regenerated by `visual-update`.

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

- Keyset reads, newest first, on every paged route.
- Infinite scroll below 600 (D6) and load-more on object lists and feeds.
- The audit events table itself and what is audited.

## 5. Rollout

One design-system change (DataTable `paging`, Pagination states, the check), then the routes and
pages in two batches:

1. Kernel paged-response shape and audit filters + names; the audit pages (platform and org) with
   filters and pagination.
2. The other server-paged tables (accounts, agents, connectors, trajectories, eval runs) and the
   client-paged ones (§2.4).

## 6. Open questions for the maintainer

- **Q1.** Below 600, keep infinite scroll for tables (recommended: it is the D6 decision and suits
  thumbs) or show the same pagination?
- **Q2.** A reload on page 3: show page 3 with previous jumping to page 1 (recommended, no extra
  reads), or re-read pages 1–2 to rebuild the stack?
- **Q3.** Object lists (plugins, marketplace, files): keep load-more (recommended) or page them too?

## AGENTS.md rules touched

- **Web UI** gains: "A DataTable that reads more than one page passes `paging` (Pagination from
  600 up, infinite scroll below), never load-more; object lists and feeds keep load-more; the page
  and filters live in the URL." (`web-ui-load-more` and its new sibling rule check it.)
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
