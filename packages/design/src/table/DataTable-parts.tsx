import {
  Fragment,
  isValidElement,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
} from "react";
import { Button, IconButton } from "../controls/button";
import { Select } from "../controls/select";
import { Checkbox } from "../controls/toggles";
import { ListEnd, type ListMoreProps } from "../display/list-end";
import { rowActionsLabel } from "../display/row-actions-label";
import { SkeletonBox, SkeletonText } from "../display/skeleton";
import { Icon } from "../icons/icon";
import { Menu, type MenuItem, menuActions } from "../overlays/menus";
import { useDesignT } from "../provider";
import { CellTitle } from "./cell-title";
import { CompactHeader, CompactRow, compactRoles } from "./compact-rows";
import { EmptyArea } from "./empty";
import { revealRowControl } from "./table-scroll";
import type { Column, DataTableProps, TablePaging } from "./types";

/**
 * Explicit table roles (spec §6.6): below 600 the stacked rows give the table's elements block,
 * grid and flex display, and WebKit then drops their implicit table semantics. Spread from here
 * because the roles look redundant to a linter that only sees the elements.
 */
export const ROLE = {
  table: { role: "table" },
  rowgroup: { role: "rowgroup" },
  row: { role: "row" },
  columnheader: { role: "columnheader" },
  cell: { role: "cell" },
} as const;

export function titleOf(node: ReactNode): string | undefined {
  return typeof node === "string" || typeof node === "number" ? String(node) : undefined;
}

/** A wrap column's content as a list of strings (spec §6.6), else null. */
export function stringList(node: ReactNode): string[] | null {
  return Array.isArray(node) && node.every((x) => typeof x === "string") ? node : null;
}

/**
 * A wrap column's list: one no-break unit per item, each keeping its " · ", so a wrapped line
 * breaks only between items (never inside a word like "cache", never before a separator).
 */
