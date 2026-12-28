import {
  Fragment,
  isValidElement,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button, IconButton } from "../controls/button";
import { DensityContext } from "../controls/density";
import { Select } from "../controls/select";
import { Checkbox } from "../controls/toggles";
import { ListEnd, type ListMoreProps } from "../display/list-end";
import { Pagination } from "../display/pagination";
import { rowActionsLabel } from "../display/row-actions-label";
import { useScrollbarRelayout } from "../display/scrollbar-relayout";
import { SkeletonBox, SkeletonText } from "../display/skeleton";
import { Icon } from "../icons/icon";
import { useInBox } from "../layout/box";
import { ActionSheet } from "../overlays/action-sheet";
import { Menu, menuActions } from "../overlays/menus";
import { useDesignT } from "../provider";
import { ClassForms, useClassForm } from "../shell/class-forms";
import { SIZE_CLASS_QUERIES } from "../shell/size-class";
import { useMediaQuery } from "../shell/use-media-query";
import { CellTitle } from "./cell-title";
import {
  assertCompactColumns,
  CompactHeader,
  CompactRow,
  compactRoles,
  declaresCompact,
} from "./compact-rows";
import { EmptyArea } from "./empty";
import type { DataTableProps, TablePaging } from "./types";

/** The per-page choices of a paged table (table pagination spec §2.2). */
const PAGE_SIZES = [20, 50, 100];

/** Whether a page follows the paging's `page`: the server's `hasNext`, else before the last page. */
function pagingHasNext(p: TablePaging): boolean {
  return p.hasNext ?? p.page < Math.max(1, Math.ceil(p.total / p.size));
}

/**
 * Whether the paging holds more than one page at some size: a table on page 1 whose rows fit the
 * smallest page (and no capped total, no next page) draws no Pagination (spec §6.6 "Pages").
 */
function pagingNeeded(p: TablePaging): boolean {
  const smallest = Math.min(p.size, ...(p.sizes ?? PAGE_SIZES));
  return p.page > 1 || p.totalCapped === true || p.hasNext === true || p.total > smallest;
}

/** A table is paged one way: `paging` or `pagination` (spec §6.6 "Pages"). */
function assertOnePaging(p: { paging: unknown; pagination: unknown }): void {
  if (process.env.NODE_ENV === "production" || p.paging === undefined) return;
  if (p.pagination !== undefined)
    throw new Error(
      "DataTable: `paging` is never given with `pagination`; a table read page by page passes " +
        "`paging` alone",
    );
}

/**
 * Explicit table roles (spec §6.6): below 600 the stacked rows give the table's elements block,
 * grid and flex display, and WebKit then drops their implicit table semantics. Spread from here
 * because the roles look redundant to a linter that only sees the elements.
 */
const ROLE = {
  table: { role: "table" },
  rowgroup: { role: "rowgroup" },
  row: { role: "row" },
  columnheader: { role: "columnheader" },
  cell: { role: "cell" },
} as const;

function titleOf(node: ReactNode): string | undefined {
  return typeof node === "string" || typeof node === "number" ? String(node) : undefined;
}

/** A wrap column's content as a list of strings (spec §6.6), else null. */
function stringList(node: ReactNode): string[] | null {
  return Array.isArray(node) && node.every((x) => typeof x === "string") ? node : null;
}

/**
 * A wrap column's list: one no-break unit per item, each keeping its 「 · 」, so a wrapped line
 * breaks only between items (never inside 「缓存」, never before a separator).
 */
function cellList(items: string[]): ReactNode {
  return items.map((it, i) => {
    const last = i === items.length - 1;
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: items may repeat; the list is static
      <Fragment key={i}>
        <span className="cb-table-cell-list-item" data-part="cell-list-item">
          {last ? it : `${it} ·`}
        </span>
        {last ? null : " "}
      </Fragment>
    );
  });
}

