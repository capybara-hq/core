"use client";

import type { TablePaging } from "@capybara-hq/design";
import {
  hashKey,
  keepPreviousData,
  type UseQueryOptions,
  type UseQueryResult,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useSearchParams } from "../../i18n/navigation";
import { replaceAddress } from "../address";
import type { ApiClientError } from "../api";
import {
  hasNextPage,
  isPagedFiltered,
  PAGE_SIZES,
  type PagedArgs,
  type PagedFilters,
  type PagedUrl,
  type PageSize,
  pagedArgsOf,
  pagedSearchOf,
  pagedUrlOf,
} from "../paged-url";
import { useErrorMessage } from "../use-error-message";
import { retryOnMountOf } from "./client";

/**
 * A paged route's answer (table pagination spec §2.3). A table whose rows are edited in place
 * reads without a snapshot: its answer has no `asOf` and no `newer`.
 */
export interface PagedAnswer<T> {
  items: T[];
  page: number;
  size: number;
  /** The matching rows under the snapshot; the cap (10,000) with `totalCapped`. */
  total: number;
  totalCapped: boolean;
  /** The snapshot the answer was read under (the one it fixed when the read had none). */
  asOf?: string | undefined;
  /** Rows above the snapshot matching the filters (capped at 1,000): the new-rows line. */
  newer?: number | undefined;
}

/** The read of one page: a `defineQuery` whose key holds every argument. */
export type PagedDef<A, F extends PagedFilters> = (
  args: PagedArgs<F>,
) => UseQueryOptions<A, ApiClientError>;

export interface PagedOptions {
  /**
   * The address names' prefix of a page's second paged table (`invites`: `invitesPage`,
   * `invitesSize`, `invitesAsOf`; `pagingNamesOf`); none: `page` / `size` / `asOf`.
   */
  prefix?: string;
  /** The caller already parses the live address, including route-specific validation. */
  liveAddress?: boolean;
  /** Reads the page shown again at this interval (a run in progress); `false` or none: never. */
  refetchInterval?: number | false;
}

export interface PagedQuery<T, F extends PagedFilters, A extends PagedAnswer<T> = PagedAnswer<T>> {
  /**
   * The main read: `loading` and `error` only before anything was shown (a later page's failure
   * is `paging.error`), `notFound` on a 404.
   */
  state: "loading" | "ready" | "error" | "notFound";
  /** The kernel code of the failure while `state` is `error`. */
  code: string;
  /** Reads the failed page again. */
  retry(): void;
  /** The rows for `DataTable`: the pages read since the last jump (`paging.first` to `page`). */
  rows: T[];
  /** A page or filter change can replace the rows on screen. Excludes appends and same-page refreshes. */
  replacingRows: boolean;
  /** Inspect individual reads only for live tables that reconcile changes across offset pages. */
  pageReads(): readonly Pick<
    UseQueryResult<A, ApiClientError>,
    "data" | "error" | "isFetching" | "isPlaceholderData" | "refetch"
  >[];
  /** The latest answer shown (its total, snapshot, `newer`, and what else the route answers). */
  answer: A | undefined;
  /** `DataTable`'s `paging`, spread as is. */
  paging: TablePaging;
  /** The filters in the address. */
  filters: F;
  /** Whether a filter is set (an empty answer is the no-results state). */
  filtered: boolean;
  /** Rows added since the snapshot (the "N new events" line); 0 for none. */
  newer: number;
  /** Reads page 1 of a new snapshot (the new-rows line's Refresh). */
  refreshNewer(): void;
  /** New filters: page 1, the snapshot dropped (spec §2.5). */
  setFilters(next: F): void;
}

/** The address with the paged state written (other params and the hash kept). */
function writeAddress<F extends PagedFilters>(u: PagedUrl<F>, prefix: string): void {
  // In an event handler, never during render (web-ssr-location).
  const search = pagedSearchOf(u, new URLSearchParams(window.location.search), prefix);
  replaceAddress(window.location.pathname + search + window.location.hash);
}

/** The blank filters of a filter set (its names, each ""). */
const blankOf = <F extends PagedFilters>(f: F): F =>
  Object.fromEntries(Object.keys(f).map((k) => [k, ""])) as F;

function resolvePagedView<T, A extends PagedAnswer<unknown>>(
  shown: A | undefined,
  earlier: readonly Pick<UseQueryResult<A, ApiClientError>, "data">[],
  currentData: A | undefined,
  lastAnswer: A | undefined,
  first: number,
  last: number,
): { rows: T[]; page: number; rowsFirst: number; answer: A | undefined } {
  const earlierRows = earlier.flatMap((q) => (q.data?.items ?? []) as T[]);
  if (shown !== undefined) {
    return {
      rows: [...earlierRows, ...(shown.items as T[])],
      page: last,
      rowsFirst: first,
      answer: shown,
    };
  }
  if (last > first) {
    // An appended page in flight (or failed): the pages read so far, the end shows the rest.
    return {
      rows: earlierRows,
      page: last - 1,
      rowsFirst: first,
      answer: earlier.at(-1)?.data ?? lastAnswer,
    };
  }
  // Another page in flight (or failed): the rows shown before stay, under the new page number.
  const answer = currentData ?? lastAnswer;
  return {
    rows: (answer?.items ?? []) as T[],
    page: last,
    rowsFirst: last,
    answer,
  };
}

