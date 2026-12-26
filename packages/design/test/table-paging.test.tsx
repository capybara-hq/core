// DataTable `paging` (spec §6.6 "Pages"; table pagination spec §2.2, §2.6) and Pagination's
// capped total (spec §6.4): from 600 Pagination under the table, below 600 the infinite-scroll end.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DensityContext } from "../src/controls/density";
import { type Column, DataTable, DesignProvider, Pagination, type TablePaging } from "../src/index";
import { openSelect, optionOf } from "./support/select";
import { renderAtClass } from "./width";

class FakeObserver {
  static all: FakeObserver[] = [];
  els = new Set<Element>();
  constructor(private readonly cb: IntersectionObserverCallback) {
    FakeObserver.all.push(this);
  }
  observe(el: Element) {
    this.els.add(el);
  }
  unobserve(el: Element) {
    this.els.delete(el);
  }
  disconnect() {
    this.els.clear();
  }
  show() {
    const targets = [...this.els];
    if (targets.length === 0) return;
    this.cb(
      targets.map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry),
      this as unknown as IntersectionObserver,
    );
  }
}
const scrollToEnd = () =>
  act(() => {
    for (const o of FakeObserver.all) o.show();
  });

const realMatchMedia = window.matchMedia;
beforeEach(() => {
  FakeObserver.all = [];
  vi.stubGlobal("IntersectionObserver", FakeObserver);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.matchMedia = realMatchMedia;
});

const zh = (ui: ReactElement) => render(<DesignProvider locale="zh">{ui}</DesignProvider>);

type Row = { id: string; name: string; at: string };
const ROWS: Row[] = Array.from({ length: 3 }, (_, i) => ({
  id: `r${i}`,
  name: `Row ${i}`,
  at: `2026-12-0${i + 1}`,
}));
const COLUMNS: Column<Row>[] = [
  { key: "name", header: "Name", compact: "title", cell: (r) => r.name },
  { key: "at", header: "At", compact: "trailing", cell: (r) => r.at },
];

function table(paging: Partial<TablePaging> = {}, rows: Row[] = ROWS) {
  const p: TablePaging = {
    page: 2,
    size: 20,
    total: 128,
    onPage: vi.fn(),
    onSize: vi.fn(),
    ...paging,
  };
  return {
    p,
    ui: (
      <DataTable<Row>
        label="审计日志"
        columns={COLUMNS}
        rows={rows}
        rowKey={(r) => r.id}
        paging={p}
      />
    ),
  };
}

