# Table pagination and audit filters: batch 1

Spec: [2026-12-02-table-pagination-and-audit-filters-design.md](../specs/2026-12-02-table-pagination-and-audit-filters-design.md)
(§5 batch 1). Tracker item #40. Batch 2 (the other server-paged tables and the client-paged ones)
is its own plan and PR.

## Maintainer picks on the mockups (2026-12-02)

Mockups: `/dev/ui/pages/audit-proto-*` (prototype only, removed before the PR).

- **Filter bar A.** Unlabelled selects whose values name themselves (最近 24 小时 / 最近 7 天 /
  最近 30 天 / 全部时间 / 自定义…; 全部操作者; 全部操作; 全部组织) and 清除筛选 in the ListPage
  `filters` row; 自定义 adds two date inputs after the time select. The 对象 search is the page head's
  `search` (as the other admin lists). Below 600 the selects go into the 筛选 sheet (ListPage's
  existing compact form) and the search stays in the compact bar.
- **Grouped options in `Select`.** The 操作 select lists the actions grouped by area (插件、扩展、成员、
  连接器、模型、设备、安全、…), each group with a whole-group option first.

Found while drawing: a Segmented in ListPage `filters` throws (`assertScope`: a view choice), so
the time filter is a Select, which is what the spec's "Segmented-like select" means; and the design
package had no layout for several field filters in one row (they stacked).

## Wave 1 (parallel, disjoint files)

### T1 design (`packages/design`, `docs/design`, `apps/web/src/dev/catalog`)

1. `Select` option groups (spec `docs/design/spec.md` §6.2): `options` may hold groups
   `{ group: string; options: SelectOption[] }`; the menu draws a group title (not selectable) over
   its options, the filter matches option labels and group titles, the bottom sheet on compact draws
   one `SheetGroup` per group; keyboard skips titles; trigger shows the option label. States list,
   reference block, catalog entry, tests.
2. Filter row: ListPage `filters` lays several controls out in one wrapping row from 600 (gap
   `space.2`, aligned to the end), one per line in the compact Filter sheet (full width). CSS only in
   `templates.css`; spec §5.1.
3. `DataTable paging={{ page, size, total, totalCapped, onPage, onSize, loading, error }}` (spec §2.6 of
   the feature spec; design spec §6.6 "More pages" / §6.4): from 600 draws Pagination (sizes
   20 / 50 / 100); below 600 the infinite-scroll end (D6, the existing sentinel and ListEnd) that calls
   `onPage(page + 1)` when armed, `error` shows the end's retry. `loading` keeps rows dimmed with the
   loading bar; `error` from 600 draws the table's error state with 重试. Changing page scrolls the
   table head into view when above the viewport.
4. `Pagination`: `totalCapped` reads 「超过 10,000 个 · 第 x 页」 / "Over 10,000 · page x", next enabled
   by a `hasNext` prop; design i18n zh/en.
5. `ListMoreProps` stay on DataTable until batch 2 removes them (the check below holds a pending
   list). `/dev/ui` shows the paged table (normal, capped, loading between pages, compact).

### T2 kernel (`packages/kernel`) — reviewed alone (migration, cross-tenant reads)

1. A paged-read helper for §2.3: query schema pieces `page` (1-based, default 1), `size` (20 | 50 |
   100, else 400 `validation_failed`), `asOf` (optional snapshot key); answer
   `{ items, page, size, total, totalCapped, asOf, newer }`; `count(*)` over `LIMIT 10001`; `newer`
   capped at 1,000; `page > ceil(10000 / size)` is 400 `validation_failed` ("narrow the filters").
2. Audit routes `GET /api/v1/admin/audit` and `GET /api/v1/orgs/:orgId/audit`: drop `after` /
   `limit` / `next`; add `from`, `to` (ISO), `actor` (account id or `system`), `q` (target id exact or
   target display name), keep `action` (prefix) and `orgId` (admin route only). `asOf` is the event
   id. Items keep the `AuditEvent` shape plus `targetLabel` (string | null) and `targetDeleted`
   (boolean), resolved per page with one query per kind of target the page holds. `q` by name
   matches the kinds the kernel can name.
