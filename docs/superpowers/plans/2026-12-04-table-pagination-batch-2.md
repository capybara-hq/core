# Table pagination: batch 2

Spec: [2026-12-02-table-pagination-and-audit-filters-design.md](../specs/2026-12-02-table-pagination-and-audit-filters-design.md)
(§2.1, §2.3, §2.4, §5 batch 2). Builds on batch 1 (#1260): `infra/paging/paged-read.ts`, DataTable
`paging`, `usePagedQuery`, the shared filter row, `web-ui-table-load-more`.

## Maintainer decision (2026-12-03, checklist #41)

The admin 智能体 / 连接器 pages and 轨迹 move their filters into the shared filter row: unlabelled
selects whose values name themselves (全部组织, …), as the audit pages; the page's own `Field` +
`Select` go.

## Maintainer decision (2026-12-04)

Members, invitations, automations and the eval runs of a set may return more than 1,000 rows
(§2.4), so they move to server paging in this batch too; wave C had paged them on the client, wave W
switches them to `usePagedQuery`. The security page's tools table (hand-drawn Previous / Next over a
cursor) moves to page numbers too.

## Wave 1 (parallel)

### K kernel (`packages/kernel`)

The five server-paged tables read by page number (§2.3, `PageQueryFields`, `Paged<T>`,
`cappedCount`): `after` / `limit` / `next` go.

| Table | Route | Snapshot |
|---|---|---|
| 账号 (admin) | `GET /api/v1/admin/accounts` | none (rows edited in place) |
| 智能体 (admin) | `GET /api/v1/admin/agents` | none |
| 连接器 (admin) | `GET /api/v1/admin/connectors` | none |
| 轨迹 | `GET /api/v1/orgs/:orgId/trajectories` (check) | `asOf` on a stable key |
| 评测运行的结果 | the eval run results route | `asOf` if appended while running |
| 成员 | `GET /api/v1/orgs/:orgId/members` | none |
| 邀请 | `GET /api/v1/orgs/:orgId/invitations` | none |
| 自动化 | `GET /api/v1/orgs/:orgId/automations` (org-wide and own) | none |
| 评测集的运行 | the eval set runs route | `asOf` on a stable key |
| 安全页的工具 | the org security tools route (was a cursor) | none unless append-only |

Filters keep their names. Platform operations mirroring these routes follow the schemas; tests
per route (paging, cap, filters, org isolation).

### C client paging (`packages/design`, `apps/web`)

- Inventory every `DataTable` in `apps/web/src` and classify it per §2.1 / §2.4: server-paged (the
  five above), loads whole and may hold more than one page (client-paged), never outgrows a page
  (whole list). Report any whole-loaded route that may return more than 1,000 rows.
- A web hook for client paging (same `paging` prop, page and size in the URL per §2.5, page 1 /
  size 20 omitted, compact appends) and its use on every client-paged table.

## Wave 2 (after K)

### W web pages (`apps/web`, `tools/checks`, `packages/design`)

- The five pages and members / invitations / automations / eval set runs on `usePagedQuery` with `paging`; 智能体 / 连接器 / 轨迹 filters in the shared row.
- Remove `ListMoreProps` from DataTable (spec §2.6), empty `TABLE_LOAD_MORE_PENDING`, drop the
  pending machinery if nothing else needs it.
- `useCursorPages` stays for feeds and object lists only.
- i18n, tests, `visual-update`, changesets (kernel, web).

## Maintainer decisions during the build (2026-12-04)

- Trajectories keep a time snapshot on `updated_at` (`asOf` is the database time of the first read);
  a conversation used after it leaves the snapshot and counts in `newer`.
- Pickers and name maps read compact unpaged routes; tables read the paged ones.

## As built (2026-12-04)

- Kernel: 11 routes page by number — admin accounts / agents / connectors / orgs, trajectories, eval
  run results, members (new `q`), invitations, automations, eval set runs, security tools (list key
  `items`). Snapshot-less tables answer `Page<T>` (no `asOf` / `newer`); trajectories and eval set
  runs answer `Paged<T>` with an ISO time `asOf`. Accounts, admin agents and admin connectors are
  now newest first. A blank `q` is no filter. Compact routes for pickers: `GET …/members/directory`,
  `GET /api/v1/admin/orgs/directory`, `GET …/automations/next-runs` (Platform exclusions:
  web picker reads; the model pages the same data). `evals.list-results` keeps `size` 20 | 50
  (model-visible). Migration `0236_paged_table_idx.sql`.
- Web: the pages on `usePagedQuery`; 智能体 / 连接器 / 轨迹 filters in the shared row; the newer-rows
  line on trajectories and eval set runs; the security tools table pages instead of Previous / Next;
  eval results poll by re-reading the shown page from the run's poll. Whole-loaded tables page on
  the client (`useClientPaging`, page and size in the URL), including the merged Plugins surface.
- Design: DataTable `ListMoreProps` removed (plugin-client too, with a changeset); a table draws no
  pager on page 1 while its rows fit the smallest size. `TABLE_LOAD_MORE_PENDING` is gone.
- Check `Web API parity` allows six light-view fields of the eval results union, with a reason.