describe("DataTable paging from 600", () => {
  it("draws Pagination under the table with 20 / 50 / 100 and the paging's numbers", async () => {
    const { p, ui } = table();
    renderAtClass(1024, ui);
    const nav = screen.getByRole("navigation", { name: "分页" });
    expect(nav.textContent).toContain("共 128 个 · 第 2 / 7 页");
    // under the panel, outside it
    expect(nav.closest('[data-part="table"]')).toBeNull();
    const user = userEvent.setup();
    await user.click(within(nav).getByRole("button", { name: "下一页" }));
    expect(p.onPage).toHaveBeenLastCalledWith(3);
    await user.click(within(nav).getByRole("button", { name: "上一页" }));
    expect(p.onPage).toHaveBeenLastCalledWith(1);
    const sizes = await openSelect(within(nav).getByRole("combobox", { name: "每页" }), user);
    expect(
      within(sizes)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["每页 20", "每页 50", "每页 100"]);
    await user.click(optionOf(sizes, "50"));
    expect(p.onSize).toHaveBeenLastCalledWith(50);
    // no load-more and no infinite-scroll end from 600
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
    expect(document.querySelector('[data-part="list-end"]')).toBeNull();
  });

  it("a capped total: 「超过 10,000 个 · 第 x 页」, next from hasNext", () => {
    const { ui } = table({ page: 3, total: 10_000, totalCapped: true, hasNext: false });
    renderAtClass(1024, ui);
    const nav = screen.getByRole("navigation", { name: "分页" });
    expect(nav.textContent).toContain("超过 10,000 个 · 第 3 页");
    expect(within(nav).getByRole("button", { name: "下一页" })).toHaveProperty("disabled", true);
  });

  it("a page in flight keeps the rows, dimmed under the loading bar, with no skeleton", () => {
    const { ui } = table({ loading: true });
    const { container } = renderAtClass(1024, ui);
    const panel = container.querySelector('[data-part="table"]') as HTMLElement;
    expect(panel.getAttribute("data-page-loading")).toBe("true");
    expect(panel.getAttribute("aria-busy")).toBe("true");
    expect(panel.querySelector('[data-part="table-loading-bar"]')).not.toBeNull();
    expect(within(panel).getAllByRole("row")).toHaveLength(ROWS.length + 1);
    expect(panel.querySelector('[data-empty="loading"]')).toBeNull();
    expect(screen.getByRole("navigation", { name: "分页" })).toBeTruthy();
  });

  it("a failed page is the table's error state with Retry; the pages stay to step back", async () => {
    const retry = vi.fn();
    const { ui } = table({ error: { retry, code: "E_TIMEOUT", requestId: "req_1" } });
    const { container } = renderAtClass(1024, ui);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("加载失败");
    expect(alert.textContent).toContain("E_TIMEOUT · req_1");
    expect(container.querySelector('[data-row-key="r0"]')).toBeNull();
    await userEvent.setup().click(within(alert).getByRole("button", { name: "重试" }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("navigation", { name: "分页" })).toBeTruthy();
  });

  it("an error without a code draws no empty hint line", () => {
    const { ui } = table({ error: { retry: () => {} } });
    const { container } = renderAtClass(1024, ui);
    expect(container.querySelector(".cb-table-empty-hint")).toBeNull();
  });

  it.each([0, 1, 20, 21])("shows paging only past the first 20 results for %i rows", (total) => {
    const rows = Array.from({ length: Math.min(total, 20) }, (_, i) => ({
      id: String(i),
      name: String(i),
      at: "",
    }));
    renderAtClass(1024, table({ page: 1, total }, rows).ui);
    expect(Boolean(screen.queryByRole("navigation"))).toBe(total > 20);
  });

  it.each([320, 1024])("returns to the last remaining page after deletion at %i", (width) => {
    const onPage = vi.fn();
    const view = renderAtClass(width, table({ page: 3, total: 41, onPage }, ROWS.slice(0, 1)).ui);
    const update = (paging: Partial<TablePaging>) =>
      view.rerender(
        <DesignProvider locale="zh">
          {table({ page: 3, total: 40, onPage, ...paging }, []).ui}
        </DesignProvider>,
      );
    update({ loading: true });
    update({ error: { retry: vi.fn() } });
    update({ totalCapped: true });
    expect(onPage).not.toHaveBeenCalled();
    update({});
    update({});
    expect(onPage).toHaveBeenCalledExactlyOnceWith(2);
    update({ page: 2, total: 20 });
    expect(onPage).toHaveBeenLastCalledWith(1);
  });

  it("no pagination under an empty table", () => {
    const { ui } = table({ page: 1, total: 0 }, []);
    renderAtClass(1024, ui);
    expect(screen.queryByRole("navigation", { name: "分页" })).toBeNull();
  });

  it("no pagination on page 1 while the rows fit the smallest page", () => {
    renderAtClass(1024, table({ page: 1, total: 3 }).ui);
    expect(screen.queryByRole("navigation", { name: "分页" })).toBeNull();
    cleanup();
    // a larger size with rows past the smallest keeps the select to page by 20
    renderAtClass(1024, table({ page: 1, size: 50, total: 30 }).ui);
    expect(screen.getByRole("navigation", { name: "分页" }).textContent).toContain("共 30 个");
    cleanup();
    // the server's next page always pages
    renderAtClass(1024, table({ page: 1, total: 3, hasNext: true }).ui);
    expect(screen.getByRole("navigation", { name: "分页" })).toBeTruthy();
  });

  it("a new page brings the table's head into view when it is above the viewport", () => {
    const scroll = vi.fn();
    const proto = HTMLElement.prototype as unknown as { scrollIntoView?: unknown };
    const had = proto.scrollIntoView;
    proto.scrollIntoView = scroll;
    try {
      const { ui } = table({ page: 1 });
      const r = renderAtClass(1024, ui);
      const root = r.container.querySelector(".cb-table") as HTMLElement;
      // in view: nothing scrolls
      // the same tree renderAtClass drew (in the provider), so the table keeps its state
      r.rerender(<DesignProvider locale="zh">{table({ page: 2 }).ui}</DesignProvider>);
      expect(scroll).not.toHaveBeenCalled();
      root.getBoundingClientRect = () => ({ top: -400 }) as DOMRect;
      r.rerender(<DesignProvider locale="zh">{table({ page: 3 }).ui}</DesignProvider>);
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll.mock.contexts[0]).toBe(root);
    } finally {
      proto.scrollIntoView = had;
    }
  });
});

