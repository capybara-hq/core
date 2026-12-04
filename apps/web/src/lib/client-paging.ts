"use client";

import type { TablePaging } from "@capybara-hq/design";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "../i18n/navigation";
import { DEFAULT_PAGE_SIZE, PAGE_SIZES, type PageSize, parsePage, parseSize } from "./paged-url";

/**
 * Client paging of a table that loads its whole list (table pagination spec §2.4, §2.5): the
 * same `DataTable` `paging` as a server-paged table, its page and size in the address.
 */

export interface ClientPagingOptions {
  /**
   * The address names' prefix when a page has two client-paged tables (`invites` reads
   * `invitesPage` / `invitesSize`); none: `page` / `size`.
   */
  prefix?: string;
  /**
   * The page's filters and search, as one value: when it changes the table goes back to page 1
   * (spec §2.5).
   */
  resetKey?: string;
}

export interface ClientPaging<T> {
  /** The rows for `DataTable`: pages 1 to `paging.page` (the table draws one page from 600). */
  rows: T[];
  /** `DataTable`'s `paging`, spread as is. */
  paging: TablePaging;
}

/** The address names of a table's page and size. */
export const clientPagingNames = (prefix?: string) =>
  prefix === undefined || prefix === ""
    ? { page: "page", size: "size" }
    : { page: `${prefix}Page`, size: `${prefix}Size` };

type State = { page: number; size: PageSize };

/** The address with the table's page and size written (other params and the hash kept). */
function writeAddress(names: { page: string; size: string }, s: State): void {
  // In an event handler or an effect, never during render (web-ssr-location).
  const q = new URLSearchParams(window.location.search);
  q.delete(names.page);
  q.delete(names.size);
  if (s.page !== 1) q.set(names.page, String(s.page));
  if (s.size !== DEFAULT_PAGE_SIZE) q.set(names.size, String(s.size));
  const search = q.toString();
  // A null state: Next copies its own history state over it and moves its router's search
  // params to the new address; passing `window.history.state` (marked `__NA`) would leave
  // `useSearchParams` on the old address.
  window.history.replaceState(
    null,
    "",
    window.location.pathname + (search === "" ? "" : `?${search}`) + window.location.hash,
  );
}

const keyOf = (s: State) => `${s.page}/${s.size}`;

/**
 * Pages a whole-loaded list on the client (spec §2.4): from 600 `DataTable` draws Pagination
 * (none while the rows fit one page) and one page of `rows`; below 600 its end asks for the next
 * page with `"append"`, which adds it without touching the address. The page and size live in
 * the address (page 1 and size 20 left out; a navigation is followed, changes are written with
 * `history.replaceState`); a page past the end shows the last page; a change of
 * `options.resetKey` goes back to page 1.
 */
export function useClientPaging<T>(
  all: readonly T[],
  options: ClientPagingOptions = {},
): ClientPaging<T> {
  const names = clientPagingNames(options.prefix);
  const params = useSearchParams();
  const fromUrl: State = {
    page: parsePage(params?.get(names.page) ?? undefined),
    size: parseSize(params?.get(names.size) ?? undefined),
  };
  const fromKey = keyOf(fromUrl);
  const [state, setState] = useState<State>(fromUrl);
  const [seen, setSeen] = useState(fromKey);
  // A navigation (Back, a link) wins over the state held here; with no router (an isolated
  // render) there is no address to follow.
  if (params !== null && seen !== fromKey) {
    setSeen(fromKey);
    setState(fromUrl);
  }

  // `seen` keeps following the router's params only (see usePagedQuery).
  const write = (next: State) => {
    setState(next);
    writeAddress(names, next);
  };

  // A filter or search change goes back to page 1 (written after render).
  const resetKey = options.resetKey ?? "";
  const lastReset = useRef(resetKey);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the reset key names the change
  useEffect(() => {
    if (lastReset.current === resetKey) return;
    lastReset.current = resetKey;
    if (state.page !== 1) write({ ...state, page: 1 });
  }, [resetKey]);

  const last = Math.max(1, Math.ceil(all.length / state.size));
  // A page past the end (rows removed, a shared link) shows the last page.
  const page = Math.min(state.page, last);
  const onPage = (p: number, how?: "append") => {
    const next = Math.min(Math.max(1, Math.floor(p) || 1), last);
    if (how === "append") {
      // Below 600: the next page joins the rows; the address keeps the page it was opened at.
      if (next > page) setState({ ...state, page: next });
      return;
    }
    if (next !== page || next !== state.page) write({ ...state, page: next });
  };
  const onSize = (size: number) => {
    const s = PAGE_SIZES.find((x) => x === size);
    if (s !== undefined && s !== state.size) write({ page: 1, size: s });
  };
  return {
    rows: all.slice(0, page * state.size),
    paging: {
      page,
      first: 1,
      size: state.size,
      total: all.length,
      sizes: [...PAGE_SIZES],
      onPage,
      onSize,
    },
  };
}
