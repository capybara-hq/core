// A head without tabs gives its search to the filter row (design spec §4.2 row 4, §5.1 "Filters",
// SettingsPage §5.8 "Filters"; maintainer decision 2026-12-05, acceptance item #47): from 600 the
// search is the row's first item and the head draws no tab row; below 600 nothing changes. A
// ListPage head with tabs, or with a scope, keeps the search in the head's tab row; a SettingsPage
// with section tabs puts it at the end of its tabs row in the content column (item #54).
import { cleanup, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  Button,
  DesignProvider,
  ListPage,
  type ListScope,
  type PageHeaderProps,
  Select,
  SettingsPage,
} from "../src/index";
import { css, parseCss } from "./css-rules";
import { matchMediaFor, renderAtClass } from "./width";

const realMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
});

const search = { label: "搜索对象", value: "", onChange: () => {} };

const head = (over: Partial<PageHeaderProps> = {}): PageHeaderProps => ({
  path: [{ label: "admin" }, { label: "audit" }],
  title: "审计日志",
  description: "平台级操作的记录",
  search,
  ...over,
});

const filters = (
  <>
    <Select aria-label="时间" options={[{ value: "", label: "全部时间" }]} />
    <Select aria-label="操作者" options={[{ value: "", label: "全部操作者" }]} />
    <Button variant="ghost">清除筛选</Button>
  </>
);

const scope: ListScope = {
  label: "范围",
  value: "all",
  options: [
    { value: "all", label: "全部" },
    { value: "mine", label: "我的" },
  ],
  onChange: () => {},
};

function list(over: Partial<Parameters<typeof ListPage>[0]> = {}): ReactElement {
  return (
    <ListPage header={head()} filters={filters} filterCount={0} {...over}>
      <div data-testid="table" />
    </ListPage>
  );
}

function settings(over: Partial<Parameters<typeof SettingsPage>[0]> = {}): ReactElement {
  return (
    <SettingsPage
      header={head({ path: [{ label: "settings" }, { label: "audit" }] })}
      nav={[
        { group: "组织", items: [{ id: "audit", label: "审计日志", href: "/settings/audit" }] },
      ]}
      activeNav="audit"
      filters={filters}
      filterCount={0}
      {...over}
    >
      <div data-testid="table" />
    </SettingsPage>
  );
}

const pageHeader = (c: HTMLElement) =>
  c.querySelector<HTMLElement>('[data-part="page-header"]') as HTMLElement;
const row = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-part="list-filters"]');

/** The row's items in order: the search, then each control. */
function items(r: HTMLElement): string[] {
  return [...r.children].map((el) =>
    el.getAttribute("data-part") === "list-search"
      ? "search"
      : (el.getAttribute("aria-label") ??
        el.querySelector("[aria-label]")?.getAttribute("aria-label") ??
        el.textContent ??
        ""),
  );
}

/** The server markup at a window `width` px wide, before hydration. */
function serverMarkup(width: number, ui: ReactElement): HTMLElement {
  window.matchMedia = matchMediaFor(width).matchMedia;
  const el = document.createElement("div");
  el.innerHTML = renderToString(<DesignProvider locale="zh">{ui}</DesignProvider>);
  return el;
}

describe("ListPage: a head without tabs and without a scope", () => {
  it.each([768, 1440])("at %i the search leads the filter row; the head has no tab row", (w) => {
    const { container } = renderAtClass(w, list());
    expect(pageHeader(container).querySelector('[data-part="page-header-tabs"]')).toBeNull();
    expect(within(pageHeader(container)).queryByRole("searchbox")).toBeNull();
    const r = row(container) as HTMLElement;
    expect(items(r)).toEqual(["search", "时间", "操作者", "清除筛选"]);
    expect(screen.getAllByRole("searchbox", { name: "搜索对象" })).toHaveLength(1);
    expect(r.compareDocumentPosition(screen.getByTestId("table"))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("without filters the row holds the search alone", () => {
    const { container } = renderAtClass(1440, list({ filters: undefined }));
    expect(items(row(container) as HTMLElement)).toEqual(["search"]);
    expect(container.querySelector('[data-part="page-header-tabs"]')).toBeNull();
  });

  it("below 600 nothing changes: the search in the quick-return bar, the filters in the sheet", () => {
    const { container } = renderAtClass(390, list());
    expect(row(container)).toBeNull();
    const bar = container.querySelector('[data-part="list-compact-bar"]') as HTMLElement;
    expect(within(bar).getByRole("searchbox", { name: "搜索对象" })).toBeTruthy();
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^筛选/ })).toBeTruthy();
  });

  it("the server render holds no head search: the compact bar and the wide row carry it", () => {
    const el = serverMarkup(390, list());
    expect(within(pageHeader(el)).queryByRole("searchbox")).toBeNull();
    const compact = el.querySelector('[data-class-form="compact"] [data-part="list-compact-bar"]');
    expect(compact?.querySelector('input[type="search"]')).not.toBeNull();
    const wide = el.querySelector('[data-class-form="wide"] [data-part="list-search"]');
    expect(wide?.querySelector('input[type="search"]')).not.toBeNull();
  });

  it("while loading the search keeps its place in the row and no tab row is drawn", () => {
    const { container } = renderAtClass(1440, list({ loading: { rows: 3 } }));
    expect(container.querySelector('[data-part="page-header-tabs"]')).toBeNull();
    expect(items(row(container) as HTMLElement)).toEqual(["search", "时间", "操作者", "清除筛选"]);
  });
});

