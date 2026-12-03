"use client";

import type { TablePaging } from "@capybara-hq/design";
import {
  hashKey,
  keepPreviousData,
  type UseQueryOptions,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useSearchParams } from "../../i18n/navigation";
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

/** A paged route's answer (table pagination spec §2.3). */
export interface PagedAnswer<T> {
  items: T[];
  page: number;
  size: number;
  /** The matching rows under the snapshot; the cap (10,000) with `totalCapped`. */
  total: number;
  totalCapped: boolean;
  /** The snapshot the answer was read under (the one it fixed when the read had none). */
  asOf: string;
  /** Rows above the snapshot matching the filters (capped at 1,000): the new-rows line. */
  newer: number;
}

/** The read of one page: a `defineQuery` whose key holds every argument. */
export type PagedDef<T, F extends PagedFilters> = (
  args: PagedArgs<F>,
) => UseQueryOptions<PagedAnswer<T>, ApiClientError>;

export interface PagedQuery<T, F extends PagedFilters> {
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
  /** The latest answer shown (its total, snapshot, `newer`). */
  answer: PagedAnswer<T> | undefined;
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
function writeAddress<F extends PagedFilters>(u: PagedUrl<F>): void {
  // In an event handler, never during render (web-ssr-location).
  const search = pagedSearchOf(u, new URLSearchParams(window.location.search));
  window.history.replaceState(
    window.history.state,
    "",
    window.location.pathname + search + window.location.hash,
  );
}

/** The blank filters of a filter set (its names, each ""). */
const blankOf = <F extends PagedFilters>(f: F): F =>
  Object.fromEntries(Object.keys(f).map((k) => [k, ""])) as F;

/**
 * A table read by page number (table pagination spec §2.3, §2.5, §2.6): its page, size, snapshot
 * and filters live in the address (`initial` is what the page's server props read with
 * `pagedUrlOf`; a navigation to another address is followed, and changes are written with
 * `history.replaceState`). From 600 `DataTable` shows the page `paging.page`; below 600 its end
 * asks for the next page with `"append"`, which this hook reads under the same snapshot and adds
 * to `rows` without touching the address (rows then hold pages `paging.first` to `page`, and the
 * table draws one page of them from 600, so a page never reads the size class). Moving past page
 * 1 writes the first answer's snapshot into the address (page 1 without one stays live); a filter
 * or size change goes back to page 1 without the snapshot. While a page is read the rows shown
 * stay (`paging.loading`); once the person has paged, the next page is prefetched as each page
 * is shown (never on mount: a first paint from the hydrated cache makes no read).
 */
export function usePagedQuery<T, F extends PagedFilters>(
  def: PagedDef<T, F>,
  initial: PagedUrl<F>,
): PagedQuery<T, F> {
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  // The address's state last seen: a change of it (a navigation) wins over the state held here.
  const fromUrl = pagedUrlOf(useSearchParams(), blankOf(initial.filters));
  const fromKey = pagedSearchOf(fromUrl);
  const [url, setUrl] = useState<PagedUrl<F>>(initial);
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
  // (cached once it was shown; appending waits for it).
  const firstKey = def(pagedArgsOf(url)).queryKey;
  const snapshot = url.asOf ?? qc.getQueryData<PagedAnswer<T>>(firstKey)?.asOf;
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
  });
  const shown = current.isPlaceholderData ? undefined : current.data;
  const settled = shown !== undefined;

  // The last answer shown: what stays on screen when a later read fails.
  const [lastAnswer, setLastAnswer] = useState<PagedAnswer<T> | undefined>(undefined);
  if (shown !== undefined && shown !== lastAnswer) setLastAnswer(shown);

  const earlierRows = earlier.flatMap((q) => q.data?.items ?? []);
  let rows: T[];
  let page: number;
  let rowsFirst: number;
  let answer: PagedAnswer<T> | undefined;
  if (shown !== undefined) {
    rows = [...earlierRows, ...shown.items];
    page = last;
    rowsFirst = first;
    answer = shown;
  } else if (last > first) {
    // An appended page in flight (or failed): the pages read so far, the end shows the rest.
    rows = earlierRows;
    page = last - 1;
    rowsFirst = first;
    answer = earlier.at(-1)?.data ?? lastAnswer;
  } else {
    // Another page in flight (or failed): the rows shown before stay, under the new page number.
    answer = current.data ?? lastAnswer;
    rows = answer?.items ?? [];
    page = last;
    rowsFirst = last;
  }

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

  const write = (next: PagedUrl<F>) => {
    const key = pagedSearchOf(next);
    setUrl(next);
    setSeen(key);
    setHeld({ key, last: next.page });
    writeAddress(next);
  };

  const onPage = (p: number, how?: "append") => {
    setPaged(true);
    if (how === "append") {
      // Below 600: the next page after the last read, under the first page's snapshot.
      if (p === last + 1 && settled && snapshot !== undefined) setHeld({ key: urlKey, last: p });
      return;
    }
    if (p === url.page && last === first) return;
    // Past page 1 the pages keep the snapshot they were read under (page 1 alone stays live).
    const asOf = url.asOf ?? (p > 1 ? snapshot : undefined);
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
  const adopt = shown !== undefined && url.asOf === undefined && url.page > 1 && last === first;
  const adoptAsOf = adopt ? shown.asOf : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the snapshot names the change
  useEffect(() => {
    if (adoptAsOf === undefined || shown === undefined) return;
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
  const state =
    current.error?.status === 404
      ? "notFound"
      : answer !== undefined
        ? "ready"
        : failed !== null
          ? "error"
          : "loading";
  return {
    state,
    code: failed?.code ?? "",
    retry,
    rows,
    answer,
    paging,
    filters: url.filters,
    filtered: isPagedFiltered(url.filters),
    newer: answer?.newer ?? 0,
    refreshNewer,
    setFilters,
  };
}
