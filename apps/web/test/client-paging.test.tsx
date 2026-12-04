import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClientPaging } from "../src/lib/client-paging";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

// `useClientPaging` (table pagination spec §2.4, §2.5): a whole-loaded table paged on the client,
// its page and size in the address; below 600 the table's end appends pages.

const list = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

function at(search: string) {
  window.history.replaceState(null, "", `/settings/members${search}`);
}

function mount(rows: number[], opts: { prefix?: string; resetKey?: string } = {}) {
  return renderHook(
    (p: { rows: number[]; resetKey?: string }) =>
      useClientPaging(p.rows, {
        ...(opts.prefix !== undefined ? { prefix: opts.prefix } : {}),
        ...(p.resetKey !== undefined ? { resetKey: p.resetKey } : {}),
      }),
    { initialProps: { rows, ...(opts.resetKey !== undefined ? { resetKey: opts.resetKey } : {}) } },
  );
}

beforeEach(() => at(""));
afterEach(() => cleanup());

describe("useClientPaging", () => {
  it("reads page 1 at size 20 with an empty address; paging writes page and size, defaults left out", () => {
    const { result } = mount(list(45));
    expect(result.current.paging).toMatchObject({ page: 1, first: 1, size: 20, total: 45 });
    expect(result.current.rows).toEqual(list(20));
    act(() => result.current.paging.onPage(3));
    expect(window.location.search).toBe("?page=3");
    // rows 1..page: the table draws page 3 (41..45) from 600, every row read below 600
    expect(result.current.rows).toEqual(list(45));
    expect(result.current.paging.page).toBe(3);
    act(() => result.current.paging.onSize(50));
    expect(window.location.search).toBe("?size=50");
    expect(result.current.paging).toMatchObject({ page: 1, size: 50 });
    act(() => result.current.paging.onSize(20));
    expect(window.location.search).toBe("");
  });

  it("opens at the address's page and follows a navigation", () => {
    at("?page=2&size=50&tab=x");
    const { result, rerender } = mount(list(120));
    expect(result.current.paging).toMatchObject({ page: 2, size: 50 });
    expect(result.current.rows).toHaveLength(100);
    act(() => result.current.paging.onPage(3));
    // other params stay
    expect(window.location.search).toBe("?tab=x&page=3&size=50");
    at("?page=1");
    rerender({ rows: list(120) });
    expect(result.current.paging).toMatchObject({ page: 1, size: 20 });
  });

  it("a page change sticks on a Next history entry (state marked __NA)", () => {
    window.history.replaceState({ __NA: true }, "", "/settings/members");
    const { result, rerender } = mount(list(45));
    act(() => result.current.paging.onPage(2));
    rerender({ rows: list(45) });
    expect(result.current.paging.page).toBe(2);
    expect(window.location.search).toBe("?page=2");
  });

  it("a page past the end shows the last page", () => {
    at("?page=9");
    const { result, rerender } = mount(list(45));
    expect(result.current.paging.page).toBe(3);
    // rows removed: the last page left
    rerender({ rows: list(30) });
    expect(result.current.paging.page).toBe(2);
    expect(result.current.rows).toEqual(list(30));
    // before the list arrives there is one (empty) page
    rerender({ rows: [] });
    expect(result.current.paging).toMatchObject({ page: 1, total: 0 });
  });

  it("a filter or search change goes back to page 1", () => {
    at("?page=2&size=50");
    const { result, rerender } = mount(list(120), { resetKey: "a" });
    expect(result.current.paging.page).toBe(2);
    rerender({ rows: list(120), resetKey: "a" });
    expect(result.current.paging.page).toBe(2);
    rerender({ rows: list(60), resetKey: "ab" });
    expect(result.current.paging).toMatchObject({ page: 1, size: 50 });
    expect(window.location.search).toBe("?size=50");
  });

  it("below 600 an appended page joins the rows and leaves the address", () => {
    const { result } = mount(list(45));
    act(() => result.current.paging.onPage(2, "append"));
    expect(result.current.rows).toEqual(list(40));
    expect(result.current.paging).toMatchObject({ page: 2, first: 1 });
    act(() => result.current.paging.onPage(3, "append"));
    expect(result.current.rows).toEqual(list(45));
    // nothing follows the last page
    act(() => result.current.paging.onPage(4, "append"));
    expect(result.current.paging.page).toBe(3);
    expect(window.location.search).toBe("");
  });

  it("a prefix keeps two tables' names apart", () => {
    at("?page=2&invitesPage=3");
    const members = mount(list(60)).result;
    const invites = mount(list(60), { prefix: "invites" }).result;
    expect(members.current.paging.page).toBe(2);
    expect(invites.current.paging.page).toBe(3);
    act(() => invites.current.paging.onSize(50));
    expect(window.location.search).toBe("?page=2&invitesSize=50");
  });
});
