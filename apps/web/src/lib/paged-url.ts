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

/** The paging names the address keeps; a table's filters never use them. */
const PAGING_NAMES = ["page", "size", "asOf"] as const;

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
export function pagedUrlOf<F extends PagedFilters>(search: Search, blank: F): PagedUrl<F> {
  const filters = { ...blank };
  for (const name of Object.keys(blank) as (keyof F & string)[]) {
    const v = get(search, name);
    if (v !== undefined) filters[name] = v.slice(0, MAX_VALUE) as F[typeof name];
  }
  const asOf = get(search, "asOf")?.slice(0, MAX_VALUE);
  return {
    page: parsePage(get(search, "page")),
    size: parseSize(get(search, "size")),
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
 */
export function pagedSearchOf<F extends PagedFilters>(
  u: PagedUrl<F>,
  current: URLSearchParams = new URLSearchParams(),
): string {
  const q = new URLSearchParams(current);
  for (const name of [...PAGING_NAMES, ...Object.keys(u.filters)]) q.delete(name);
  if (u.page !== 1) q.set("page", String(u.page));
  if (u.size !== DEFAULT_PAGE_SIZE) q.set("size", String(u.size));
  if (u.asOf !== undefined) q.set("asOf", u.asOf);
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