function resolvePagedState<A>(
  error: ApiClientError | null,
  answer: A | undefined,
  failed: ApiClientError | null,
): "loading" | "ready" | "error" | "notFound" {
  if (error?.status === 404) return "notFound";
  if (answer !== undefined) return "ready";
  if (failed !== null) return "error";
  return "loading";
}

function isEmptyPagePastEnd<A extends PagedAnswer<unknown>>(
  shown: A,
  page: number,
  size: number,
): boolean {
  return !shown.totalCapped && shown.items.length === 0 && (page - 1) * size >= shown.total;
}

function adoptedAsOf<A extends PagedAnswer<unknown>, F extends PagedFilters>(
  shown: A | undefined,
  url: PagedUrl<F>,
  first: number,
  last: number,
): string | undefined {
  if (shown === undefined || url.asOf !== undefined || url.page <= 1 || last !== first) {
    return undefined;
  }
  return shown.asOf;
}

/**
 * A table read by page number (table pagination spec §2.3, §2.5, §2.6): its page, size, snapshot
 * and filters live in the address (`initial` is what the page's server props read with
 * `pagedUrlOf`; a navigation to another address is followed, and changes are written with
 * `replaceAddress`). From 600 `DataTable` shows the page `paging.page`; below 600 its end
 * asks for the next page with `"append"`, which this hook reads under the same snapshot and adds
 * to `rows` without touching the address (rows then hold pages `paging.first` to `page`, and the
 * table draws one page of them from 600, so a page never reads the size class). Moving past page
 * 1 writes the first answer's snapshot into the address (page 1 without one stays live); a filter
 * or size change goes back to page 1 without the snapshot. While a page is read the rows shown
 * stay (`paging.loading`); once the person has paged, the next page is prefetched as each page
 * is shown (never on mount: a first paint from the hydrated cache makes no read). A table read
 * without a snapshot (its answers carry no `asOf`) pages and appends the same way, live.
 */
