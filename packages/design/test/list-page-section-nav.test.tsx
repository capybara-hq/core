// ListPage with a section sub-nav (workspace nav spec §3, acceptance item #54: the Customize pages):
// the head keeps the path, the title and the actions; the section nav stands beside the content
// from 841 up, above it from 600 and as a scrolling row below 600; the head's description,
// callout and tabs (alone on their row; the search leads the filter row under the description,
// option A) open the content column; below 600
// the compact bar keeps the search and the tabs. Without `sectionNav` nothing changes.
import { act, cleanup, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DataTable, ListPage, ObjectCard, type PageHeaderProps } from "../src/index";
import { renderAtClass } from "./width";

const real = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = real;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const nav = [
  {
    group: "个性化",
    items: [
      { id: "skills", label: "技能", href: "/skills" },
      { id: "connectors", label: "连接器", href: "/connectors" },
      { id: "channels", label: "渠道", href: "/channels" },
      { id: "plugins", label: "插件", href: "/plugins" },
    ],
  },
];
const search = { label: "搜索插件", value: "", onChange: () => {} };
const header = (
  over: Partial<PageHeaderProps> = {},
  drop: (keyof PageHeaderProps)[] = [],
): PageHeaderProps => {
  const h: PageHeaderProps = {
    path: [{ label: "acme" }, { label: "个性化" }, { label: "插件" }],
    title: "插件",
    description: "平台提供给本组织的插件。",
    actions: [{ label: "上传插件包", variant: "primary", onSelect: () => {} }],
    tabs: [
      { id: "installed", label: "已安装", count: 5 },
      { id: "market", label: "市场", count: 3 },
    ],
    activeTab: "installed",
    search,
    ...over,
  };
  for (const k of drop) delete h[k];
  return h;
};

const records = (
  over: Partial<PageHeaderProps> = {},
  drop: (keyof PageHeaderProps)[] = [],
): ReactElement => (
  <ListPage header={header(over, drop)} sectionNav={{ nav, active: "plugins" }}>
    <DataTable<{ id: string }>
      label="插件"
      columns={[{ key: "id", header: "插件包", cell: (r) => r.id }]}
      rows={[{ id: "slack" }]}
      rowKey={(r) => r.id}
    />
  </ListPage>
);

const cards = (): ReactElement => (
  <ListPage
    header={header({ title: "技能" }, ["tabs", "activeTab", "search"])}
    variant="cards"
    sectionNav={{ nav, active: "skills" }}
    callout={{ tone: "warn", children: "部分技能暂时读不到" }}
  >
    <ObjectCard title="pdf" description="读取 PDF" />
  </ListPage>
);

const column = (c: HTMLElement) =>
  c.querySelector<HTMLElement>(".cb-settings-content") as HTMLElement;
const head = (c: HTMLElement) =>
  c.querySelector<HTMLElement>('[data-part="page-header"]') as HTMLElement;

