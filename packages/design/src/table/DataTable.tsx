import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useRef,
  useState,
} from "react";
import { DensityContext } from "../controls/density";
import type { ListMoreProps } from "../display/list-end";
import { Pagination } from "../display/pagination";
import { useInBox } from "../layout/box";
import { ActionSheet } from "../overlays/action-sheet";
import { useDesignT } from "../provider";
import { ClassForms, useClassForm } from "../shell/class-forms";
import { SIZE_CLASS_QUERIES } from "../shell/size-class";
import { useMediaQuery } from "../shell/use-media-query";
import { assertCompactColumns, compactRoles, declaresCompact } from "./compact-rows";
import {
  computeRecoveryPage,
  DataTableActionsBar,
  DataTableCompactList,
  DataTableHead,
  DataTableNarrowBar,
  DataTablePanel,
  DataTableRow,
  ROLE,
  resolveAllSelectionState,
  resolveTableEmptyKind,
  rowNameOf,
  useEscapeClearSelection,
  usePageRecovery,
  useScrollOnPageChange,
} from "./DataTable-parts";
import { TableScroll } from "./table-scroll";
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
  compactSummary,
  sort,
  pagination,
  paging,
  rowHeight = "default",
  framed: framedProp,
}: DataTableProps<T>) {
  assertOnePaging({ paging, pagination });
  const t = useDesignT();
  const more = buildListMore(paging, t);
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
  const rows = sliceWidePageRows(givenRows, paging, pagingWide);
  const pageLoading = pagingWide && paging.loading === true;
  // Recovering from an empty last page leaves no rows to host a compact list end.
  // Show loading and retry in the table body at every width in that case.
  const pageError = pagingWide || rows.length === 0 ? (paging?.error ?? null) : null;
  const recoveryPage = computeRecoveryPage(paging, state, rows.length);
  usePageRecovery(paging, recoveryPage);
  const rootRef = useRef<HTMLDivElement>(null);
  useScrollOnPageChange(paging?.page, classForm, rootRef);
  const [sheetKey, setSheetKey] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const bulkRef = useRef<HTMLDivElement>(null);

  const { selected, selectable, allState, toggle, toggleAll } = useTableSelection(
    rows,
    rowKey,
    selection,
    isDisabled,
  );
  const kind = resolveTableEmptyKind(
    state,
    rows.length,
    paging?.loading,
    pageError,
    noResults !== undefined,
  );
  const { tabKey, setFocusKey, focusRow, onRowKey, onRowClick } = useTableRowNavigation(
    rows,
    rowKey,
    selection,
    isDisabled,
    toggle,
    onOpen,
    bodyRef,
  );
  const clearSelection = () => {
    if (tabKey && bulkRef.current?.contains(document.activeElement)) focusRow(tabKey);
    selection?.onChange(new Set());
  };
  const hasSelection = selected.size > 0 && !mappedCompact;
  useEscapeClearSelection(hasSelection, clearSelection);

  const bulk = Boolean(selection && hasSelection);
  const colCount = wideColumns.length + (selection ? 1 : 0) + (rowMenu ? 1 : 0);

  // Explicit roles throughout ({@link ROLE}).
  const head = (
    <DataTableHead<T>
      wideColumns={wideColumns}
      selection={selection}
      narrow={narrow}
      allState={allState}
      toggleAll={toggleAll}
      selectableCount={selectable.length}
      sort={sort}
      hasRowMenu={rowMenu !== undefined}
    />
  );

  const narrowBar =
    narrow && kind === null ? (
      <DataTableNarrowBar<T>
        wideColumns={wideColumns}
        selection={selection}
        mapped={mapped}
        allState={allState}
        toggleAll={toggleAll}
        selectableCount={selectable.length}
        sort={sort}
      />
    ) : null;

  const wideTable = (
    <DataTableWideTable<T>
      label={label}
      head={head}
      bodyRef={bodyRef}
      rows={rows}
      rowKey={rowKey}
      wideColumns={wideColumns}
      colCount={colCount}
      selection={selection}
      selected={selected}
      isDisabled={isDisabled}
      activeKey={activeKey}
      tabKey={tabKey}
      rowLabel={rowLabel}
      rowMenu={rowMenu}
      expand={expand}
      onFocusKey={setFocusKey}
      onToggle={toggle}
      onRowKey={onRowKey}
      onRowClick={onRowClick}
    />
  );

  const labels = resolveCompactLabels(columns, compactLead, onOpen, expand, compactLabels);
  const compactList = (
    <DataTableCompactList<T>
      label={label}
      labels={labels}
      summary={compactSummary}
      columns={columns}
      rows={rows}
      rowKey={rowKey}
      isDisabled={isDisabled}
      rowMenu={rowMenu}
      rowLabel={rowLabel}
      compactLead={compactLead}
      activeKey={activeKey}
      onOpen={onOpen}
      expand={expand}
      onSelectSheetKey={setSheetKey}
      more={more}
    />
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
  const sheetName = resolveSheetRowName(sheetRow, columns, rowLabel);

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
          <DataTableActionsBar
            toolbar={toolbar}
            toolbarEnd={toolbarEnd}
            bulk={bulk}
            bulkRef={bulkRef}
            selected={selected}
            bulkActions={bulkActions}
            narrow={narrow}
            onClearSelection={clearSelection}
          />
        ) : null}
        {narrowBar}
        <DataTablePanel<T>
          pageLoading={pageLoading}
          kind={kind}
          more={more}
          head={head}
          pageError={pageError}
          state={state}
          error={error}
          empty={empty}
          noResults={noResults}
          tableArea={tableArea}
          mapped={mapped}
        />
        <DataTableFooter
          pagination={pagination}
          paging={paging}
          kind={kind}
          pageError={pageError}
        />
      </div>
      <DataTableRowSheet
        rowMenu={rowMenu}
        mappedCompact={mappedCompact}
        sheetRow={sheetRow}
        sheetName={sheetName}
        onClose={() => setSheetKey(null)}
      />
    </div>
  );
}

