import { cleanup, screen, within } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPACT_QUERY,
  DesignProvider,
  type HeaderAction,
  PageHeader,
  type PageHeaderProps,
  SIZE_CLASS_QUERIES,
  sizeClassOf,
} from "../src/index";
import { type ShellPage, ShellPageContext } from "../src/shell/shell-page";
import { css, parseCss } from "./css-rules";
import { matchMediaFor, renderAtClass } from "./width";

// The compact page head (responsive system spec §2.1, §3.1–3.5 head rows, §5.4; design spec §4.2
// "Compact head"): below 600 no path row, the count beside the large title (header.count, else the
// first tab's count, D10), the secondary actions in the shell's "…" (D1, also one), the primary per
// template (`primaryForm`: the head button, the ListPage's FAB restyle, a full-width block, D2),
// the tabs segmented. Medium and expanded keep the expanded head (D9).

const real = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = real;
});

// three segments: a first-level path (two) draws no path row at any width
const path = [
  { label: "capybara", href: "/" },
  { label: "agents", href: "/agents" },
  { label: "智能体" },
];
const ACTIONS: HeaderAction[] = [
  { label: "导入", variant: "default", onSelect: () => {} },
  { label: "新建", variant: "primary", onSelect: () => {} },
];
const TABS: NonNullable<PageHeaderProps["tabs"]> = [
  { id: "all", label: "全部", count: 6 },
  { id: "mine", label: "我的", count: 3 },
];

const head = (over: Partial<PageHeaderProps> = {}) => (
  <PageHeader path={path} title="智能体" actions={ACTIONS} {...over} />
);

/** A stand-in shell that keeps what the page registered last. */
function shellStub() {
  const pages = new Map<symbol, ShellPage>();
  const register = vi.fn((id: symbol, page: ShellPage | null) => {
    if (page === null) pages.delete(id);
    else pages.set(id, { ...pages.get(id), ...page });
  });
  const actions = () => [...pages.values()].flatMap((p) => p.actions ?? []);
  return { register, actions };
}

const count = (c: HTMLElement) =>
  [...c.querySelectorAll(".cb-pageheader-count")].map((e) => e.textContent);