describe("ListPage with a section nav", () => {
  it.each([1280, 720])(
    "at %i the nav and the content column; the tabs alone, the search in the filter row",
    (w) => {
      const { container } = renderAtClass(w, records());
      const navEl = container.querySelector('[data-part="settings-nav"]') as HTMLElement;
      expect(within(navEl).getByRole("link", { name: "插件" }).getAttribute("aria-current")).toBe(
        "page",
      );
      expect(navEl.closest(".cb-settings-grid")).not.toBeNull();
      const col = column(container);
      const tabRow = col.querySelector('[data-part="settings-tabs"]') as HTMLElement;
      expect(within(tabRow).getByRole("tablist")).toBeTruthy();
      expect(within(tabRow).queryByRole("searchbox")).toBeNull();
      const row = col.querySelector('[data-part="list-filters"]') as HTMLElement;
      const field = within(row).getByRole("searchbox", { name: "搜索插件" });
      const desc = within(col).getByText("平台提供给本组织的插件。");
      expect(desc.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(within(col).getByRole("table")).toBeTruthy();
      // the head keeps the title and the actions, not the tabs, search or description
      expect(within(head(container)).getByRole("heading", { name: "插件" })).toBeTruthy();
      expect(within(head(container)).getByRole("button", { name: "上传插件包" })).toBeTruthy();
      expect(within(head(container)).queryByRole("searchbox")).toBeNull();
      expect(within(head(container)).queryByRole("tablist")).toBeNull();
      expect(within(head(container)).queryByText("平台提供给本组织的插件。")).toBeNull();
      expect(screen.getAllByRole("searchbox")).toHaveLength(1);
    },
  );

  it.each([320, 390, 599])("keeps section navigation before the list controls at %i", (width) => {
    const { container } = renderAtClass(width, records());
    const column = container.querySelector(".cb-settings-content") as HTMLElement;
    const tabs = screen.getByRole("tablist");
    const search = screen.getByRole("searchbox");
    expect(column.contains(search)).toBe(true);
    expect(tabs.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
  });

  it("at 390 the nav is a row in the content; the compact bar keeps the search and the tabs", () => {
    const { container } = renderAtClass(390, records());
    expect(container.querySelector('[data-part="settings-nav"]')).not.toBeNull();
    const bar = container.querySelector('[data-part="list-compact-bar"]') as HTMLElement;
    expect(within(bar).getByRole("searchbox", { name: "搜索插件" })).toBeTruthy();
    expect(within(bar).getByRole("tablist")).toBeTruthy();
    expect(container.querySelector('[data-part="settings-tabs"]')).toBeNull();
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
  });

  it("reveals the current section when a column becomes a row without resetting manual scroll", () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(readonly notify: () => void) {}
        observe(el: Element) {
          if (el.matches(".cb-settings-nav")) observers.push(this.notify);
        }
        disconnect() {}
        unobserve() {}
      },
    );
    const { container } = renderAtClass(1280, records());
    const row = container.querySelector<HTMLElement>(".cb-settings-nav") as HTMLElement;
    const current = row.querySelector<HTMLElement>('[aria-current="page"]') as HTMLElement;
    Object.defineProperties(row, {
      clientWidth: { value: 320 },
      scrollWidth: { value: 640, configurable: true },
    });
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 40));
    vi.spyOn(current, "getBoundingClientRect").mockReturnValue(new DOMRect(420, 0, 80, 40));
    const resize = () =>
      act(() => {
        for (const notify of observers) notify();
      });
    resize();
    expect(row.scrollLeft).toBe(300);
    row.scrollLeft = 12;
    resize();
    expect(row.scrollLeft).toBe(12);
    Object.defineProperty(row, "scrollWidth", { value: 720 });
    resize();
    expect(row.scrollLeft).toBe(312);
  });

  it("reveals keyboard focus at either faded edge without moving the row on pointer focus", () => {
    const { container } = renderAtClass(390, records());
    const row = container.querySelector<HTMLElement>(".cb-settings-nav") as HTMLElement;
    const link = row.querySelector<HTMLAnchorElement>("a") as HTMLAnchorElement;
    Object.defineProperties(row, {
      clientWidth: { value: 320 },
      scrollWidth: { value: 640 },
    });
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 40));
    const box = vi
      .spyOn(link, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(232, 0, 80, 40));
    const focus = vi.spyOn(link, "matches").mockReturnValue(false);
    link.focus();
    expect(row.scrollLeft).toBe(0);
    link.blur();
    focus.mockReturnValue(true);
    link.focus();
    expect(row.scrollLeft).toBeGreaterThanOrEqual(16);
    const after = row.scrollLeft;
    link.blur();
    box.mockReturnValue(new DOMRect(12, 0, 80, 40));
    link.focus();
    expect(row.scrollLeft).toBeLessThanOrEqual(after - 12);
  });

  it("gives the sticky nav the body scroller's height as its room, kept current (#1772)", () => {
    const observed = new Map<Element, () => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        cb: () => void;
        constructor(cb: () => void) {
          this.cb = cb;
        }
        observe(el: Element) {
          observed.set(el, this.cb);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    let height = 600;
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("cb-body-content") ? height : 0;
    });
    const { container } = renderAtClass(1280, records());
    const navEl = container.querySelector('[data-part="settings-nav"]') as HTMLElement;
    const scroller = navEl.closest(".cb-body-content");
    expect(scroller).not.toBeNull();
    const resize = observed.get(scroller as Element);
    expect(resize).toBeDefined();
    expect(navEl.style.getPropertyValue("--cb-settings-nav-room")).toBe("600px");
    height = 480;
    resize?.();
    expect(navEl.style.getPropertyValue("--cb-settings-nav-room")).toBe("480px");
  });

  it("cards and the callout render inside the content column", () => {
    const { container } = renderAtClass(1280, cards());
    const col = column(container);
    expect(within(col).getByText("部分技能暂时读不到")).toBeTruthy();
    expect(within(col).getByRole("list", { name: "技能" })).toBeTruthy();
    expect(within(head(container)).queryByText("部分技能暂时读不到")).toBeNull();
  });

  it("without tabs the search leads the filter row in the column", () => {
    const { container } = renderAtClass(1280, records({ title: "渠道" }, ["tabs", "activeTab"]));
    const row = column(container).querySelector('[data-part="list-filters"]') as HTMLElement;
    expect(within(row).getByRole("searchbox", { name: "搜索插件" })).toBeTruthy();
  });

  it("without sectionNav no grid; the tabs stay in the head and the search leads the filter row", () => {
    const { container } = renderAtClass(
      1280,
      <ListPage header={header()}>
        <div data-testid="body" />
      </ListPage>,
    );
    expect(container.querySelector('[data-part="settings-nav"]')).toBeNull();
    expect(container.querySelector(".cb-settings-grid")).toBeNull();
    expect(within(head(container)).getByRole("tablist")).toBeTruthy();
    expect(within(head(container)).queryByRole("searchbox")).toBeNull();
    const row = container.querySelector('[data-part="list-filters"]') as HTMLElement;
    expect(within(row).getByRole("searchbox", { name: "搜索插件" })).toBeTruthy();
  });
});

