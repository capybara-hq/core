import { DataTable } from "@capybara-hq/design";
import { act, cleanup, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PagedArgs, pagedUrlOf } from "../src/lib/paged-url";
import { defineQuery } from "../src/lib/query/define";
import { type PagedAnswer, usePagedQuery } from "../src/lib/query/paged";
import { pageElement, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

// `usePagedQuery` (table pagination spec §2.3, §2.5, §2.6): the address holds the page, size,
// snapshot and filters; below 600 the table's end appends pages; the next page is prefetched.

type F = { actor: string };
const blank: F = { actor: "" };
type Row = { id: number };

/** A log of `rows` events, newest first; a read without a snapshot fixes it at the newest. */
function server(rows = 45) {
  const state = { newest: rows, fail: new Set<number>(), hold: null as Promise<void> | null };
  const calls: PagedArgs<F>[] = [];
  const read = async (a: PagedArgs<F>): Promise<PagedAnswer<Row>> => {
    calls.push(a);
    if (state.hold) await state.hold;
    if (state.fail.has(a.page)) {
      const { ApiClientError } = await import("../src/lib/api");
      throw new ApiClientError(500, "internal", "boom");
    }
    const asOf = a.asOf ?? `s${state.newest}`;
    const top = Number(asOf.slice(1));
    const all = Array.from({ length: top }, (_, i) => ({ id: top - i }));
    const items = all.slice((a.page - 1) * a.size, a.page * a.size);
    return {
      items,
      page: a.page,
      size: a.size,
      total: all.length,
      totalCapped: false,
      asOf,
      newer: state.newest - top,
    };
  };
  const def = (a: PagedArgs<F>) =>
    defineQuery({ key: ["test", "paged", a], fn: () => read(a), freshness: "events" });
  return { state, calls, def };
}

function at(search: string) {
  window.history.replaceState(null, "", `/admin/audit${search}`);
}

function mount(s: ReturnType<typeof server>) {
  const qc = testQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => pageElement(children, { client: qc });
  const initial = pagedUrlOf(new URLSearchParams(window.location.search), blank);
  const r = renderHook(() => usePagedQuery(s.def, initial), { wrapper });
  return { qc, ...r };
}
const ids = (rows: Row[]) => rows.map((r) => r.id);

beforeEach(() => at(""));
afterEach(() => cleanup());

describe("usePagedQuery", () => {
  it("reads page 1 live and nothing more; once paged, it prefetches the next page under the snapshot", async () => {
    const s = server();
    const { result } = mount(s);
    expect(result.current.state).toBe("loading");
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(ids(result.current.rows)).toEqual(Array.from({ length: 20 }, (_, i) => 45 - i));
    expect(result.current.paging).toMatchObject({ page: 1, first: 1, size: 20, total: 45 });
    expect(result.current.paging.hasNext).toBe(true);
    // page 1 is read live, and nothing is prefetched before the person pages
    expect(s.calls).toEqual([{ page: 1, size: 20, filters: blank }]);
    // rows arrive meanwhile; page 2 is the snapshot's page 2
    s.state.newest = 50;
    act(() => result.current.paging.onPage(2));
    expect(window.location.search).toBe("?page=2&asOf=s45");
    await waitFor(() => expect(result.current.paging.loading).toBe(false));
    expect(ids(result.current.rows)[0]).toBe(25);
    expect(result.current.paging.page).toBe(2);
    expect(s.calls[1]).toEqual({ page: 2, size: 20, asOf: "s45", filters: blank });
    // now that the person pages, page 3 (the last) is prefetched under the snapshot
    await waitFor(() => expect(s.calls).toHaveLength(3));
    expect(s.calls.at(-1)).toEqual({ page: 3, size: 20, asOf: "s45", filters: blank });
    // back to page 1 keeps the snapshot
    act(() => result.current.paging.onPage(1));
    expect(window.location.search).toBe("?asOf=s45");
  });

  it("a reload on page 3 reads page 3 of the address's snapshot", async () => {
    at("?page=3&asOf=s45");
    const s = server(60);
    const { result } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(s.calls[0]).toEqual({ page: 3, size: 20, asOf: "s45", filters: blank });
    expect(ids(result.current.rows)).toEqual([5, 4, 3, 2, 1]);
    expect(result.current.newer).toBe(15);
    expect(result.current.paging.hasNext).toBe(false);
  });

  it("a page past 1 without a snapshot writes its answer's snapshot, read once", async () => {
    at("?page=2");
    const s = server();
    const { result } = mount(s);
    await waitFor(() => expect(window.location.search).toBe("?page=2&asOf=s45"));
    expect(result.current.state).toBe("ready");
    expect(s.calls.filter((c) => c.page === 2)).toHaveLength(1);
  });

  it.each([
    [40, 2],
    [20, 1],
  ])("recovers a shared empty page under its snapshot with %i results", async (total, last) => {
    at("?page=3&actor=a1&tab=x#events");
    const s = server(total);
    const initial = pagedUrlOf(new URLSearchParams(window.location.search), blank);
    function Events() {
      const { rows, paging } = usePagedQuery(s.def, initial);
      return (
        <DataTable
          label="Events"
          rows={rows}
          rowKey={(r) => String(r.id)}
          columns={[{ key: "id", header: "ID", cell: (r) => String(r.id) }]}
          paging={paging}
        />
      );
    }
    renderPage(<Events />, { client: testQueryClient() });
    const asOf = `s${total}`;
    const filters = { actor: "a1" };
    await waitFor(() =>
      expect(pagedUrlOf(new URLSearchParams(window.location.search), blank)).toEqual({
        page: last,
        size: 20,
        asOf,
        filters,
      }),
    );
    expect(await screen.findByRole("cell", { name: "20" })).toBeTruthy();
    expect(s.calls).toEqual([
      { page: 3, size: 20, filters },
      { page: last, size: 20, asOf, filters },
    ]);
    expect(new URLSearchParams(window.location.search).get("tab")).toBe("x");
    expect(window.location.hash).toBe("#events");
  });

  it("a filter or size change goes to page 1 and drops the snapshot", async () => {
    at("?page=2&asOf=s45&tab=x");
    const s = server();
    const { result } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("ready"));
    act(() => result.current.setFilters({ actor: "a1" }));
    expect(window.location.search).toBe("?tab=x&actor=a1");
    expect(result.current.filters).toEqual({ actor: "a1" });
    expect(result.current.filtered).toBe(true);
    await waitFor(() => expect(s.calls.at(-1)?.filters).toEqual({ actor: "a1" }));
    expect(s.calls).toContainEqual({ page: 1, size: 20, filters: { actor: "a1" } });
    act(() => result.current.paging.onSize(50));
    expect(window.location.search).toBe("?tab=x&size=50&actor=a1");
  });

  it("protects cached rows only while switching pages, not during a same-page refresh", async () => {
    const s = server();
    const { result, qc } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("ready"));
    act(() => result.current.setFilters({ actor: "a1" }));
    await waitFor(() => expect(result.current.paging.loading).toBe(false));
    await act(async () => {
      await qc.invalidateQueries({ refetchType: "none" });
    });
    let release = () => {};
    s.state.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      act(() => result.current.setFilters({ actor: "" }));
      expect(result.current.paging.loading).toBe(false);
      expect(result.current.replacingRows).toBe(true);
    } finally {
      act(() => release());
      s.state.hold = null;
    }
    await waitFor(() => expect(result.current.replacingRows).toBe(false));
    s.state.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      act(() => {
        void qc.invalidateQueries();
      });
      await waitFor(() => expect(result.current.pageReads()[0]?.isFetching).toBe(true));
      expect(result.current.replacingRows).toBe(false);
    } finally {
      act(() => release());
      s.state.hold = null;
    }
  });

  it("keeps the rows shown while another page is read", async () => {
    const s = server();
    const { result } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("ready"));
    let release = () => {};
    s.state.hold = new Promise<void>((r) => {
      release = r;
    });
    act(() => result.current.paging.onPage(3));
    expect(result.current.paging).toMatchObject({ page: 3, first: 3, loading: true });
    expect(result.current.replacingRows).toBe(true);
    expect(ids(result.current.rows)[0]).toBe(45);
    act(() => release());
    s.state.hold = null;
    await waitFor(() => expect(result.current.paging.loading).toBe(false));
    expect(ids(result.current.rows)).toEqual([5, 4, 3, 2, 1]);
  });

  it("a failed page keeps the rows and offers its retry", async () => {
    const s = server();
    const { result } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("ready"));
    s.state.fail.add(3);
    act(() => result.current.paging.onPage(3));
    await waitFor(() => expect(result.current.paging.error).not.toBeNull());
    expect(result.current.state).toBe("ready");
    expect(result.current.paging.loading).toBe(false);
    expect(result.current.paging.error?.code).toBe("internal");
    expect(result.current.replacingRows).toBe(true);
    expect(ids(result.current.rows)[0]).toBe(45);
    s.state.fail.clear();
    act(() => result.current.paging.error?.retry());
    await waitFor(() => expect(ids(result.current.rows)).toEqual([5, 4, 3, 2, 1]));
  });

  it("a failed first read is the error state", async () => {
    const s = server();
    s.state.fail.add(1);
    const { result } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("error"));
    expect(result.current.code).toBe("internal");
  });

  it("appends pages below 600 under the first page's snapshot, the address unchanged", async () => {
    const s = server();
    const { result } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("ready"));
    s.state.newest = 50;
    act(() => result.current.paging.onPage(2, "append"));
    await waitFor(() => expect(result.current.paging.page).toBe(2));
    expect(result.current.paging.first).toBe(1);
    expect(ids(result.current.rows)).toEqual(Array.from({ length: 40 }, (_, i) => 45 - i));
    expect(window.location.search).toBe("");
    // a page not after the last read is not appended
    act(() => result.current.paging.onPage(5, "append"));
    expect(result.current.paging.page).toBe(2);
    act(() => result.current.paging.onPage(3, "append"));
    await waitFor(() => expect(result.current.rows).toHaveLength(45));
    expect(result.current.paging).toMatchObject({ page: 3, first: 1, hasNext: false });
    expect(s.calls.filter((c) => c.page > 1).every((c) => c.asOf === "s45")).toBe(true);
    // a page from Pagination starts over at that page
    act(() => result.current.paging.onPage(2));
    expect(window.location.search).toBe("?page=2&asOf=s45");
    await waitFor(() => expect(result.current.paging.first).toBe(2));
    expect(result.current.rows).toHaveLength(20);
  });

  it("an appended page in flight shows the pages read and the last read page", async () => {
    const s = server();
    const { result, qc } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("ready"));
    // forget the prefetched page 2, then hold its read
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    qc.removeQueries({ predicate: (q) => (q.queryKey[2] as PagedArgs<F> | undefined)?.page === 2 });
    let release = () => {};
    s.state.hold = new Promise<void>((r) => {
      release = r;
    });
    act(() => result.current.paging.onPage(2, "append"));
    expect(result.current.paging).toMatchObject({ page: 1, first: 1, loading: true });
    expect(result.current.replacingRows).toBe(false);
    expect(result.current.rows).toHaveLength(20);
    act(() => release());
    s.state.hold = null;
    await waitFor(() => expect(result.current.rows).toHaveLength(40));
  });

  it("refreshNewer reads page 1 of a new snapshot", async () => {
    at("?page=2&asOf=s45");
    const s = server();
    const { result } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("ready"));
    s.state.newest = 48;
    act(() => result.current.refreshNewer());
    expect(window.location.search).toBe("");
    await waitFor(() => expect(ids(result.current.rows)[0]).toBe(48));
    expect(result.current.paging.page).toBe(1);
    expect(result.current.newer).toBe(0);
  });

  it("a filter change sticks on a Next history entry (state marked __NA) and Next's params follow", async () => {
    window.history.replaceState({ __NA: true }, "", "/admin/audit");
    const s = server();
    const { result, rerender } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("ready"));
    act(() => result.current.setFilters({ actor: "a2" }));
    rerender();
    expect(result.current.filters).toEqual({ actor: "a2" });
    expect(window.location.search).toBe("?actor=a2");
    await waitFor(() =>
      expect(s.calls.at(-1)).toEqual({ page: 1, size: 20, filters: { actor: "a2" } }),
    );
    act(() => result.current.paging.onPage(2));
    rerender();
    expect(result.current.filters).toEqual({ actor: "a2" });
    await waitFor(() => expect(result.current.paging.page).toBe(2));
  });

  it("uses the current address when Back remounts a page with stale server props", async () => {
    const s = server();
    const stale = pagedUrlOf(new URLSearchParams("actor=removed&page=3&asOf=s22"), blank);
    at("?size=50");
    const qc = testQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) =>
      pageElement(children, { client: qc });
    const { result } = renderHook(() => usePagedQuery(s.def, stale), { wrapper });
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(result.current.filters).toEqual(blank);
    expect(s.calls).toEqual([{ page: 1, size: 50, filters: blank }]);
  });

  it("follows a navigation to another address", async () => {
    const s = server();
    const { result, rerender } = mount(s);
    await waitFor(() => expect(result.current.state).toBe("ready"));
    at("?page=2&asOf=s45&actor=a2");
    rerender();
    expect(result.current.filters).toEqual({ actor: "a2" });
    await waitFor(() => expect(result.current.paging.page).toBe(2));
    expect(s.calls).toContainEqual({ page: 2, size: 20, asOf: "s45", filters: { actor: "a2" } });
  });
});