/** The text that names a row: a plain first cell, or the title of a `CellTitle` first cell. */
function rowNameOf(node: ReactNode): string | undefined {
  if (isValidElement<{ title: string }>(node) && node.type === CellTitle) return node.props.title;
  return typeof node === "string" ? node : undefined;
}

export function DataTable<T>({
  columns,
  rows: givenRows,
  rowKey,
  label,
  state = "ready",
  error,
  empty,
  noResults,
  toolbar,
  toolbarEnd,
  selection,
  bulkActions,
  activeKey,
  onOpen,
  rowMenu,
  expand,
  isDisabled,
  rowLabel,
  compactLead,
  compactLabels,
  sort,
  pagination,
  paging,
  rowHeight = "default",
  framed: framedProp,
}: DataTableProps<T>) {
  assertOnePaging({ paging, pagination });
  const t = useDesignT();
  // Below 600 a paged table continues by infinite scroll (D6): its end asks for the next page,
  // and a failed page's retry is the end's. A table without `paging` holds every row: no end.
  const more: ListMoreProps = paging
    ? {
        onLoadMore: () =>
          paging.error ? paging.error.retry() : paging.onPage(paging.page + 1, "append"),
        hasMore: paging.error != null || pagingHasNext(paging),
        loadingMore: paging.loading === true,
        loadMoreError: paging.error ? (paging.error.message ?? t("table.loadFailed")) : null,
      }
    : {};
  // One box is enough (spec §1, §6.6): inside a box the table has no ground of its own.
  const box = useInBox();
  const framed = framedProp ?? box === null;
  // Below 600 the rows stack (spec §6.6): the header row is only read by screen readers, so its
  // sort buttons and select-all checkbox move to a compact bar above the rows.
  const narrow = useMediaQuery(SIZE_CLASS_QUERIES.compact);
  // A table whose columns declare compact roles draws grouped rows below 600 (a different DOM:
  // spec §5.1 reason 1); selection and the bulk bar are not mounted there (decision D5).
  const mapped = declaresCompact(columns);
  if (mapped || columns.some((c) => c.compactOnly)) assertCompactColumns(columns);
  // A `compactOnly` column is drawn by the grouped rows alone, never by the wide table.
  const wideColumns = columns.filter((c) => !c.compactOnly);
  const classForm = useClassForm();
  const mappedCompact = mapped && classForm === "compact";
  // From 600 (and before hydration) a paged table shows one page: a page in flight dims it under
  // the loading bar, a failed page is the error state. Compact rows use their list end.
  const pagingWide = paging !== undefined && classForm !== "compact";
  // Rows appended below 600 hold pages `first` to `page`: from 600 only page `page`'s are drawn.
  const rows =
    pagingWide && paging.first !== undefined && paging.first < paging.page
      ? givenRows.slice((paging.page - paging.first) * paging.size)
      : givenRows;
  const pageLoading = pagingWide && paging.loading === true;
  // Recovering from an empty last page leaves no rows to host a compact list end.
  // Show loading and retry in the table body at every width in that case.
  const pageError = pagingWide || rows.length === 0 ? (paging?.error ?? null) : null;
  // A settled empty page can follow deletion of its last row. Ask the owner to
  // navigate once, retaining its snapshot and filters. A cap is not an exact count.
  const recoveryPage =
    paging &&
    state === "ready" &&
    !paging.loading &&
    !paging.error &&
    !paging.hasNext &&
    !paging.totalCapped &&
    rows.length === 0 &&
    paging.page > 1
      ? Math.max(1, Math.ceil(paging.total / paging.size))
      : undefined;
  const recovering = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!paging || recoveryPage === undefined || recoveryPage >= paging.page) {
      recovering.current = undefined;
      return;
    }
    if (recovering.current === recoveryPage) return;
    recovering.current = recoveryPage;
    paging.onPage(recoveryPage);
  }, [paging, recoveryPage]);
  const rootRef = useRef<HTMLDivElement>(null);
  // A new page from 600 brings the table's head into view when it is above the viewport.
  const shownPage = paging?.page;
  const lastPage = useRef(shownPage);
  useEffect(() => {
    if (lastPage.current === shownPage) return;
    lastPage.current = shownPage;
    if (classForm === "compact") return;
    const root = rootRef.current;
    if (root && root.getBoundingClientRect().top < 0) root.scrollIntoView?.({ block: "start" });
  }, [shownPage, classForm]);
  const [sheetKey, setSheetKey] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const [focusKey, setFocusKey] = useState<string | undefined>();

  const selected = selection?.selected ?? new Set<string>();
  const selectable = rows.filter((r) => !isDisabled?.(r)).map(rowKey);
  const selectedCount = selectable.filter((k) => selected.has(k)).length;
  const allState: boolean | "indeterminate" =
    selectedCount === 0 ? false : selectedCount === selectable.length ? true : "indeterminate";

  const toggle = (key: string) => {
    if (!selection) return;
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    selection.onChange(next);
  };
  const toggleAll = () => {
    if (!selection) return;
    const next = new Set(selected);
    if (allState === true) for (const k of selectable) next.delete(k);
    else for (const k of selectable) next.add(k);
    selection.onChange(next);
  };

  const kind =
    state === "loading" || (state === "ready" && rows.length === 0 && paging?.loading)
      ? "loading"
      : state === "error" || pageError !== null
        ? "error"
        : rows.length === 0
          ? noResults
            ? "no-results"
            : "empty"
          : null;

  const tabKey =
    focusKey && rows.some((r) => rowKey(r) === focusKey) ? focusKey : rows[0] && rowKey(rows[0]);

  const focusRow = (key: string) => {
    setFocusKey(key);
    const el = bodyRef.current?.querySelector<HTMLElement>(`tr[data-row-key="${CSS.escape(key)}"]`);
    el?.focus();
  };

  const onRowKey = (e: KeyboardEvent<HTMLTableRowElement>, row: T, idx: number) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const next = rows[idx + (e.key === "ArrowDown" ? 1 : -1)];
      if (next) {
        e.preventDefault();
        focusRow(rowKey(next));
      }
    } else if (e.key === " ") {
      e.preventDefault();
      if (selection && !isDisabled?.(row)) toggle(rowKey(row));
    } else if (e.key === "Enter") {
      e.preventDefault();
      onOpen?.(row);
    }
  };

  const onRowClick = (e: MouseEvent<HTMLTableRowElement>, row: T) => {
    const el = e.target as Node;
    if (!e.currentTarget.contains(el)) return;
    if ((el as HTMLElement).closest?.("[data-no-open]")) return;
    onOpen?.(row);
  };

  const bulkRef = useRef<HTMLDivElement>(null);
  const clearSelection = () => {
    if (tabKey && bulkRef.current?.contains(document.activeElement)) focusRow(tabKey);
    selection?.onChange(new Set());
  };
  const hasSelection = selected.size > 0 && !mappedCompact;
  const clearRef = useRef(clearSelection);
  clearRef.current = clearSelection;
  useEffect(() => {
    if (!hasSelection) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) clearRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [hasSelection]);

  const bulk = selection && hasSelection;
  const colCount = wideColumns.length + (selection ? 1 : 0) + (rowMenu ? 1 : 0);

  // Explicit roles throughout ({@link ROLE}).
  const head = (
    <thead {...ROLE.rowgroup}>
      <tr {...ROLE.row}>
        {selection ? (
          <th className="cb-table-check" scope="col" {...ROLE.columnheader} data-part="header-cell">
            {narrow ? null : (
              <Checkbox
                checked={allState}
                onChange={toggleAll}
                aria-label={t("table.selectAll")}
                disabled={selectable.length === 0}
              />
            )}
          </th>
        ) : null}
        {wideColumns.map((c) => {
          const current = sort?.key === c.key ? sort : undefined;
          const sortable = c.sortable && sort && !narrow;
          return (
            <th
              key={c.key}
              scope="col"
              {...ROLE.columnheader}
              data-part="header-cell"
              data-align={c.align === "right" ? "right" : undefined}
              data-sorted={current ? "true" : undefined}
              data-secondary={c.secondary || undefined}
              data-fit={c.fit ? "true" : undefined}
              aria-sort={current ? (current.dir === "asc" ? "ascending" : "descending") : undefined}
              style={c.width ? { width: c.width } : undefined}
            >
              {sortable ? (
                <button
                  type="button"
                  className="cb-table-sort"
                  onClick={() => sort.onChange(c.key, current?.dir === "asc" ? "desc" : "asc")}
                >
                  {c.header}
                  <span className="cb-table-arrow" aria-hidden="true">
                    <Icon
                      name={
                        current
                          ? current.dir === "asc"
                            ? "arrow-up"
                            : "arrow-down"
                          : "arrow-up-down"
                      }
                      size={12}
                    />
                  </span>
                </button>
              ) : (
                c.header
              )}
            </th>
          );
        })}
        {rowMenu ? (
          <th
            className="cb-table-menu"
            scope="col"
            {...ROLE.columnheader}
            data-part="header-cell"
          />
        ) : null}
      </tr>
    </thead>
  );

  // The narrow bar (spec §6.6): select-all and a sort select of the sortable columns, each way.
  const sortOptions =
    sort === undefined
      ? []
      : wideColumns
          .filter((c) => c.sortable)
          .flatMap((c) => [
            { value: `${c.key}:asc`, label: t("table.sortAsc").replace("{column}", c.header) },
            { value: `${c.key}:desc`, label: t("table.sortDesc").replace("{column}", c.header) },
          ]);
  const sortValue = sort ? `${sort.key}:${sort.dir}` : "";
  const narrowBar =
    narrow && kind === null && ((selection && !mapped) || sortOptions.length > 0) ? (
      <div className="cb-table-narrow-bar" data-part="table-narrow-bar">
        {selection && !mapped ? (
          <Checkbox
            checked={allState}
            onChange={toggleAll}
            label={t("table.selectAll")}
            disabled={selectable.length === 0}
          />
        ) : null}
        {sort && sortOptions.length > 0 ? (
          <Select
            aria-label={t("table.sort")}
            value={sortValue}
            options={
              sortOptions.some((o) => o.value === sortValue)
                ? sortOptions
                : [{ value: sortValue, label: t("table.sort") }, ...sortOptions]
            }
            onChange={(e) => {
              const [key, dir] = e.target.value.split(":");
              if (key && (dir === "asc" || dir === "desc")) sort.onChange(key, dir);
            }}
          />
        ) : null}
      </div>
    ) : null;

  const wideTable = (
    <TableScroll>
      <table
        className="cb-table-el"
        {...ROLE.table}
        aria-label={label}
        data-select={selection ? "true" : undefined}
      >
        {head}

        <DensityContext value="dense">
          <tbody ref={bodyRef} {...ROLE.rowgroup}>
            {rows.map((row, idx) => {
              const key = rowKey(row);
              const disabled = !!isDisabled?.(row);
              const states = [
                key === activeKey ? "active" : "",
                selected.has(key) ? "checked" : "",
                disabled ? "disabled" : "",
              ]
                .filter(Boolean)
                .join(" ");
              const first = wideColumns[0]?.cell(row);
              const rowName = rowLabel?.(row) ?? rowNameOf(first) ?? key;
              const extra = expand?.(row);
              const menuItems = rowMenu?.(row);
              // Row controls follow the row (roving tabindex): only the Tab-stop row's checkbox / ⋯ is in the Tab order
              const inTabRow = key === tabKey ? 0 : -1;
              return (
                <Fragment key={key}>
                  <tr
                    className="cb-table-row"
                    {...ROLE.row}
                    data-part="row"
                    data-row-key={key}
                    data-state={states || undefined}
                    aria-current={key === activeKey ? "true" : undefined}
                    tabIndex={key === tabKey ? 0 : -1}
                    // Focus entering any control in the row (a checkbox click) also makes it the Tab-stop row
                    onFocus={(event) => {
                      setFocusKey(key);
                      revealRowControl(event.currentTarget, event.target);
                    }}
                    onKeyDown={(e) => onRowKey(e, row, idx)}
                    onClick={(e) => onRowClick(e, row)}
                  >
                    {selection ? (
                      <td
                        className="cb-table-check"
                        {...ROLE.cell}
                        data-part="cell"
                        data-no-open="true"
                      >
                        <Checkbox
                          checked={selected.has(key)}
                          onChange={() => toggle(key)}
                          disabled={disabled}
                          tabIndex={inTabRow}
                          aria-label={t("table.selectRow").replace("{name}", rowName)}
                        />
                      </td>
                    ) : null}
                    {wideColumns.map((c, ci) => {
                      const content = c.cell(row);
                      // Below 600 the rows stack (spec §6.6): the first cell is the card's
                      // title line, every other cell is labelled with its column header.
                      const lead = ci === 0;
                      const list = c.wrap ? stringList(content) : null;
                      return (
                        <td
                          key={c.key}
                          {...ROLE.cell}
                          data-part="cell"
                          data-align={c.align === "right" ? "right" : undefined}
                          data-tone={c.tone}
                          data-wrap={c.wrap ? "true" : undefined}
                          data-secondary={c.secondary || undefined}
                          data-fit={c.fit ? "true" : undefined}
                          data-lead={lead ? "true" : undefined}
                          data-label={!lead && c.header ? c.header : undefined}
                          data-no-open={c.interactive ? "true" : undefined}
                        >
                          <span
                            className="cb-table-cell"
                            title={list ? list.join(" · ") : titleOf(content)}
                          >
                            {list ? cellList(list) : content}
                          </span>
                        </td>
                      );
                    })}
                    {menuItems === undefined ? null : menuActions(menuItems).length === 0 ? (
                      // This row has no available action: keep the cell so columns align, draw no ⋯
                      <td
                        className="cb-table-menu"
                        {...ROLE.cell}
                        data-part="menu-cell"
                        data-no-open="true"
                      />
                    ) : (
                      <td
                        className="cb-table-menu"
                        {...ROLE.cell}
                        data-part="menu-cell"
                        data-no-open="true"
                      >
                        <Menu
                          items={menuItems}
                          trigger={
                            <IconButton
                              label={t("table.rowActions")}
                              icon={<Icon name="more-horizontal" size={14} />}
                              tabIndex={inTabRow}
                            />
                          }
                        />
                      </td>
                    )}
                  </tr>
                  {extra ? (
                    <tr className="cb-table-expand" {...ROLE.row}>
                      <td colSpan={colCount} {...ROLE.cell}>
                        {/* Each direct child is one line; CSS adds a └ lead at the start of the line */}
                        <div className="cb-table-expand-body">
                          {typeof extra === "string" || typeof extra === "number" ? (
                            <div>{extra}</div>
                          ) : (
                            extra
                          )}
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </DensityContext>
      </table>
    </TableScroll>
  );

  const labels =
    compactLead ||
    onOpen ||
    expand ||
    (compactLabels === "columns" && !compactRoles(columns).trailing)
      ? undefined
      : compactLabels;
  const compactList = (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the explicit table role is spread (ROLE)
    <div
      className="cb-table-compact"
      {...ROLE.table}
      aria-label={label}
      data-part="table-compact"
      data-labels={labels}
    >
      <CompactHeader columns={columns} menuLabel={rowMenu ? t("table.rowActions") : undefined} />
      <div {...ROLE.rowgroup}>
        {rows.map((row) => {
          const key = rowKey(row);
          const disabled = !!isDisabled?.(row);
          const menuItems = rowMenu?.(row);
          // The ⋯ button names its row, as the sidebar's does
          const rowName = rowLabel?.(row) ?? rowNameOf(compactRoles(columns).title?.cell(row));
          return (
            <CompactRow<T>
              key={key}
              row={row}
              rowKey={key}
              columns={columns}
              lead={compactLead?.(row)}
              labelFields={labels === "fields"}
              state={
                [key === activeKey ? "active" : "", disabled ? "disabled" : ""]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              active={key === activeKey}
              disabled={disabled}
              open={onOpen && !disabled ? () => onOpen(row) : undefined}
              menuItems={menuItems}
              menuColumn={rowMenu !== undefined}
              menuLabel={rowActionsLabel(t, rowName)}
              onMenu={() => setSheetKey(key)}
              extra={expand?.(row)}
            />
          );
        })}
        <ListEnd
          as="row"
          more={more}
          skeleton={
            <div
              className="cb-table-compact-row"
              data-end="skeleton"
              data-lead={compactLead ? "true" : undefined}
              aria-hidden="true"
            >
              {compactLead ? (
                <span className="cb-table-compact-lead">
                  <SkeletonBox part="block" width={40} height={40} />
                </span>
              ) : null}
              <span className="cb-table-compact-text">
                <SkeletonText width="45%" />
                <SkeletonText width="30%" size="small" />
              </span>
            </div>
          }
        />
      </div>
    </div>
  );
  const tableArea = mapped ? (
    <ClassForms
      compact={<DensityContext value="dense">{compactList}</DensityContext>}
      wide={wideTable}
    />
  ) : (
    wideTable
  );
  const sheetRow = sheetKey === null ? undefined : rows.find((r) => rowKey(r) === sheetKey);
  const sheetName =
    sheetRow === undefined
      ? undefined
      : (rowLabel?.(sheetRow) ?? rowNameOf(compactRoles(columns).title?.cell(sheetRow)));

  // Density (spec §6.6): the toolbar, bulk bar and empty-state actions are `default`, as the signed
  // reference draws them; the rows (row menus) and pagination are `dense`.
  return (
    <div
      ref={rootRef}
      className="cb-table"
      data-row-height={rowHeight}
      data-framed={framed ? "true" : "false"}
      data-compact-map={mapped ? "true" : undefined}
      data-error={kind === "error" ? "true" : undefined}
    >
      <div className="cb-table-box" data-part="table-box">
        {toolbar || toolbarEnd || (selection && !mappedCompact) ? (
          <div className="cb-table-actions" data-part="table-actions">
            {toolbar || toolbarEnd ? (
              <div
                className="cb-table-toolbar"
                data-part="table-toolbar"
                inert={bulk}
                aria-hidden={bulk || undefined}
              >
                {toolbar}
                {toolbarEnd ? (
                  <div className="cb-table-toolbar-end" data-part="table-toolbar-end">
                    {toolbarEnd}
                  </div>
                ) : null}
              </div>
            ) : null}
            {bulk ? (
              <div ref={bulkRef} className="cb-table-bulk" data-part="table-bulk">
                <strong>{t("table.selected").replace("{n}", String(selected.size))}</strong>
                <div className="cb-table-bulk-actions">{bulkActions?.(selected)}</div>
                {narrow ? (
                  <IconButton
                    label={t("table.clearSelection")}
                    icon={<Icon name="x" size={16} />}
                    onClick={clearSelection}
                  />
                ) : (
                  <Button variant="ghost" shortcut="Esc" onClick={clearSelection}>
                    {t("table.clearSelection")}
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
        {narrowBar}
        <div
          className="cb-table-panel"
          data-part="table"
          data-page-loading={pageLoading && kind === null ? "true" : undefined}
          aria-busy={kind === "loading" || more.loadingMore === true || undefined}
        >
          {pageLoading && kind === null ? (
            <span
              className="cb-table-loading-bar"
              data-part="table-loading-bar"
              aria-hidden="true"
            />
          ) : null}
          {kind ? (
            <>
              {/* The header only, drawn above every empty state (spec §6.6); hidden from
                  assistive tech, the state below carries the meaning. */}
              <table className="cb-table-el" aria-hidden="true">
                {head}
              </table>
              <EmptyArea<T>
                kind={kind}
                error={
                  pageError && state !== "error"
                    ? {
                        code: pageError.code ?? "",
                        ...(pageError.requestId ? { requestId: pageError.requestId } : {}),
                        onRetry: pageError.retry,
                      }
                    : error
                }
                empty={empty}
                noResults={noResults}
              />
            </>
          ) : (
            <>
              {tableArea}
              {mapped ? null : (
                // The stacked rows below 600 keep the table's DOM: the end follows it in the panel.
                <ListEnd
                  as="div"
                  more={more}
                  skeleton={
                    <div className="cb-table-skel-row" data-end="skeleton" aria-hidden="true">
                      <span className="cb-table-skel" data-part="skeleton-bar" data-width={52} />
                    </div>
                  }
                />
              )}
            </>
          )}
        </div>
        {pagination ? <Pagination {...pagination} /> : null}
        {paging && (kind === null || pageError !== null) && pagingNeeded(paging) ? (
          // From 600 the pages (under a failed page too, to step back); below 600 the end above.
          <ClassForms
            compact={null}
            wide={
              <Pagination
                page={paging.page}
                pageSize={paging.size}
                total={paging.total}
                totalCapped={paging.totalCapped}
                hasNext={paging.hasNext}
                pageSizes={paging.sizes ?? PAGE_SIZES}
                onPage={paging.onPage}
                onPageSize={paging.onSize}
              />
            }
          />
        ) : null}
      </div>
      {rowMenu && (mappedCompact || sheetRow !== undefined) ? (
        // Mounted while its row is chosen, so leaving compact with a sheet up does not drop it.
        <ActionSheet
          open={sheetRow !== undefined}
          onOpenChange={(o) => {
            if (!o) setSheetKey(null);
          }}
          title={sheetName ?? t("overlay.actions")}
          items={sheetRow === undefined ? [] : (rowMenu(sheetRow) ?? [])}
        />
      ) : null}
    </div>
  );
}
/**
 * The table's sideways (and capped vertical) scroller, kept sized to its scrollbar in WebKit
 * ({@link useScrollbarRelayout}). Its own component: it mounts only once there are rows.
 */
function TableScroll({ children }: { children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useScrollbarRelayout(ref);
  return (
    <div className="cb-table-scroll" ref={ref}>
      {children}
    </div>
  );
}

// Browsers can leave a partially visible button behind the sticky identity or the right edge.
function revealRowControl(row: HTMLTableRowElement, target: HTMLElement) {
  if (target === row || target.closest("tr") !== row || !target.matches(":focus-visible")) return;
  const scroll = row.closest<HTMLElement>(".cb-table-scroll");
  if (!scroll || scroll.scrollWidth <= scroll.clientWidth) return;
  const cell = target.closest("td");
  const lead = row.querySelector('td[data-lead="true"]');
  if (!cell || !lead || cell === lead || cell.classList.contains("cb-table-check")) return;
  const box = target.getBoundingClientRect();
  const left = lead.getBoundingClientRect().right + 4;
  const right = scroll.getBoundingClientRect().left + scroll.clientWidth - 4;
  if (box.left < left) scroll.scrollLeft += box.left - left;
  else if (box.right > right) scroll.scrollLeft += box.right - right;
}