describe("PageHeader compact form", () => {
  it("no path at 390", () => {
    const { container } = renderAtClass(390, head());
    expect(container.querySelector('[data-part="path"]')).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "智能体" })).toBeTruthy();
  });

  it("count falls back to the first tab's count at 390", () => {
    const { container } = renderAtClass(390, head({ tabs: TABS, activeTab: "mine" }));
    expect(count(container)).toEqual(["6"]);
  });

  it("header.count wins", () => {
    const { container } = renderAtClass(390, head({ tabs: TABS, count: 12 }));
    expect(count(container)).toEqual(["12"]);
  });

  it("secondary actions go to the shell overflow at 390", () => {
    const shell = shellStub();
    renderAtClass(
      390,
      <ShellPageContext.Provider value={shell.register}>{head()}</ShellPageContext.Provider>,
    );
    // D1: one secondary goes too; the head draws neither it nor a ⋯ of its own
    expect(shell.actions().map((a) => (a === "separator" ? a : a.label))).toEqual(["导入"]);
    const header = screen.getByRole("banner");
    expect(within(header).queryByRole("button", { name: "导入" })).toBeNull();
    expect(within(header).queryByRole("button", { name: "更多操作" })).toBeNull();
    expect(within(header).getAllByRole("button", { name: "新建" })).toHaveLength(1);
  });

  it("keeps a danger action marked as destructive in the compact menu", () => {
    const shell = shellStub();
    renderAtClass(
      390,
      <ShellPageContext.Provider value={shell.register}>
        {head({ actions: [{ label: "Delete", variant: "danger", onSelect: () => {} }] })}
      </ShellPageContext.Provider>,
    );
    expect(shell.actions()).toEqual([
      { label: "Delete", danger: true, onSelect: expect.any(Function) },
    ]);
  });

  it("the shell's overflow item runs the page's latest handler", () => {
    const shell = shellStub();
    const first = vi.fn();
    const second = vi.fn();
    const at = (onSelect: () => void) => (
      <ShellPageContext.Provider value={shell.register}>
        {head({ actions: [{ label: "导入", variant: "default", onSelect }] })}
      </ShellPageContext.Provider>
    );
    const r = renderAtClass(390, at(first));
    r.rerender(<DesignProvider locale="zh">{at(second)}</DesignProvider>);
    const item = shell.actions()[0];
    if (item === undefined || item === "separator" || !item.onSelect) throw new Error("no item");
    item.onSelect();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it("a change to any shown field of an overflow item, a submenu's too, reaches the shell", () => {
    const shell = shellStub();
    const at = (checked: boolean, description: string) => (
      <ShellPageContext.Provider value={shell.register}>
        {head({
          actions: [
            {
              label: "更多",
              menu: [
                { label: "导入", description, onSelect: () => {} },
                {
                  label: "语言",
                  submenu: [
                    { label: "中文", checked, onSelect: () => {} },
                    { label: "English", checked: !checked, onSelect: () => {} },
                  ],
                },
              ],
            },
          ],
        })}
      </ShellPageContext.Provider>
    );
    const r = renderAtClass(390, at(true, "从文件"));
    r.rerender(<DesignProvider locale="zh">{at(false, "从链接")}</DesignProvider>);
    const [first, lang] = shell.actions();
    if (first === "separator" || lang === "separator" || !lang?.submenu) throw new Error("items");
    expect(first?.description).toBe("从链接");
    const zh = lang.submenu[0];
    expect(zh !== "separator" && zh?.checked).toBe(false);
  });

  it("a submenu item in the shell's overflow runs the page's latest handler", () => {
    const shell = shellStub();
    const first = vi.fn();
    const second = vi.fn();
    const at = (onSelect: () => void) => (
      <ShellPageContext.Provider value={shell.register}>
        {head({
          actions: [
            {
              label: "更多",
              menu: [
                { label: "导入", onSelect: () => {} },
                { label: "语言", submenu: [{ label: "中文", onSelect }] },
              ],
            },
          ],
        })}
      </ShellPageContext.Provider>
    );
    const r = renderAtClass(390, at(first));
    r.rerender(<DesignProvider locale="zh">{at(second)}</DesignProvider>);
    const lang = shell.actions()[1];
    const zh = lang !== undefined && lang !== "separator" ? lang.submenu?.[0] : undefined;
    if (zh === undefined || zh === "separator" || !zh.onSelect) throw new Error("no item");
    zh.onSelect();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it("without a shell the secondaries fold into the head's ⋯, also one (D1)", () => {
    renderAtClass(390, head());
    const header = screen.getByRole("banner");
    expect(within(header).queryByRole("button", { name: "导入" })).toBeNull();
    expect(within(header).getByRole("button", { name: "更多操作" })).toBeTruthy();
  });

  it("block primary is full width under the title", () => {
    const { container } = renderAtClass(390, head({ primaryForm: "block" }));
    const block = container.querySelector('[data-form="block"]') as HTMLElement;
    expect(block).not.toBeNull();
    expect(within(block).getByRole("button", { name: "新建" })).toBeTruthy();
    const h1 = screen.getByRole("heading", { level: 1 });
    // after the title in document order
    expect(h1.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const rules = parseCss(css("shell.css")).filter(
      (r) => r.at === COMPACT_QUERY && r.selector.includes('[data-form="block"]'),
    );
    // it takes the whole actions line (which is the full width under the title on compact)
    expect(rules.some((r) => r.decls.flex === "1 1 0")).toBe(true);
    const line = parseCss(css("shell.css")).find(
      (r) => r.at === COMPACT_QUERY && r.selector === ".cb-pageheader-actions",
    );
    expect(line?.decls.flex).toBe("1 1 100%");
  });

  it("fab form keeps the one head primary, marked for the FAB restyle, at 390", () => {
    // the primary stays the one head element the ListPage's `data-fab` CSS restyles (§6.62)
    const { container } = renderAtClass(390, head({ primaryForm: "fab" }));
    const buttons = screen.getAllByRole("button", { name: "新建" });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.closest('[data-head-primary="true"]')?.getAttribute("data-form")).toBe(
      "fab",
    );
    expect(container.querySelector('[data-form="block"]')).toBeNull();
  });

  it.each([
    ["in a shell, head form: one slot for the primary", true, "head", 1],
    ["in a shell, fab form: one in-flow web primary", true, "fab", 1],
    ["outside a shell, head form: the ⋯ and the primary", false, "head", 2],
    ["outside a shell, fab form: the ⋯ and primary", false, "fab", 2],
  ] as const)("loading placeholders at 390 follow the loaded line: %s", (_n, inShell, form, n) => {
    const shell = shellStub();
    const ui = head({ actions: [], primaryForm: form, loading: { actions: 2 } });
    const { container } = renderAtClass(
      390,
      inShell ? (
        <ShellPageContext.Provider value={shell.register}>{ui}</ShellPageContext.Provider>
      ) : (
        ui
      ),
    );
    const slots = container.querySelector('[data-part="page-header-action-slots"]');
    expect(slots?.querySelectorAll('[data-part="skeleton-box"], .cb-skeleton-box')).toHaveLength(n);
    // an empty slot line takes no room, as an empty loaded line (one compact rule)
    const rule = parseCss(css("shell.css")).find(
      (r) =>
        r.at === COMPACT_QUERY && r.selector.includes('[data-part="page-header-action-slots"]'),
    );
    expect(rule?.decls.display).toBe("contents");
  });

  it("loading placeholders are unchanged at 1440", () => {
    const { container } = renderAtClass(
      1440,
      head({ actions: [], primaryForm: "fab", loading: { actions: 2 } }),
    );
    const slots = container.querySelector('[data-part="page-header-action-slots"]');
    expect(slots?.querySelectorAll(".cb-skeleton-box")).toHaveLength(2);
  });

  it.each([390, 1440])("draws its actions with stable keys (no React key warning) at %i", (w) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = renderAtClass(w, head());
      r.rerender(<DesignProvider locale="zh">{head({ primaryForm: "block" })}</DesignProvider>);
      const keyWarnings = spy.mock.calls.filter((c) => String(c[0]).includes('unique "key"'));
      expect(keyWarnings).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("tabs are the segmented-compact look (2-3 tabs)", () => {
    renderAtClass(390, head({ tabs: TABS }));
    expect(screen.getByRole("tablist").getAttribute("data-look")).toBe("segmented-compact");
  });

  it.each([768, 1440])("%i unchanged", (width) => {
    const shell = shellStub();
    const { container } = renderAtClass(
      width,
      <ShellPageContext.Provider value={shell.register}>
        {head({ tabs: TABS, primaryForm: "block" })}
      </ShellPageContext.Provider>,
    );
    expect(container.querySelector('[data-part="path"]')).not.toBeNull();
    const header = screen.getByRole("banner");
    expect(within(header).getByRole("button", { name: "导入" })).toBeTruthy();
    expect(within(header).queryByRole("button", { name: "更多操作" })).toBeNull();
    // no count beside the title from the tabs: the tabs carry it
    expect(count(container)).toEqual([]);
    // the primary is the rightmost head action
    const actions = container.querySelector('[data-part="page-header-actions"]') as HTMLElement;
    expect(actions.lastElementChild?.textContent).toBe("新建");
  });

  it("the server render draws both forms; the width shows one", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const html = renderToString(
      <DesignProvider locale="zh">{head({ tabs: TABS })}</DesignProvider>,
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    // the path is drawn once and the compact stylesheet hides it until hydration drops it
    expect(doc.querySelectorAll('[data-part="path"]')).toHaveLength(1);
    const hide = parseCss(css("shell.css")).find(
      (r) => r.selector === ".cb-pageheader-path" && r.decls.display === "none",
    );
    expect(hide?.at).toBe(COMPACT_QUERY);
    // the secondaries are drawn in both forms, inside the ClassForms copies
    const actions = doc.querySelector('[data-part="page-header-actions"]') as Element;
    expect(actions.querySelector('[data-class-form="wide"]')?.textContent).toBe("导入");
    expect(
      actions.querySelector('[data-class-form="compact"] [aria-label="更多操作"]'),
    ).not.toBeNull();
    // the primary is one element, outside both copies
    expect(doc.querySelectorAll('[data-head-primary="true"]')).toHaveLength(1);
    expect(doc.querySelector('[data-class-form] [data-head-primary="true"]')).toBeNull();
  });

  it("in a shell the first paint keeps the head ⋯ until hydration hands the secondaries to the shell", () => {
    // without JavaScript the shell's "…" cannot learn the actions, so the server render and the
    // first client render draw the head menu in the compact copy (coordinator ruling 2026-11-22)
    window.matchMedia = matchMediaFor(390).matchMedia;
    const shell = shellStub();
    const html = renderToString(
      <DesignProvider locale="zh">
        <ShellPageContext.Provider value={shell.register}>{head()}</ShellPageContext.Provider>
      </DesignProvider>,
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    const actions = doc.querySelector('[data-part="page-header-actions"]') as Element;
    expect(
      actions.querySelector('[data-class-form="compact"] [aria-label="更多操作"]'),
    ).not.toBeNull();
    expect(actions.querySelector('[data-class-form="compact"]')?.textContent).not.toContain("新建");
    // hydrated: the head's ⋯ is gone and the shell holds the actions
    renderAtClass(
      390,
      <ShellPageContext.Provider value={shell.register}>{head()}</ShellPageContext.Provider>,
    );
    const header = screen.getByRole("banner");
    expect(within(header).queryByRole("button", { name: "更多操作" })).toBeNull();
    expect(shell.actions().map((a) => (a === "separator" ? a : a.label))).toEqual(["导入"]);
  });

  it("a resize across 600 moves the secondaries", () => {
    const r = renderAtClass(1440, head());
    expect(screen.getByRole("button", { name: "导入" })).toBeTruthy();
    r.resize(390);
    expect(screen.queryByRole("button", { name: "导入" })).toBeNull();
    expect(screen.getByRole("button", { name: "更多操作" })).toBeTruthy();
  });
});

describe("compact queries (one complement of min-width 600)", () => {
  it("compact is the complement of (min-width: 600px), so a zoomed 599.5 is compact", () => {
    expect(SIZE_CLASS_QUERIES.compact).toBe("not all and (min-width: 600px)");
    expect(COMPACT_QUERY).toBe(SIZE_CLASS_QUERIES.compact);
    const at = (w: number) => matchMediaFor(w).matchMedia;
    expect(at(599.5)(COMPACT_QUERY).matches).toBe(true);
    expect(at(599.5)(SIZE_CLASS_QUERIES.medium).matches).toBe(false);
    expect(at(600)(COMPACT_QUERY).matches).toBe(false);
    expect(at(390)(COMPACT_QUERY).matches).toBe(true);
    expect(sizeClassOf(599.5)).toBe("compact");
  });

  it("the test setup's default window is not compact", () => {
    expect(window.matchMedia(COMPACT_QUERY).matches).toBe(false);
    expect(window.matchMedia("(min-width: 600px)").matches).toBe(true);
  });
});

describe("the compact detail title (spec §5.2 Classes)", () => {
  it("wraps detail metadata before a version and status can squeeze the title to zero", async () => {
    const { css, parseCss } = await import("./css-rules");
    const rules = parseCss(css("shell.css"));
    const line = rules.find(
      (r) =>
        r.at === null && r.selector === '[data-template="DetailPage"] .cb-pageheader-titleline',
    )?.decls;
    expect(line?.["flex-wrap"]).toBe("wrap");
  });

  it("a DetailPage's title may take two lines below 600; other heads keep one", async () => {
    const { css, parseCss } = await import("./css-rules");
    const rules = parseCss(css("shell.css"));
    const detail = rules.find(
      (r) =>
        r.at === "not all and (min-width: 600px)" &&
        r.selector === '[data-template="DetailPage"] .cb-pageheader-title',
    )?.decls;
    expect(detail?.["-webkit-line-clamp"]).toBe("2");
    expect(detail?.["white-space"]).toBe("normal");
    const base = rules.find((r) => r.at === null && r.selector === ".cb-pageheader-title")?.decls;
    expect(base?.["white-space"]).toBe("nowrap");
  });
});

it("keeps an inline header control in the compact actions row", () => {
  renderAtClass(
    390,
    head({ actions: [], controls: <button type="button">Enable provider</button> }),
  );
  const control = screen.getByRole("button", { name: "Enable provider" });
  expect(control.closest('[data-part="page-header-controls"]')).not.toBeNull();
  expect(control.closest('[data-part="page-header-actions"]')).not.toBeNull();
});

it("keeps long extension names and their detail actions within flush headings", () => {
  const rules = parseCss(css("display.css"));
  const prefix = '.cb-subsection[data-variant="flush"] > .cb-subsection-head';
  const style = (suffix: string) => rules.find((r) => r.selector === prefix + suffix)?.decls;
  expect(style(" > .cb-subsection-heading")?.["flex-wrap"]).toBe("wrap");
  expect(style(" .cb-subsection-title")?.["overflow-wrap"]).toBe("anywhere");
  expect(style(" .cb-subsection-actions")?.["max-width"]).toBe("100%");
});