export function usePagedQuery<A extends PagedAnswer<unknown>, F extends PagedFilters>(
  def: PagedDef<A, F>,
  initial: PagedUrl<F>,
  options: PagedOptions = {},
): PagedQuery<A["items"][number], F, A> {
  type T = A["items"][number];
  const prefix = options.prefix ?? "";
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  // The address's state last seen: a change of it (a navigation) wins over the state held here.
  // Back may restore cached page props from before a replaceAddress call. Read the router
  // on mount too, so stale filters never determine the first request.
  const search = useSearchParams();
  const fromUrl = options.liveAddress
    ? initial
    : pagedUrlOf(search, blankOf(initial.filters), prefix);
  const fromKey = pagedSearchOf(fromUrl);
  const [url, setUrl] = useState<PagedUrl<F>>(fromUrl);
  const [seen, setSeen] = useState(fromKey);
  if (seen !== fromKey) {
    setSeen(fromKey);
    setUrl(fromUrl);
  }
  const urlKey = pagedSearchOf(url);
  // The pages read since the last jump: page `first` (the address's) to `last` (appended).
  const [held, setHeld] = useState({ key: urlKey, last: url.page });
  const first = url.page;
  const last = held.key === urlKey ? held.last : first;

  // The snapshot of the pages after the first: the address's, else the first page's answer
  // (cached once it was shown; appending waits for it). A first answer without one: no snapshot.
  const firstKey = def(pagedArgsOf(url)).queryKey;
  const firstAnswer = qc.getQueryData<A>(firstKey);
  const snapshot = url.asOf ?? firstAnswer?.asOf;
  const snapshotKnown = url.asOf !== undefined || firstAnswer !== undefined;
  const argsOf = (page: number): PagedArgs<F> =>
    page === first || url.asOf !== undefined || snapshot === undefined
      ? pagedArgsOf(url, page)
      : { ...pagedArgsOf(url, page), asOf: snapshot };

  const earlier = useQueries({
    queries: Array.from({ length: last - first }, (_, i) => def(argsOf(first + i))),
  });
  const currentOpts = def(argsOf(last));
  const current = useQuery({
    ...currentOpts,
    placeholderData: keepPreviousData,
    retryOnMount: retryOnMountOf(currentOpts.queryKey),
    ...(options.refetchInterval ? { refetchInterval: options.refetchInterval } : {}),
  });
  const shown = current.isPlaceholderData ? undefined : current.data;
  const settled = shown !== undefined;

  // A stale cache hit shows rows immediately on a page change. Wait for that read, but
  // keep controls focused when a mutation refreshes an already displayed page.
  const [readyKey, setReadyKey] = useState<string | null>(urlKey);
  const nextReadyKey = readyKey !== urlKey && current.isFetching ? null : urlKey;
  if (readyKey !== nextReadyKey) setReadyKey(nextReadyKey);

  // The last answer shown: what stays on screen when a later read fails.
  const [lastAnswer, setLastAnswer] = useState<A | undefined>(undefined);
  if (shown !== undefined && shown !== lastAnswer) setLastAnswer(shown);

  const { rows, page, rowsFirst, answer } = resolvePagedView<T, A>(
    shown,
    earlier,
    current.data,
    lastAnswer,
    first,
    last,
  );

  const total = answer?.total ?? 0;
  const hasNext = hasNextPage(page, url.size, total);
  const nextKey = hasNext ? hashKey(def(argsOf(page + 1)).queryKey) : null;
  // Prefetch the next page once the person has paged and a page is shown (under the snapshot it
  // will be read with); never on mount, so a first paint from the hydrated cache reads nothing.
  const [paged, setPaged] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names the read
  useEffect(() => {
    if (!paged || !settled || nextKey === null) return;
    void qc.prefetchQuery(def(argsOf(page + 1)));
  }, [paged, settled, nextKey]);

  // `seen` keeps following the router's params only: a write never sets it, so a render before
  // Next's params catch up cannot take the state back to the address left behind.
  const write = (next: PagedUrl<F>) => {
    const key = pagedSearchOf(next);
    setUrl(next);
    setHeld({ key, last: next.page });
    writeAddress(next, prefix);
  };

  const onPage = (p: number, how?: "append") => {
    setPaged(true);
    if (how === "append") {
      // Below 600: the next page after the last read, under the first page's snapshot.
      if (p === last + 1 && settled && snapshotKnown) setHeld({ key: urlKey, last: p });
      return;
    }
    if (p === url.page && last === first) return;
    // Keep a shared page's first snapshot even if recovery jumps straight to page 1
    // before the adoption effect runs. Only a live first page stays unsnapshotted.
    const asOf = url.asOf ?? (p > 1 || url.page > 1 ? snapshot : undefined);
    write({ ...url, page: p, ...(asOf !== undefined ? { asOf } : {}) });
  };
  const fresh = (next: Partial<Pick<PagedUrl<F>, "size" | "filters">>): PagedUrl<F> => ({
    page: 1,
    size: next.size ?? url.size,
    filters: next.filters ?? url.filters,
  });
  const onSize = (size: number) => {
    const s = PAGE_SIZES.find((x) => x === size);
    if (s !== undefined && s !== url.size) write(fresh({ size: s as PageSize }));
  };
  const setFilters = (filters: F) => write(fresh({ filters }));
  const refreshNewer = () => {
    const next = fresh({});
    void qc.invalidateQueries({ queryKey: def(pagedArgsOf(next)).queryKey, exact: true });
    write(next);
  };

  // A shared page past 1 without a snapshot: its answer's snapshot goes into the address (the
  // answer cached under it, so nothing is read again) and later pages keep it.
  const adoptAsOf = adoptedAsOf(shown, url, first, last);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the snapshot names the change
  useEffect(() => {
    if (adoptAsOf === undefined || shown === undefined) return;
    // An empty page past the end is redirected by DataTable under this snapshot.
    // Adopting the old page here would overwrite the child's navigation.
    if (isEmptyPagePastEnd(shown, url.page, url.size)) return;
    const next = { ...url, asOf: adoptAsOf };
    qc.setQueryData(def(pagedArgsOf(next)).queryKey, shown);
    write(next);
  }, [adoptAsOf]);

  const failed = current.error !== null && !settled ? current.error : null;
  const retry = () => void current.refetch();
  const paging: TablePaging = {
    page,
    first: rowsFirst,
    size: url.size,
    total,
    totalCapped: answer?.totalCapped ?? false,
    hasNext,
    sizes: [...PAGE_SIZES],
    onPage,
    onSize,
    loading: !settled && failed === null,
    error:
      failed !== null && answer !== undefined
        ? { retry, code: failed.code, message: errorMessage(failed) }
        : null,
  };
  const state = resolvePagedState(current.error, answer, failed);
  return {
    state,
    code: failed?.code ?? "",
    retry,
    rows,
    replacingRows: last === first && answer !== undefined && (!settled || nextReadyKey === null),
    pageReads: () => [...earlier, current],
    answer,
    paging,
    filters: url.filters,
    filtered: isPagedFiltered(url.filters),
    newer: answer?.newer ?? 0,
    refreshNewer,
    setFilters,
  };
}