function resolveCompactLabels<T>(
  columns: DataTableProps<T>["columns"],
  compactLead: DataTableProps<T>["compactLead"],
  onOpen: DataTableProps<T>["onOpen"],
  expand: DataTableProps<T>["expand"],
  compactLabels: DataTableProps<T>["compactLabels"],
): DataTableProps<T>["compactLabels"] {
  if (
    compactLead ||
    onOpen ||
    expand ||
    (compactLabels === "columns" && !compactRoles(columns).trailing)
  ) {
    return undefined;
  }
  return compactLabels;
}

function resolveSheetRowName<T>(
  sheetRow: T | undefined,
  columns: DataTableProps<T>["columns"],
  rowLabel: DataTableProps<T>["rowLabel"],
): string | undefined {
  if (sheetRow === undefined) return undefined;
  return rowLabel?.(sheetRow) ?? rowNameOf(compactRoles(columns).title?.cell(sheetRow));
}

function DataTableWideTable<T>({
  label,
  head,
  bodyRef,
  rows,
  rowKey,
  wideColumns,
  colCount,
  selection,
  selected,
  isDisabled,
  activeKey,
  tabKey,
  rowLabel,
  rowMenu,
  expand,
  onFocusKey,
  onToggle,
  onRowKey,
  onRowClick,
}: {
  label: string;
  head: ReactNode;
  bodyRef: RefObject<HTMLTableSectionElement | null>;
  rows: T[];
  rowKey: (row: T) => string;
  wideColumns: DataTableProps<T>["columns"];
  colCount: number;
  selection: DataTableProps<T>["selection"];
  selected: ReadonlySet<string>;
  isDisabled: DataTableProps<T>["isDisabled"];
  activeKey: string | undefined;
  tabKey: string | undefined;
  rowLabel: DataTableProps<T>["rowLabel"];
  rowMenu: DataTableProps<T>["rowMenu"];
  expand: DataTableProps<T>["expand"];
  onFocusKey: (key: string) => void;
  onToggle: (key: string) => void;
  onRowKey: (e: KeyboardEvent<HTMLTableRowElement>, row: T, idx: number) => void;
  onRowClick: (e: MouseEvent<HTMLTableRowElement>, row: T) => void;
}) {
  return (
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
              const first = wideColumns[0]?.cell(row);
              return (
                <DataTableRow<T>
                  key={key}
                  row={row}
                  idx={idx}
                  keyValue={key}
                  wideColumns={wideColumns}
                  colCount={colCount}
                  selection={selection}
                  selected={selected.has(key)}
                  disabled={!!isDisabled?.(row)}
                  active={key === activeKey}
                  inTabRow={key === tabKey ? 0 : -1}
                  rowName={rowLabel?.(row) ?? rowNameOf(first) ?? key}
                  menuItems={rowMenu?.(row)}
                  extra={expand?.(row)}
                  onFocusKey={onFocusKey}
                  onToggle={onToggle}
                  onRowKey={onRowKey}
                  onRowClick={onRowClick}
                />
              );
            })}
          </tbody>
        </DensityContext>
      </table>
    </TableScroll>
  );
}