// Notices on a page with tabs (design spec §5.1, #1769): the list's `callout` stands under the tab
// row, at the top of the content, so the tab row keeps its place from tab to tab; a notice about the
// whole page is the header's `notice`, above the tabs.
describe("ListPage notices on a page with tabs", () => {
  const follows = (a: Element, b: Element) =>
    (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  it.each([1280, 390])("at %i the callout stands under the tab row, outside the head", (w) => {
    const { container } = renderAtClass(
      w,
      <ListPage header={header()} callout={{ tone: "warn", children: "这台主机没有隔离守护进程" }}>
        <div data-testid="body" />
      </ListPage>,
    );
    const notice = screen.getByText("这台主机没有隔离守护进程");
    expect(head(container).contains(notice)).toBe(false);
    expect(notice.closest('[data-part="content"]')).not.toBeNull();
    const tabs = screen.getByRole("tablist");
    expect(follows(tabs, notice)).toBe(true);
    expect(follows(notice, screen.getByTestId("body"))).toBe(true);
  });

  it("the tab row's place does not depend on the callout", () => {
    const place = (callout: boolean) => {
      const { container } = renderAtClass(
        1280,
        <ListPage
          header={header()}
          {...(callout ? { callout: { tone: "warn" as const, children: "注意" } } : {})}
        >
          <div />
        </ListPage>,
      );
      const h = head(container);
      const tabs = h.querySelector('[data-part="page-header-tabs"]') as HTMLElement;
      const before = Array.from(h.querySelectorAll("*")).indexOf(tabs);
      cleanup();
      return before;
    };
    expect(place(true)).toBe(place(false));
  });

  it("a whole-page notice in the header stays above the tabs", () => {
    const { container } = renderAtClass(
      1280,
      <ListPage header={header({ notice: <span>整个页面的提示</span> })}>
        <div />
      </ListPage>,
    );
    const notice = within(head(container)).getByText("整个页面的提示");
    expect(follows(notice, within(head(container)).getByRole("tablist"))).toBe(true);
  });
});
