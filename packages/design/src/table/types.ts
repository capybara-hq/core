import type { ReactNode } from "react";
import type { PaginationProps } from "../display/pagination";
import type { MenuItem } from "../overlays/menus";

export type Column<T> = {
  key: string;
  header: string;
  cell(row: T): ReactNode;
  align?: "left" | "right";
  tone?: "ink" | "muted";
  sortable?: boolean;
  width?: number;
  /** Reserve space in the wide table without fitting unbounded names or identifiers. */
  minWidth?: number;
  /**
   * The cell wraps onto more lines instead of an ellipsis (spec §6.6): for short lists that must
   * stay readable (a model's capabilities), never for names or ids.
   */
  wrap?: boolean;
  /**
   * The column takes its content's width and never truncates (spec §6.6): a short id, a version,
   * a relative time beside a `wrap` column, which then takes the rest of the row.
   */
  fit?: boolean;
  /** Omit this column in narrow page bodies when row detail also exposes the value. */
  secondary?: boolean;
  /**
   * The cell holds its own control (a switch): a click inside it does not open the row
   * (`onOpen`), so the control works without opening the row's Sheet.
   */
  interactive?: boolean;
  /**
   * The column's role in the grouped rows below 600 (responsive spec §4.2, design spec §6.6).
   * `title`: the first line (when none declares it, the first column without a role that is not
   * `interactive`; an `interactive` declared title does not open the row); `subtitle` / `meta`:
   * the muted and faint lines (several are joined with a middle dot); `trailing`: at most one, at
   * the end of the row; `hidden`: not drawn. A table where any column declares a role draws the
   * grouped rows, and a column without a role is not drawn there; no declaration keeps the
   * stacked rows.
   */
  compact?: "title" | "subtitle" | "meta" | "trailing" | "hidden";
  /**
   * The column exists only in the grouped rows below 600 (design spec §6.6): it needs a `compact`
   * role other than `hidden`, and the wide table draws no header, no cells and no sort entry for
   * it (a plain-text line that a richer wide column already shows).
   */
  compactOnly?: true;
};

export type SortDir = "asc" | "desc";

/**
 * The pages of a table read by page number (spec §6.6 "Pages"; table pagination spec §2.2,
 * §2.6). From 600 up the table draws Pagination under it (sizes 20 / 50 / 100); below 600 the
 * infinite-scroll end of its rows, which asks for `onPage(page + 1, "append")` as it comes into
 * view (the caller appends the rows it read, and `page` is then the last page read).
 */
export type TablePaging = {
  /** The page shown (from 600) or the last page read (below 600), 1-based. */
  page: number;
  /**
   * The first page `rows` hold when the caller appends pages (`rows` hold pages `first` to
   * `page`, each `size` rows but the last): from 600 the table draws only page `page`'s rows, so
   * one list of rows serves both forms. Default `page` (`rows` are one page).
   */
  first?: number | undefined;
  /** Rows per page. */
  size: number;
  /** The number of matching rows; with `totalCapped`, the cap the count stopped at. */
  total: number;
  /** The count stopped at its cap (10,000): "over N · page x", next from `hasNext`. */
  totalCapped?: boolean | undefined;
  /** Whether a page follows `page` (the server's word); default: `page` before the last page. */
  hasNext?: boolean | undefined;
  /** The per-page choices (default 20 / 50 / 100). */
  sizes?: number[] | undefined;
  /** Pagination asks for a page; below 600 the rows' end asks for the next with `"append"`. */
  onPage(page: number, how?: "append"): void;
  onSize(size: number): void;
  /**
   * A page is being read: from 600 the rows shown stay, dimmed, under the table's loading bar
   * (no skeleton between pages); below 600 the end's skeleton row.
   */
  loading?: boolean | undefined;
  /**
   * The last page read failed: from 600 the table's error state with Retry (the code and request
   * id when given); below 600 the end's retry row with `message` (default "Failed to load").
   */
  error?: { retry(): void; code?: string; requestId?: string; message?: string } | null | undefined;
};

/**
 * A table that reads more than one page passes `paging` (Pagination from 600 up, infinite scroll
 * below; table pagination spec §2.6); it never takes load-more (`ListMoreProps` stay on
 * ObjectList, CardGrid and ItemList).
 */
export type DataTableProps<T> = {
  columns: Column<T>[];
  rows: T[];
  rowKey(row: T): string;
  label: string;
  state?: "ready" | "loading" | "error";
  error?: { code: string; requestId?: string; onRetry(): void };
  empty?: { title: string; hint?: string; action?: ReactNode };
  noResults?: { description: string; onClear(): void };
  toolbar?: ReactNode;
  /** The toolbar's right end (sort, view switch), right-aligned as the signed reference draws it. */
  toolbarEnd?: ReactNode;
  selection?: { selected: ReadonlySet<string>; onChange(next: Set<string>): void };
  bulkActions?(selected: ReadonlySet<string>): ReactNode;
  activeKey?: string;
  onOpen?(row: T): void;
  rowMenu?(row: T): MenuItem[];
  expand?(row: T): ReactNode | null;
  isDisabled?(row: T): boolean;
  rowLabel?(row: T): string;
  /** The grouped rows' lead (an avatar or a mark, about 40 px) when a column declares `compact`. */
  compactLead?(row: T): ReactNode;
  /** Keep the title and trailing headers on simple rows, or label secondary fields inline. */
  compactLabels?: "columns" | "fields";
  /** Align title and status, or let an event title wrap above its actor and time. */
  compactSummary?: boolean | "event";
  sort?: { key: string; dir: SortDir; onChange(key: string, dir: SortDir): void };
  /**
   * Numbered pages, drawn as given at every width (a client-paged list that holds every row).
   * A table read page by page passes `paging` instead.
   */
  pagination?: PaginationProps;
  /**
   * Pages read by page number ({@link TablePaging}): Pagination from 600 up, infinite scroll
   * below. Never together with `pagination` (an error in development).
   */
  paging?: TablePaging;
  /** Row height step (spec §6.6): dense 28, default 32, roomy 44 (two lines or a thumbnail). */
  rowHeight?: "dense" | "default" | "roomy";
  /**
   * true: the table sits on the `panel` ground. false: no ground of its own, for a table inside a
   * box or flush with the content area. Default: framed on the page ground and in a pane,
   * unframed inside a box (a Card, a flush form card, a Dialog or Sheet, an inline card, a
   * property section; spec §6.6, §1 "One box is enough").
   */
  framed?: boolean;
};
