// The search leads the filter row (design spec §4.2 row 4, §5.1 "Filters", SettingsPage §5.8
// "Filters"; maintainer decisions 2026-12-05, acceptance items #47 and #54 option A): from 600 the
// search is the row's first item, left-aligned above the list, and never in a tab row; tabs stay
// alone on theirs (a head without tabs draws none). Settings retain that order below 600.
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
  return [...r.children]
    .flatMap((el) => (el.matches(".cb-class-form") ? [...el.children] : [el]))
    .map((el) =>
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

describe("ListPage: a head with tabs or a scope", () => {
  const tabs = [
    { id: "a", label: "已安装", count: 4 },
    { id: "b", label: "市场" },
  ];

  it.each([768, 1440])(
    "at %i the tabs are alone on their row; the search leads the filter row",
    (w) => {
      const { container } = renderAtClass(w, list({ header: head({ tabs, activeTab: "a" }) }));
      const tabRow = container.querySelector('[data-part="page-header-tabs"]') as HTMLElement;
      expect(within(tabRow).getByRole("tablist")).toBeTruthy();
      expect(within(tabRow).queryByRole("searchbox")).toBeNull();
      expect(items(row(container) as HTMLElement)).toEqual([
        "search",
        "时间",
        "操作者",
        "清除筛选",
      ]);
      expect(screen.getAllByRole("searchbox")).toHaveLength(1);
    },
  );

  it("with a scope the search leads the scope row and the head draws no tab row", () => {
    const { container } = renderAtClass(1440, list({ filters: undefined, scope }));
    expect(container.querySelector('[data-part="page-header-tabs"]')).toBeNull();
    const scopeRow = container.querySelector('[data-part="list-scope"]') as HTMLElement;
    expect(scopeRow.firstElementChild?.getAttribute("data-part")).toBe("list-search");
    expect(within(scopeRow).getByRole("radiogroup", { name: "范围" })).toBeTruthy();
    // one row: the search beside the scope, not above it
    expect(scopeRow.getAttribute("data-search")).toBe("true");
    const rules = parseCss(css("templates.css")).filter((r) => r.at === null);
    expect(
      rules.find((r) => r.selector.split(/,\s*/).includes('.cb-list-scope[data-search="true"]'))
        ?.decls,
    ).toMatchObject({ display: "flex", "flex-wrap": "wrap" });
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
  });

  it("with a section nav the tabs row holds only the tabs; the search follows the description", () => {
    const { container } = renderAtClass(
      1440,
      list({
        filters: undefined,
        header: head({ tabs, activeTab: "a" }),
        sectionNav: {
          nav: [{ group: "个性化", items: [{ id: "p", label: "插件", href: "/plugins" }] }],
          active: "p",
        },
      }),
    );
    const tabRow = container.querySelector('[data-part="settings-tabs"]') as HTMLElement;
    expect(within(tabRow).queryByRole("searchbox")).toBeNull();
    const desc = container.querySelector('[data-part="settings-description"]') as HTMLElement;
    const r = row(container) as HTMLElement;
    expect(items(r)).toEqual(["search"]);
    expect(tabRow.compareDocumentPosition(desc)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(desc.compareDocumentPosition(r)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(r.compareDocumentPosition(screen.getByTestId("table"))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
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
    expect(head.hasAttribute("data-tabs")).toBe(false);
  });

  it("without filters the row holds the search alone", () => {
    const { container } = renderAtClass(1440, settings({ filters: undefined }));
    expect(items(row(container) as HTMLElement)).toEqual(["search"]);
  });

  it("keeps the search focused while the filters move into a sheet", () => {
    const { container, resize } = renderAtClass(
      720,
      settings({
        header: head({ search: { ...search, value: "Ada" } }),
      }),
    );
    const input = screen.getByRole("searchbox", { name: "搜索对象" }) as HTMLInputElement;
    input.focus();
    input.setSelectionRange(1, 2);
    for (const width of [599, 320, 600, 720]) {
      resize(width);
      expect(screen.getAllByRole("searchbox")).toHaveLength(1);
      expect(row(container)?.contains(input)).toBe(true);
      expect(document.activeElement).toBe(input);
      expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["Ada", 1, 2]);
      expect(!!screen.queryByRole("button", { name: /^筛选/ })).toBe(width < 600);
      expect(!!screen.queryByLabelText("操作者")).toBe(width >= 600);
    }
  });

  it("renders one search field in the content before hydration", () => {
    const el = serverMarkup(390, settings());
    expect(el.querySelectorAll('input[type="search"]')).toHaveLength(1);
    expect(row(el)?.querySelector('input[type="search"]')).toBeTruthy();
  });

  it.each([390, 720])("preserves search focus and selection across loading at %i", (width) => {
    const header = head({ search: { ...search, value: "Ada" } });
    const { rerender } = renderAtClass(width, settings({ header }));
    const input = screen.getByRole("searchbox") as HTMLInputElement;
    input.focus();
    input.setSelectionRange(1, 2);
    for (const loading of [true, false]) {
      rerender(
        <DesignProvider locale="zh">
          {settings({ header, ...(loading && { loading: { sections: [{ fields: 2 }] } }) })}
        </DesignProvider>,
      );
      expect(screen.getByRole("searchbox")).toBe(input);
      expect(document.activeElement).toBe(input);
      expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["Ada", 1, 2]);
    }
  });

  it("while loading the row keeps the search", () => {
    const { container } = renderAtClass(1440, settings({ loading: { sections: [{ fields: 2 }] } }));
    expect(items(row(container) as HTMLElement)[0]).toBe("search");
  });
});

describe("SettingsPage with section tabs (item #54, option A)", () => {
  const tabs = [
    { id: "a", label: "插件" },
    { id: "b", label: "插件市场" },
  ];
  const withTabs = () =>
    settings({
      header: { ...head({ path: [{ label: "settings" }, { label: "audit" }] }), tabs },
      filters: undefined,
    });

  it.each([320, 599, 600, 768, 1440])(
    "at %i the tabs are alone; the search leads the row under the description",
    (w) => {
      const { container } = renderAtClass(w, withTabs());
      expect(within(pageHeader(container)).queryByRole("searchbox")).toBeNull();
      const tabRow = container.querySelector('[data-part="settings-tabs"]') as HTMLElement;
      expect(tabRow.closest(".cb-settings-content")).not.toBeNull();
      expect(within(tabRow).queryByRole("searchbox")).toBeNull();
      const desc = container.querySelector('[data-part="settings-description"]') as HTMLElement;
      const r = row(container) as HTMLElement;
      expect(items(r)).toEqual(["search"]);
      expect(desc.compareDocumentPosition(r)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(screen.getAllByRole("searchbox")).toHaveLength(1);
    },
  );

  it("the tabs fill their row, so the divider spans the whole content column", () => {
    const rules = parseCss(css("templates.css")).filter((r) => r.at === null);
    expect(rules.find((r) => r.selector === ".cb-settings-tabs > .cb-tabs")?.decls).toMatchObject({
      flex: "1 1 auto",
    });
    expect(rules.some((r) => r.selector.includes("cb-settings-tabs-search"))).toBe(false);
  });
});

// Maintainer 2026-12-05: in any page with a section nav on the left, a section's tab row spans
// the content column with its divider. Both templates draw it as one `.cb-settings-tabs` row whose
// direct child is the tablist, which the stylesheet stretches across the row.
describe("section tab rows beside a section nav span the content column", () => {
  const tabs = [
    { id: "a", label: "模型" },
    { id: "b", label: "用途默认" },
  ];
  const nav = [
    { group: "组织", items: [{ id: "m", label: "模型", href: "/capabilities/models" }] },
  ];
  const pages: [string, ReactElement][] = [
    [
      "SettingsPage",
      <SettingsPage
        key="s"
        header={(({ search: _s, ...rest }) => rest)(head({ tabs }))}
        nav={nav}
        activeNav="m"
      >
        <div data-testid="table" />
      </SettingsPage>,
    ],
    [
      "ListPage with a section nav",
      <ListPage key="l" header={head({ tabs })} sectionNav={{ nav, active: "m" }}>
        <div data-testid="table" />
      </ListPage>,
    ],
  ];

  it.each(pages)("%s: the tablist is the tab row's only child, in the content column", (_n, ui) => {
    for (const w of [720, 1280]) {
      const { container } = renderAtClass(w, ui);
      const tabRow = container.querySelector('[data-part="settings-tabs"]') as HTMLElement;
      expect(tabRow.closest(".cb-settings-content")).not.toBeNull();
      expect([...tabRow.children].map((c) => c.getAttribute("role"))).toEqual(["tablist"]);
      expect(tabRow.firstElementChild?.classList.contains("cb-tabs")).toBe(true);
      cleanup();
    }
  });

  it("the stylesheet stretches the tablist across its row", () => {
    const rules = parseCss(css("templates.css")).filter((r) => r.at === null);
    expect(rules.find((r) => r.selector === ".cb-settings-tabs")?.decls).toMatchObject({
      display: "flex",
    });
    expect(rules.find((r) => r.selector === ".cb-settings-tabs > .cb-tabs")?.decls).toMatchObject({
      flex: "1 1 auto",
      "min-width": "0",
    });
  });
});

describe("the row's search", () => {
  it("uses the toolbar search width", () => {
    const rules = parseCss(css("templates.css")).filter((r) => r.at === null);
    expect(rules.find((r) => r.selector === ".cb-list-search")?.decls).toMatchObject({
      flex: "none",
      width: "240px",
    });
  });
});

it.each([320, 768, 1440])(
  "at %i an entity summary stays beside its avatar across sections",
  (w) => {
    const description = "A long summary for a shared research assistant. ".repeat(15).trim();
    const { container } = renderAtClass(
      w,
      settings({
        header: head({ avatar: <span>R</span>, description }),
      }),
    );
    const summary = pageHeader(container).querySelector('[data-part="page-header-description"]');
    expect(summary?.textContent).toBe(description);
    expect(container.querySelector('[data-part="settings-description"]')).toBeNull();
  },
);
