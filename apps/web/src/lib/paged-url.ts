/**
 * A paged table's state in the address (table pagination spec §2.5): `?page=3&size=50&asOf=…`
 * plus the table's filters, so a reload, Back and a shared link land on the same page. Page 1,
 * size 20, no snapshot and empty filters are left out. Pure (no hooks): the page's server props
 * and the route table read the same state the view does, so the first paint finds its page in the
 * cache. The hook that reads and writes it is `usePagedQuery` (`lib/query/paged.ts`).
 */

/** The per-page choices (spec §2.2); the kernel refuses other sizes. */
export const PAGE_SIZES = [20, 50, 100] as const;
export type PageSize = (typeof PAGE_SIZES)[number];
export const DEFAULT_PAGE_SIZE: PageSize = 20;

/** A table's filters as the address holds them: one string each, "" for none. */
export type PagedFilters = Record<string, string>;

/** The filters of a table that has none. */
export type NoFilters = Record<string, never>;
export const NO_FILTERS: NoFilters = {};

/**
 * The address names of a table's page, size and snapshot: `page` / `size` / `asOf`, or with a
 * prefix when a page holds two paged tables (`invites`: `invitesPage` / `invitesSize` /
 * `invitesAsOf`). A table's filters never use them; they are not prefixed.
 */
export const pagingNamesOf = (prefix = "") =>
  prefix === ""
    ? { page: "page", size: "size", asOf: "asOf" }
    : { page: `${prefix}Page`, size: `${prefix}Size`, asOf: `${prefix}AsOf` };

/** The longest value read from the address (a search, an id, a snapshot key). */
const MAX_VALUE = 200;

/** A paged table's state: the page, its size, the snapshot (spec §2.3) and the filters. */
export interface PagedUrl<F extends PagedFilters> {
  page: number;
  size: PageSize;
  /** The snapshot the pages are read under; none while page 1 is read live. */
  asOf?: string | undefined;
  filters: F;
}

/** What a paged route is read with (the `def` of `usePagedQuery` and the route table). */
export interface PagedArgs<F extends PagedFilters> {
  page: number;
  size: PageSize;
  asOf?: string;
  filters: F;
}

type Search = URLSearchParams | Record<string, string | string[] | undefined>;

const get = (s: Search, name: string): string | undefined => {
  if (s instanceof URLSearchParams) return s.get(name) ?? undefined;
  const v = s[name];
  return Array.isArray(v) ? v[0] : v;
};

export const parsePage = (raw: string | undefined): number =>
  raw !== undefined && /^[1-9][0-9]{0,5}$/.test(raw) ? Number(raw) : 1;

export const parseSize = (raw: string | undefined): PageSize =>
  PAGE_SIZES.find((s) => String(s) === raw) ?? DEFAULT_PAGE_SIZE;

/**
 * The paged state of an address (server props or the route's search params). `blank` names the
 * table's filters (each "" there); a filter missing from the address is its blank value.
 */
export function pagedUrlOf<F extends PagedFilters>(
  search: Search,
  blank: F,
  prefix = "",
): PagedUrl<F> {
  const names = pagingNamesOf(prefix);
  const filters = { ...blank };
  for (const name of Object.keys(blank) as (keyof F & string)[]) {
    const v = get(search, name);
    if (v !== undefined) filters[name] = v.slice(0, MAX_VALUE) as F[typeof name];
  }
  const asOf = get(search, names.asOf)?.slice(0, MAX_VALUE);
  return {
    page: parsePage(get(search, names.page)),
    size: parseSize(get(search, names.size)),
    ...(asOf ? { asOf } : {}),
    filters,
  };
}

/** The read of the state's page (the snapshot only when the state has one). */
export function pagedArgsOf<F extends PagedFilters>(u: PagedUrl<F>, page = u.page): PagedArgs<F> {
  return {
    page,
    size: u.size,
    ...(u.asOf !== undefined ? { asOf: u.asOf } : {}),
    filters: u.filters,
  };
}

/**
 * The address's search for the state: `current`'s other params kept, the paging and the filters
 * written, the defaults left out (page 1, size 20, no snapshot, "" filters). "" or `?…`.
 * `prefix` names the paging params of a page's second table ({@link pagingNamesOf}).
 */
export function pagedSearchOf<F extends PagedFilters>(
  u: PagedUrl<F>,
  current: URLSearchParams = new URLSearchParams(),
  prefix = "",
): string {
  const names = pagingNamesOf(prefix);
  const q = new URLSearchParams(current);
  for (const name of [names.page, names.size, names.asOf, ...Object.keys(u.filters)]) {
    q.delete(name);
  }
  if (u.page !== 1) q.set(names.page, String(u.page));
  if (u.size !== DEFAULT_PAGE_SIZE) q.set(names.size, String(u.size));
  if (u.asOf !== undefined) q.set(names.asOf, u.asOf);
  for (const [name, value] of Object.entries(u.filters)) if (value !== "") q.set(name, value);
  const s = q.toString();
  return s === "" ? "" : `?${s}`;
}

/** Whether any filter is set (an empty answer is then the no-results state). */
export const isPagedFiltered = (filters: PagedFilters): boolean =>
  Object.values(filters).some((v) => v !== "");

/**
 * Whether a page follows `page`: before the last page of `total` (a capped total is the cap,
 * and the kernel refuses pages past it, spec §2.3).
 */
export const hasNextPage = (page: number, size: number, total: number): boolean =>
  page < Math.ceil(total / size);

/** A snapshot that is a point in time (the kernel's `timeAsOf`): an ISO 8601 time with a zone. */
const TIME_AS_OF = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * The kernel query of a page read by number (table pagination spec §2.3): `page`, `size`, the
 * snapshot when the table has one (`asOf: "time"`, the kernel's `timeAsOf`; a value the kernel
 * would refuse, such as an edited address, is left out: the read fixes a new snapshot) and the
 * set filters (`""` left out, searches trimmed), under the kernel's names. No leading `?`.
 */
export function pageQueryOf<F extends PagedFilters>(
  args: PagedArgs<F>,
  opts: { asOf?: "time" | "none" } = {},
): string {
  const s = new URLSearchParams();
  s.set("page", String(args.page));
  s.set("size", String(args.size));
  if (opts.asOf === "time" && args.asOf !== undefined && TIME_AS_OF.test(args.asOf)) {
    s.set("asOf", args.asOf);
  }
  for (const [name, value] of Object.entries(args.filters)) {
    const v = value.trim().slice(0, MAX_VALUE);
    if (v !== "") s.set(name, v);
  }
  return s.toString();
}

/**
 * One page of a route read by number without a snapshot (spec §2.3: rows edited in place, such as
 * accounts or members): the kernel's `Page<T>`.
 */
export interface Page<T> {
  items: T[];
  page: number;
  size: number;
  /** The matching rows, at most 10,000 (then `totalCapped`). */
  total: number;
  totalCapped: boolean;
}

/** One page read on a snapshot (the kernel's `Paged<T>`): the snapshot and the rows above it. */
export interface SnapshotPage<T> extends Page<T> {
  asOf: string;
  /** Rows above `asOf` matching the filters (capped at 1,000). */
  newer: number;
}

/**
 * The page size of a temporary whole-list read: page 1 of {@link PAGE_SIZES}' largest. A consumer
 * outside a table (a picker, a name lookup) reads it until the kernel offers a whole-list read.
 */
export const WHOLE_LIST_SIZE = 100;