3. Platform: `actor` options — a route the filter's select reads, the accounts that appear in the
   scope's log plus tokens on the platform page (`GET …/audit/actors`); excluded from Platform ops
   only with a reason, else an operation.
4. Migration `NNNN_audit_filter_idx.sql`: `(org_id, actor_account_id, id DESC) WHERE org_id IS NOT
   NULL`, `(actor_account_id, id DESC) WHERE org_id IS NULL`, `(at DESC) WHERE org_id IS NULL`
   (`(org_id, at DESC)` exists), all `IF NOT EXISTS`.
5. Platform operations `admin.audit` / `orgs.audit` take the same filters and paging (the parity
   test follows the schemas); `admin.audit` still never reads another org's events.
6. Integration tests: paging, snapshot stability while rows arrive, `newer`, cap, every filter,
   labels incl. deleted, org isolation; parity test.

## Wave 2 (after wave 1)

### T3 web (`apps/web`, `tools/checks`)

1. `usePagedQuery(def, filters)` replacing `useCursorPages` for tables: URL sync of
   `page/size/asOf/filters` (§2.5: a filter or size change resets to page 1 and drops `asOf`), next
   page prefetch, compact appends pages it read.
2. `/admin/audit` and `/settings/audit`: filter bar A, pagination, the count chip (total or
   「10,000+」), the new-rows line, no-results state naming the filters, `targetLabel` with the id in
   `title`; route table prefetch with the URL's filters; i18n zh/en.
3. Admin overview recent operations read page 1 size 20 of the new shape.
4. `web-ui-load-more` sibling: a DataTable never takes `onLoadMore` (pending list of the batch 2
   tables, emptied there); fixtures red first; README.
5. Remove the prototype; `pnpm verify --fast`, changed tests; changesets (kernel, web; design is
   private to the web image? check `pnpm changeset` targets); `visual-update` on the PR branch.

## Review

Wave 1: T2 on the most capable model alone; T1 batched with T3.

## As built (2026-12-03)

- Kernel: shared pieces in `packages/kernel/src/infra/paging/paged-read.ts`; `asOf` is the newest
  event id of the scope (ignoring filters), `"0"` for an empty log; `from <= at < to`; `actor` is an
  account id, `system` or `token:<id>`; `q` matches the target id or a display name through
  semi-joins per target kind (`audit-targets.ts`), one statement, no cap; every query of a read runs
  in sequence (one connection). Migration `0227_audit_filter_idx.sql`: `(org_id, actor_account_id,
  id DESC)`, `(org_id, actor_token_id, id DESC)` partial, `(org_id, target, id DESC)`; the time
  filter uses `audit_events_org_at_idx`. Actors routes `…/audit/actors` with Platform operations
  `admin.audit-actors` / `orgs.audit-actors`. Plugin install events carry `detail.itemId` for their
  label. Known caveat: an event committed after the snapshot with a lower id may appear inside it.
- Design: `Select` option groups; one shared filter piece (`shell/field-filters.tsx`) used by
  ListPage and, new, SettingsPage `filters` / `filterCount` (the org audit page is a SettingsPage);
  filter-row selects stop at 240; DataTable `paging` (with `first` so the hook passes every page it
  read and the table draws one page from 600); Pagination `totalCapped` / `hasNext`.
- Web: `usePagedQuery` (`lib/query/paged.ts`, URL helpers in `lib/paged-url.ts`) prefetches the next
  page only after the person paged, so a first paint makes no browser read; time presets are
  `range=24h|7d|30d` in the URL, 自定义 stores `from` / `to`; the action list is grouped by area and
  scoped per log (`AUDIT_ACTION_SCOPES`); the platform page's 组织 select defaults to 仅平台.
- Check `web-ui-table-load-more` with `TABLE_LOAD_MORE_PENDING` (5 tables, emptied in batch 2).