export function cellList(items: string[]): ReactNode {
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
export function rowNameOf(node: ReactNode): string | undefined {
  if (isValidElement<{ title: string }>(node) && node.type === CellTitle) return node.props.title;
  return typeof node === "string" ? node : undefined;
}

export function resolveAllSelectionState(
  selectedCount: number,
  selectableCount: number,
): boolean | "indeterminate" {
  if (selectedCount === 0) return false;
  if (selectedCount === selectableCount) return true;
  return "indeterminate";
}

export function resolveTableEmptyKind(
  state: DataTableProps<unknown>["state"],
  rowsLength: number,
  pagingLoading: boolean | undefined,
  pageError: unknown,
  hasNoResults: boolean,
): "loading" | "error" | "no-results" | "empty" | null {
  if (state === "loading" || (state === "ready" && rowsLength === 0 && pagingLoading)) {
    return "loading";
  }
  if (state === "error" || pageError !== null) return "error";
  if (rowsLength === 0) return hasNoResults ? "no-results" : "empty";
  return null;
}

function sortAriaAttr(dir: "asc" | "desc" | undefined): "ascending" | "descending" | undefined {
  if (dir === "asc") return "ascending";
  if (dir === "desc") return "descending";
  return undefined;
}

function sortIconName(
  dir: "asc" | "desc" | undefined,
): "arrow-up" | "arrow-down" | "arrow-up-down" {
  if (dir === "asc") return "arrow-up";
  if (dir === "desc") return "arrow-down";
  return "arrow-up-down";
}

export function DataTableHead<T>({
  wideColumns,
  selection,
  narrow,
  allState,
  toggleAll,
  selectableCount,
  sort,
  hasRowMenu,
}: {
  wideColumns: Column<T>[];
  selection: DataTableProps<T>["selection"];
  narrow: boolean;
  allState: boolean | "indeterminate";
  toggleAll: () => void;
  selectableCount: number;
  sort: DataTableProps<T>["sort"];
  hasRowMenu: boolean;
}) {
  const t = useDesignT();
  return (
    <thead {...ROLE.rowgroup}>
      <tr {...ROLE.row}>
        {selection ? (
          <th className="cb-table-check" scope="col" {...ROLE.columnheader} data-part="header-cell">
            {narrow ? null : (
              <Checkbox
                checked={allState}
                onChange={toggleAll}
                aria-label={t("table.selectAll")}
                disabled={selectableCount === 0}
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
              aria-sort={sortAriaAttr(current?.dir)}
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
                    <Icon name={sortIconName(current?.dir)} size={12} />
                  </span>
                </button>
              ) : (
                c.header
              )}
            </th>
          );
        })}
        {hasRowMenu ? (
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
}

export function DataTableNarrowBar<T>({
  wideColumns,
  selection,
  mapped,
  allState,
  toggleAll,
  selectableCount,
  sort,
}: {
  wideColumns: Column<T>[];
  selection: DataTableProps<T>["selection"];
  mapped: boolean;
  allState: boolean | "indeterminate";
  toggleAll: () => void;
  selectableCount: number;
  sort: DataTableProps<T>["sort"];
}) {
  const t = useDesignT();
  const sortOptions =
    sort === undefined
      ? []
      : wideColumns
          .filter((c) => c.sortable)
          .flatMap((c) => [
            { value: `${c.key}:asc`, label: t("table.sortAsc").replace("{column}", c.header) },
            { value: `${c.key}:desc`, label: t("table.sortDesc").replace("{column}", c.header) },
          ]);
  if (!((selection && !mapped) || sortOptions.length > 0)) return null;
  const sortValue = sort ? `${sort.key}:${sort.dir}` : "";
  return (
    <div className="cb-table-narrow-bar" data-part="table-narrow-bar">
      {selection && !mapped ? (
        <Checkbox
          checked={allState}
          onChange={toggleAll}
          label={t("table.selectAll")}
          disabled={selectableCount === 0}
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
  );
}

function DataTableMenuCell({
  menuItems,
  inTabRow,
}: {
  menuItems: MenuItem[] | undefined;
  inTabRow: number;
}) {
  const t = useDesignT();
  if (menuItems === undefined) return null;
  if (menuActions(menuItems).length === 0) {
    // This row has no available action: keep the cell so columns align, draw no ⋯
    return (
      <td className="cb-table-menu" {...ROLE.cell} data-part="menu-cell" data-no-open="true" />
    );
  }
  return (
    <td className="cb-table-menu" {...ROLE.cell} data-part="menu-cell" data-no-open="true">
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
  );
}

export function DataTableRow<T>({
  row,
  idx,
  keyValue,
  wideColumns,
  colCount,
  selection,
  selected,
  disabled,
  active,
  inTabRow,
  rowName,
  menuItems,
  extra,
  onFocusKey,
  onToggle,
  onRowKey,
  onRowClick,
}: {
  row: T;
  idx: number;
  keyValue: string;
  wideColumns: Column<T>[];
  colCount: number;
  selection: DataTableProps<T>["selection"];
  selected: boolean;
  disabled: boolean;
  active: boolean;
  inTabRow: number;
  rowName: string;
  menuItems: MenuItem[] | undefined;
  extra: ReactNode;
  onFocusKey: (key: string) => void;
  onToggle: (key: string) => void;
  onRowKey: (e: KeyboardEvent<HTMLTableRowElement>, row: T, idx: number) => void;
  onRowClick: (e: MouseEvent<HTMLTableRowElement>, row: T) => void;
}) {
  const t = useDesignT();
  const states = [active ? "active" : "", selected ? "checked" : "", disabled ? "disabled" : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <Fragment>
      <tr
        className="cb-table-row"
        {...ROLE.row}
        data-part="row"
        data-row-key={keyValue}
        data-state={states || undefined}
        aria-current={active ? "true" : undefined}
        tabIndex={inTabRow}
        // Focus entering any control in the row (a checkbox click) also makes it the Tab-stop row
        onFocus={(event) => {
          onFocusKey(keyValue);
          revealRowControl(event.currentTarget, event.target);
        }}
        onKeyDown={(e) => onRowKey(e, row, idx)}
        onClick={(e) => onRowClick(e, row)}
      >
        {selection ? (
          <td className="cb-table-check" {...ROLE.cell} data-part="cell" data-no-open="true">
            <Checkbox
              checked={selected}
              onChange={() => onToggle(keyValue)}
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
              <span className="cb-table-cell" title={list ? list.join(" · ") : titleOf(content)}>
                {list ? cellList(list) : content}
              </span>
            </td>
          );
        })}
        <DataTableMenuCell menuItems={menuItems} inTabRow={inTabRow} />
      </tr>
      {extra ? (
        <tr className="cb-table-expand" {...ROLE.row}>
          <td colSpan={colCount} {...ROLE.cell}>
            {/* Each direct child is one line; CSS adds a └ lead at the start of the line */}
            <div className="cb-table-expand-body">
              {typeof extra === "string" || typeof extra === "number" ? <div>{extra}</div> : extra}
            </div>
          </td>
        </tr>
      ) : null}
    </Fragment>
  );
}

export function DataTableCompactList<T>({
  label,
  labels,
  summary,
  columns,
  rows,
  rowKey,
  isDisabled,
  rowMenu,
  rowLabel,
  compactLead,
  activeKey,
  onOpen,
  expand,
  onSelectSheetKey,
  more,
}: {
  label: string;
  labels: DataTableProps<T>["compactLabels"];
  summary: DataTableProps<T>["compactSummary"];
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  isDisabled: DataTableProps<T>["isDisabled"];
  rowMenu: DataTableProps<T>["rowMenu"];
  rowLabel: DataTableProps<T>["rowLabel"];
  compactLead: DataTableProps<T>["compactLead"];
  activeKey: string | undefined;
  onOpen: DataTableProps<T>["onOpen"];
  expand: DataTableProps<T>["expand"];
  onSelectSheetKey: (key: string) => void;
  more: ListMoreProps;
}) {
  const t = useDesignT();
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the explicit table role is spread (ROLE)
    <div
      className="cb-table-compact"
      {...ROLE.table}
      aria-label={label}
      data-part="table-compact"
      data-labels={labels}
      data-summary={summary && !labels && !expand ? summary : undefined}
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
              onMenu={() => onSelectSheetKey(key)}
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
}

export function DataTableActionsBar({
  toolbar,
  toolbarEnd,
  bulk,
  bulkRef,
  selected,
  bulkActions,
  narrow,
  onClearSelection,
}: {
  toolbar: ReactNode;
  toolbarEnd: ReactNode;
  bulk: boolean;
  bulkRef: RefObject<HTMLDivElement | null>;
  selected: ReadonlySet<string>;
  bulkActions: ((selected: ReadonlySet<string>) => ReactNode) | undefined;
  narrow: boolean;
  onClearSelection: () => void;
}) {
  const t = useDesignT();
  return (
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
              onClick={onClearSelection}
            />
          ) : (
            <Button variant="ghost" shortcut="Esc" onClick={onClearSelection}>
              {t("table.clearSelection")}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function computeRecoveryPage(
  paging: TablePaging | undefined,
  state: DataTableProps<unknown>["state"],
  rowsLength: number,
): number | undefined {
  if (!paging || state !== "ready") return undefined;
  if (paging.loading || paging.error || paging.hasNext || paging.totalCapped) return undefined;
  if (rowsLength !== 0 || paging.page <= 1) return undefined;
  return Math.max(1, Math.ceil(paging.total / paging.size));
}

export function usePageRecovery(paging: TablePaging | undefined, recoveryPage: number | undefined) {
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
}

export function useScrollOnPageChange(
  shownPage: number | undefined,
  classForm: "compact" | "wide" | null,
  rootRef: RefObject<HTMLDivElement | null>,
) {
  const lastPage = useRef(shownPage);
  useEffect(() => {
    if (lastPage.current === shownPage) return;
    lastPage.current = shownPage;
    if (classForm === "compact") return;
    const root = rootRef.current;
    if (root && root.getBoundingClientRect().top < 0) root.scrollIntoView?.({ block: "start" });
  }, [shownPage, classForm, rootRef]);
}

export function useEscapeClearSelection(hasSelection: boolean, clearSelection: () => void) {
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
}

export function DataTablePanel<T>({
  pageLoading,
  kind,
  more,
  head,
  pageError,
  state,
  error,
  empty,
  noResults,
  tableArea,
  mapped,
}: {
  pageLoading: boolean;
  kind: "loading" | "error" | "no-results" | "empty" | null;
  more: ListMoreProps;
  head: ReactNode;
  pageError: TablePaging["error"] | null;
  state: DataTableProps<T>["state"];
  error: DataTableProps<T>["error"];
  empty: DataTableProps<T>["empty"];
  noResults: DataTableProps<T>["noResults"];
  tableArea: ReactNode;
  mapped: boolean;
}) {
  const resolvedError =
    pageError && state !== "error"
      ? {
          code: pageError.code ?? "",
          ...(pageError.requestId ? { requestId: pageError.requestId } : {}),
          onRetry: pageError.retry,
        }
      : error;
  return (
    <div
      className="cb-table-panel"
      data-part="table"
      data-page-loading={pageLoading && kind === null ? "true" : undefined}
      aria-busy={kind === "loading" || more.loadingMore === true || undefined}
    >
      {pageLoading && kind === null ? (
        <span className="cb-table-loading-bar" data-part="table-loading-bar" aria-hidden="true" />
      ) : null}
      {kind ? (
        <>
          {/* The header only, drawn above every empty state (spec §6.6); hidden from
              assistive tech, the state below carries the meaning. */}
          <table className="cb-table-el" aria-hidden="true">
            {head}
          </table>
          <EmptyArea<T> kind={kind} error={resolvedError} empty={empty} noResults={noResults} />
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
  );
}
