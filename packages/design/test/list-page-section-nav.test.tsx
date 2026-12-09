// ListPage with a section sub-nav (workspace nav spec §3, acceptance item #54: the Customize pages):
// the head keeps the path, the title and the actions; the section nav stands beside the content
// from 841 up, above it from 600 and as a scrolling row below 600; the head's description,
// callout and tabs (alone on their row; the search leads the filter row under the description,
// option A) open the content column; below 600
// the compact bar keeps the search and the tabs. Without `sectionNav` nothing changes.
import { cleanup, screen, within } from "@testing-library/react";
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

  it("at 390 the nav is a row in the content; the compact bar keeps the search and the tabs", () => {
    const { container } = renderAtClass(390, records());
    expect(container.querySelector('[data-part="settings-nav"]')).not.toBeNull();
    const bar = container.querySelector('[data-part="list-compact-bar"]') as HTMLElement;
    expect(within(bar).getByRole("searchbox", { name: "搜索插件" })).toBeTruthy();
    expect(within(bar).getByRole("tablist")).toBeTruthy();
    expect(container.querySelector('[data-part="settings-tabs"]')).toBeNull();
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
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