describe("DataTable paging below 600", () => {
  it("keeps explicit pagination keyboard operable at 320", async () => {
    const onPage = vi.fn();
    const user = userEvent.setup();
    renderAtClass(
      320,
      <DataTable
        label="Rows"
        columns={COLUMNS}
        rows={ROWS}
        rowKey={(r) => r.id}
        pagination={{
          page: 2,
          pageSize: 20,
          total: 41,
          pageSizes: [20, 50, 100],
          onPage,
          onPageSize: vi.fn(),
        }}
      />,
    );
    const nav = screen.getByRole("navigation");
    within(nav).getByRole("combobox").focus();
    await user.tab();
    expect(document.activeElement).toBe(within(nav).getByRole("button", { name: "上一页" }));
    await user.keyboard("{Enter}");
    expect(onPage).toHaveBeenLastCalledWith(1);
    await user.tab();
    await user.keyboard(" ");
    expect(onPage).toHaveBeenLastCalledWith(3);
  });

  it.each([320, 390])("uses the infinite-scroll end to ask for the next page at %i", (width) => {
    const { p, ui } = table({ page: 1 });
    renderAtClass(width, ui);
    expect(screen.queryByRole("navigation", { name: "分页" })).toBeNull();
    expect(document.querySelector('[data-part="list-end"]')).not.toBeNull();
    scrollToEnd();
    expect(p.onPage).toHaveBeenCalledWith(2, "append");
  });

  it("asks for nothing on the last page; a capped total follows hasNext", () => {
    const last = table({ page: 7 });
    const r = renderAtClass(390, last.ui);
    expect(document.querySelector('[data-part="list-end"]')).toBeNull();
    r.unmount();
    const capped = table({ page: 500, total: 10_000, totalCapped: true, hasNext: true });
    renderAtClass(390, capped.ui);
    scrollToEnd();
    expect(capped.p.onPage).toHaveBeenCalledWith(501, "append");
  });

  it("shows pending recovery at 320 with no rows to host the list end", () => {
    const { container } = renderAtClass(320, table({ page: 2, total: 40, loading: true }, []).ui);
    expect(container.querySelector('[data-empty="loading"]')).not.toBeNull();
    expect(container.querySelector('[data-part="table"]')?.getAttribute("aria-busy")).toBe("true");
  });

  it("offers retry at 320 when reading the last remaining page fails", async () => {
    const onPage = vi.fn();
    const retry = vi.fn();
    const view = renderAtClass(320, table({ page: 3, total: 40, onPage }, []).ui);
    expect(onPage).toHaveBeenCalledExactlyOnceWith(2);
    view.rerender(
      <DesignProvider locale="zh">
        {table({ page: 2, total: 40, onPage, error: { retry, code: "E_TIMEOUT" } }, []).ui}
      </DesignProvider>,
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("E_TIMEOUT");
    await userEvent.setup().click(within(alert).getByRole("button", { name: "重试" }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(onPage).toHaveBeenCalledTimes(1);
  });

  it("a page in flight is the end's skeleton row; a failure the end's retry", () => {
    const loading = table({ loading: true });
    const r = renderAtClass(390, loading.ui);
    expect(document.querySelector('[data-end="skeleton"]')).not.toBeNull();
    expect(document.querySelector('[data-part="table-loading-bar"]')).toBeNull();
    r.unmount();
    const retry = vi.fn();
    const failed = table({ error: { retry, message: "网络错误" } });
    const { container } = renderAtClass(390, failed.ui);
    // the rows stay; the end says why and retries the page
    expect(container.querySelector('[data-row-key="r0"]')).not.toBeNull();
    const end = container.querySelector('[data-part="list-end"]') as HTMLElement;
    expect(end.getAttribute("data-state")).toBe("error");
    expect(end.textContent).toContain("网络错误");
    fireEvent.click(within(end).getByRole("button", { name: "重试" }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(failed.p.onPage).not.toHaveBeenCalled();
  });
});

describe("DataTable paging with appended rows", () => {
  // rows holding pages 1 to 3 of size 2: r0 r1 | r2 r3 | r4
  const many: Row[] = Array.from({ length: 5 }, (_, i) => ({
    id: `r${i}`,
    name: `Row ${i}`,
    at: "",
  }));
  const keys = (c: HTMLElement) =>
    [...c.querySelectorAll("[data-row-key]")].map((e) => e.getAttribute("data-row-key"));

  it("from 600 draws only page `page`'s rows; below 600 every row read", () => {
    const wide = table({ page: 3, first: 1, size: 2, total: 5 }, many);
    const r = renderAtClass(1024, wide.ui);
    expect(keys(r.container)).toEqual(["r4"]);
    r.unmount();
    const narrow = table({ page: 3, first: 1, size: 2, total: 5 }, many);
    const n = renderAtClass(390, narrow.ui);
    expect(keys(n.container)).toEqual(["r0", "r1", "r2", "r3", "r4"]);
  });
});

describe("DataTable paging is the table's one way to page", () => {
  it("throws with pagination", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const p: TablePaging = { page: 1, size: 20, total: 40, onPage: () => {}, onSize: () => {} };
      const base = { label: "t", columns: COLUMNS, rows: ROWS, rowKey: (r: Row) => r.id };
      expect(() =>
        zh(
          <DataTable<Row>
            {...base}
            paging={p}
            pagination={{ page: 1, pageSize: 20, total: 40, onPage: () => {} }}
          />,
        ),
      ).toThrow(/paging/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("Pagination", () => {
  it("reads the capped total in en; next follows hasNext, else the last page", () => {
    const onPage = vi.fn();
    const { rerender } = render(
      <DesignProvider locale="en">
        <Pagination page={4} pageSize={50} total={10_000} totalCapped hasNext onPage={onPage} />
      </DesignProvider>,
    );
    expect(screen.getByRole("navigation").textContent).toContain("Over 10,000 · page 4");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(onPage).toHaveBeenCalledWith(5);
    rerender(
      <DesignProvider locale="en">
        <Pagination page={2} pageSize={50} total={100} onPage={onPage} />
      </DesignProvider>,
    );
    expect(screen.getByRole("navigation").textContent).toContain("100 total · page 2 / 2");
    expect(screen.getByRole("button", { name: "Next" })).toHaveProperty("disabled", true);
    rerender(
      <DesignProvider locale="en">
        <Pagination page={2} pageSize={50} total={100} hasNext onPage={onPage} />
      </DesignProvider>,
    );
    expect(screen.getByRole("button", { name: "Next" })).toHaveProperty("disabled", false);
  });

  it("draws the per-page select dense, as the previous / next buttons, inside any density", () => {
    render(
      <DesignProvider locale="en">
        <DensityContext value="prominent">
          <Pagination
            page={2}
            pageSize={20}
            total={128}
            pageSizes={[20, 50, 100]}
            onPage={() => {}}
            onPageSize={() => {}}
          />
        </DensityContext>
      </DesignProvider>,
    );
    const nav = screen.getByRole("navigation");
    const select = within(nav).getByRole("combobox");
    expect(select.getAttribute("data-density")).toBe("dense");
    for (const name of ["Previous", "Next"]) {
      expect(within(nav).getByRole("button", { name }).getAttribute("data-density")).toBe("dense");
    }
  });
});