function DataTableFooter<T>({
  pagination,
  paging,
  kind,
  pageError,
}: {
  pagination: DataTableProps<T>["pagination"];
  paging: TablePaging | undefined;
  kind: "loading" | "error" | "no-results" | "empty" | null;
  pageError: TablePaging["error"] | null;
}) {
  return (
    <>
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
    </>
  );
}

function DataTableRowSheet<T>({
  rowMenu,
  mappedCompact,
  sheetRow,
  sheetName,
  onClose,
}: {
  rowMenu: DataTableProps<T>["rowMenu"];
  mappedCompact: boolean;
  sheetRow: T | undefined;
  sheetName: string | undefined;
  onClose: () => void;
}) {
  const t = useDesignT();
  if (!rowMenu || (!mappedCompact && sheetRow === undefined)) return null;
  // Mounted while its row is chosen, so leaving compact with a sheet up does not drop it.
  return (
    <ActionSheet
      open={sheetRow !== undefined}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={sheetName ?? t("overlay.actions")}
      items={sheetRow === undefined ? [] : (rowMenu(sheetRow) ?? [])}
    />
  );
}

function buildListMore(
  paging: TablePaging | undefined,
  t: ReturnType<typeof useDesignT>,
): ListMoreProps {
  if (!paging) return {};
  return {
    onLoadMore: () =>
      paging.error ? paging.error.retry() : paging.onPage(paging.page + 1, "append"),
    hasMore: paging.error != null || pagingHasNext(paging),
    loadingMore: paging.loading === true,
    loadMoreError: paging.error ? (paging.error.message ?? t("table.loadFailed")) : null,
  };
}

function sliceWidePageRows<T>(
  givenRows: T[],
  paging: TablePaging | undefined,
  pagingWide: boolean,
): T[] {
  // Rows appended below 600 hold pages `first` to `page`: from 600 only page `page`'s are drawn.
  if (pagingWide && paging?.first !== undefined && paging.first < paging.page) {
    return givenRows.slice((paging.page - paging.first) * paging.size);
  }
  return givenRows;
}

function useTableSelection<T>(
  rows: T[],
  rowKey: (row: T) => string,
  selection: DataTableProps<T>["selection"],
  isDisabled: DataTableProps<T>["isDisabled"],
) {
  const selected = selection?.selected ?? new Set<string>();
  const selectable = rows.filter((r) => !isDisabled?.(r)).map(rowKey);
  const selectedCount = selectable.filter((k) => selected.has(k)).length;
  const allState = resolveAllSelectionState(selectedCount, selectable.length);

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
  return { selected, selectable, allState, toggle, toggleAll };
}

function useTableRowNavigation<T>(
  rows: T[],
  rowKey: (row: T) => string,
  selection: DataTableProps<T>["selection"],
  isDisabled: DataTableProps<T>["isDisabled"],
  toggle: (key: string) => void,
  onOpen: DataTableProps<T>["onOpen"],
  bodyRef: RefObject<HTMLTableSectionElement | null>,
) {
  const [focusKey, setFocusKey] = useState<string | undefined>();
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

  return { tabKey, setFocusKey, focusRow, onRowKey, onRowClick };
}