describe("ListPage: heads that keep their tab row", () => {
  it("with tabs the search stays at the tab row's end and the filters row has no search", () => {
    const tabs = [
      { id: "a", label: "已安装", count: 4 },
      { id: "b", label: "市场" },
    ];
    const { container } = renderAtClass(1440, list({ header: head({ tabs, activeTab: "a" }) }));
    const tabRow = container.querySelector('[data-part="page-header-tabs"]') as HTMLElement;
    expect(within(tabRow).getByRole("searchbox", { name: "搜索对象" })).toBeTruthy();
    expect(items(row(container) as HTMLElement)).toEqual(["时间", "操作者", "清除筛选"]);
  });

  it("with a scope the search stays in the head's tab row", () => {
    const { container } = renderAtClass(1440, list({ filters: undefined, scope }));
    const tabRow = container.querySelector('[data-part="page-header-tabs"]') as HTMLElement;
    expect(within(tabRow).getByRole("searchbox", { name: "搜索对象" })).toBeTruthy();
    expect(container.querySelector('[data-part="list-search"]')).toBeNull();
  });
});

describe("SettingsPage without section tabs", () => {
  it.each([768, 1440])("at %i the search leads the content column's filter row", (w) => {
    const { container } = renderAtClass(w, settings());
    expect(container.querySelector('[data-part="page-header-tabs"]')).toBeNull();
    const r = row(container) as HTMLElement;
    expect(r.closest(".cb-settings-content")).not.toBeNull();
    expect(items(r)).toEqual(["search", "时间", "操作者", "清除筛选"]);
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
    const head = container.querySelector('[data-part="template-head"]') as HTMLElement;
    // a tab row for the head's rhythm below 600 only (the attribute is the same at every width)
    expect(head.getAttribute("data-tabs")).toBe("compact");
  });

  it("without filters the row holds the search alone", () => {
    const { container } = renderAtClass(1440, settings({ filters: undefined }));
    expect(items(row(container) as HTMLElement)).toEqual(["search"]);
  });

  it("below 600 the head keeps the search line; the filters are behind the 筛选 button", () => {
    const { container } = renderAtClass(390, settings());
    expect(row(container)).toBeNull();
    const head = container.querySelector('[data-part="template-head"]') as HTMLElement;
    const line = head.querySelector('[data-part="page-header-tabs"]') as HTMLElement;
    expect(within(line).getByRole("searchbox", { name: "搜索对象" })).toBeTruthy();
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
    // the head's rhythm counts the line as a tab row below 600 only
    expect(head.getAttribute("data-tabs")).toBe("compact");
    expect(screen.getByRole("button", { name: /^筛选/ })).toBeTruthy();
  });

  it("the server render draws the compact line and the wide row, each in its class form", () => {
    const el = serverMarkup(1440, settings());
    expect(within(pageHeader(el)).queryByRole("searchbox")).toBeNull();
    expect(
      el.querySelector('[data-class-form="compact"] [data-part="page-header-search"] input'),
    ).not.toBeNull();
    expect(
      el.querySelector('[data-class-form="wide"] [data-part="list-search"] input'),
    ).not.toBeNull();
  });

  it("while loading the row keeps the search", () => {
    const { container } = renderAtClass(1440, settings({ loading: { sections: [{ fields: 2 }] } }));
    expect(items(row(container) as HTMLElement)[0]).toBe("search");
  });
});

describe("SettingsPage with section tabs (item #54)", () => {
  const tabs = [
    { id: "a", label: "插件" },
    { id: "b", label: "插件市场" },
  ];
  const withTabs = () =>
    settings({
      header: { ...head({ path: [{ label: "settings" }, { label: "audit" }] }), tabs },
      filters: undefined,
    });

  it.each([768, 1440])("at %i the search sits at the right end of the tabs row", (w) => {
    const { container } = renderAtClass(w, withTabs());
    expect(within(pageHeader(container)).queryByRole("searchbox")).toBeNull();
    const tabRow = container.querySelector('[data-part="settings-tabs"]') as HTMLElement;
    expect(tabRow.closest(".cb-settings-content")).not.toBeNull();
    const field = within(tabRow).getByRole("searchbox", { name: "搜索对象" });
    // after the tabs, in the same row
    const tabList = within(tabRow).getByRole("tablist");
    expect(tabList.compareDocumentPosition(field)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(row(container)).toBeNull();
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
  });

  it("below 600 the head keeps the search line", () => {
    const { container } = renderAtClass(390, withTabs());
    const head = container.querySelector('[data-part="template-head"]') as HTMLElement;
    expect(within(head).getByRole("searchbox", { name: "搜索对象" })).toBeTruthy();
    expect(container.querySelector('[data-part="settings-tabs-search"]')).toBeNull();
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
  });

  it("the tabs row's search is 240 wide at the row's end", () => {
    const rules = parseCss(css("templates.css")).filter((r) => r.at === null);
    expect(rules.find((r) => r.selector === ".cb-settings-tabs-search")?.decls).toMatchObject({
      width: "240px",
      "margin-left": "auto",
    });
  });
});

describe("the row's search", () => {
  it("is the toolbar search's 240 wide; the compact head line counts as a tab row below 600", () => {
    const rules = parseCss(css("templates.css")).filter((r) => r.at === null);
    expect(rules.find((r) => r.selector === ".cb-list-search")?.decls).toMatchObject({
      flex: "none",
      width: "240px",
    });
    const shell = parseCss(css("shell.css"));
    const compact = shell.find(
      (r) =>
        r.at === "not all and (min-width: 600px)" &&
        r.selector === '.cb-template-head[data-tabs="compact"]',
    );
    expect(compact?.decls["padding-bottom"]).toBe("var(--cb-layout-head-tabs-content)");
  });
});
