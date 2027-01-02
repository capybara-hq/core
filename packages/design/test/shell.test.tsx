import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { createPortal } from "react-dom";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionRow,
  AppShell,
  assertHeader,
  Body,
  ComposerEditor,
  DesignProvider,
  type HeaderAction,
  PageHeader,
  type PageHeaderProps,
  SafeModeBanner,
  SetupPage,
  StatCards,
  WizardPage,
} from "../src/index";
import { describeNestedBox, findNestedBoxes } from "../src/reference/index";
import { css, parseCss } from "./css-rules";
import { matchMediaFor } from "./width";

afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
});

const realMatchMedia = window.matchMedia;
/** A window `width` CSS px wide (class queries and 1280 evaluate like a browser's). */
function stubWidth(width: number, height = 900) {
  window.matchMedia = matchMediaFor(width, height).matchMedia;
}
function stubMedia(...matching: number[]) {
  const queries = new Set(matching.map((n) => `(max-width: ${n}px)`));
  window.matchMedia = ((q: string) => ({
    matches: queries.has(q),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

const zh = (ui: React.ReactElement) => render(<DesignProvider locale="zh">{ui}</DesignProvider>);

const sidebar = {
  context: {
    kind: "work" as const,
    org: { name: "Acme", initial: "A", slug: "acme", role: "所有者", menu: [] },
    primary: [
      { id: "agents", label: "Agents", href: "/agents", icon: "agent" as const },
      { id: "skills", label: "技能", href: "/skills", icon: "skills" as const },
    ],
    more: [{ id: "settings", label: "组织设置", href: "/settings", icon: "settings" as const }],
  },
  newConversation: { href: "/chat" },
  activeNav: "agents",
  conversations: {
    state: "ready" as const,
    groups: [],
    moreGroups: false,
    onMoreGroups: () => {},
    onRetry: () => {},
    filter: { q: "", state: "all" as const, onChange: () => {} },
    archived: { count: 0, open: false, onOpenChange: () => {} },
    onRename: async () => {},
    onArchive: async () => {},
    onDelete: async () => {},
  },
  account: { name: "grant", menu: [] },
};
const commands = [{ label: "跳转", items: [{ id: "go", label: "前往概览", onSelect: () => {} }] }];
const _status = { context: "grant@acme:/agents", version: "0.1.0", timeZone: "UTC+8" };

const shell = (children: React.ReactNode = <div>内容区</div>) => (
  <AppShell sidebar={sidebar} commands={commands}>
    {children}
  </AppShell>
);

async function openDraftSearch(anchor: number, focus: number) {
  zh(
    shell(
      <div data-part="composer-input" contentEditable suppressContentEditableWarning>
        Keep draft
      </div>,
    ),
  );
  const editor = screen.getByText("Keep draft");
  const text = editor.firstChild;
  const selection = document.getSelection();
  if (!text || !selection) throw new Error("Missing draft selection");
  editor.focus();
  selection.setBaseAndExtent(text, anchor, text, focus);
  fireEvent.keyDown(editor, { ctrlKey: true, key: "k" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  // The search field takes over the browser's live selection.
  selection.removeAllRanges();
  return { editor, text, selection };
}

describe("AppShell", () => {
  it("sidebar | content column; no status bar", () => {
    zh(shell());
    const nav = screen.getByRole("navigation", { name: "主导航" });
    const content = screen.getByText("内容区");
    const column = document.querySelector('[data-part="shell-content"]') as HTMLElement;
    expect(column).toBeTruthy();
    expect(column.contains(content)).toBe(true);
    expect(column.contains(nav)).toBe(false);
    expect(screen.queryByRole("contentinfo")).toBeNull();
    expect(document.querySelector('[data-part="status-bar"]')).toBeNull();
    expect(screen.getByRole("link", { name: "Agents" }).getAttribute("aria-current")).toBe("page");
  });

  it("the shell root carries the class whose rules stop rubber banding; chrome no-select is on its classes", () => {
    zh(shell());
    const root = document.querySelector('[data-cap-part="shell"]') as HTMLElement;
    expect(root.classList.contains("cb-shell")).toBe(true);
    const decls = (file: string, sel: string) =>
      parseCss(css(file)).find((r) => r.selector === sel && r.at === null)?.decls;
    expect(decls("shell.css", ".cb-shell")?.["overscroll-behavior"]).toBe("none");
    expect(document.querySelector(".cb-sidebar")).toBeTruthy();
    expect(decls("sidebar.css", ".cb-sidebar")?.["user-select"]).toBe("none");
  });

  it("a banner (safe mode) is a row of the shell: the regions share the rest of the window", () => {
    zh(
      <AppShell sidebar={sidebar} commands={commands} banner={<SafeModeBanner onExit={() => {}} />}>
        <div>内容区</div>
      </AppShell>,
    );
    const shellEl = document.querySelector('[data-cap-part="shell"]') as HTMLElement;
    const banner = document.querySelector('[data-part="safe-mode-banner"]') as HTMLElement;
    const row = document.querySelector('[data-part="shell-banner"]') as HTMLElement;
    // inside the 100dvh shell, never a sibling above it (that clipped the page's bottom)
    expect(shellEl.getAttribute("data-banner")).toBe("true");
    expect(row.parentElement).toBe(shellEl);
    expect(row.contains(banner)).toBe(true);
    const column = shellEl.querySelector('[data-part="shell-content"]') as HTMLElement;
    expect(row.compareDocumentPosition(column) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    // the geometry: a grid whose first row is the banner, across both columns; the sidebar and
    // the content column share the second row (minmax(0, 1fr): the shell keeps the window height)
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/shell.css"), "utf8");
    const rule = (sel: string) => {
      const m = new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`).exec(css);
      return m?.[1] ?? "";
    };
    const grid = rule('.cb-shell[data-banner="true"]');
    expect(grid).toMatch(/display: grid;/);
    expect(grid).toMatch(/grid-template-columns: auto minmax\(0, 1fr\);/);
    expect(grid).toMatch(/grid-template-rows: auto minmax\(0, 1fr\);/);
    expect(rule('.cb-shell[data-banner="true"] > .cb-shell-banner')).toMatch(
      /grid-column: 1 \/ -1;/,
    );
    // the content column keeps the second column even when no sidebar panel is drawn (drawer)
    expect(rule('.cb-shell[data-banner="true"] > .cb-shell-column')).toMatch(
      /grid-column: 2;\s*grid-row: 2;/,
    );
    expect(rule('.cb-shell[data-banner="true"] > .cb-sidebar')).toMatch(
      /grid-column: 1;\s*grid-row: 2;/,
    );
  });

  it("without a banner the shell has no banner row", () => {
    zh(shell());
    const shellEl = document.querySelector('[data-cap-part="shell"]') as HTMLElement;
    expect(shellEl.hasAttribute("data-banner")).toBe(false);
    expect(document.querySelector('[data-part="shell-banner"]')).toBeNull();
  });

  it("the column's first child is the paper's top gutter, an empty filler", () => {
    zh(shell());
    const column = document.querySelector('[data-part="shell-content"]') as HTMLElement;
    const gutter = column.firstElementChild as HTMLElement;
    expect(gutter.classList.contains("cb-drag-fill")).toBe(true);
    expect(gutter.classList.contains("cb-shell-gutter")).toBe(true);
    expect(gutter.childNodes.length).toBe(0);
    expect(gutter.getAttribute("aria-hidden")).toBe("true");
  });

  it("SetupPage draws no status bar", () => {
    zh(
      <SetupPage
        sidebar={{
          org: null,
          home: { href: "/setup" },
          steps: [],
          activeNav: "home",
          account: { name: "grant", menu: [] },
        }}
      >
        <div>内容区</div>
      </SetupPage>,
    );
    expect(document.querySelector('[data-part="status-bar"]')).toBeNull();
    expect(screen.queryByRole("contentinfo")).toBeNull();
  });

  it("⌘K opens the command palette", async () => {
    zh(shell(<div />));
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.keyboard("{Meta>}k{/Meta}");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("前往概览")).toBeTruthy();
  });

  it("claims Ctrl+K before the composer can delete the rest of a line on macOS", async () => {
    const changed = vi.fn();
    zh(
      shell(
        <ComposerEditor
          segments={["Keep draft"]}
          onChange={changed}
          onSubmit={vi.fn()}
          placeholder="Message"
        />,
      ),
    );
    const editor = screen.getByRole("textbox");
    const reachedEditor = vi.fn();
    editor.addEventListener("keydown", reachedEditor);
    await userEvent.click(editor);
    expect(fireEvent.keyDown(editor, { key: "k", ctrlKey: true })).toBe(false);
    expect(reachedEditor).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(editor.textContent).toBe("Keep draft");
    expect(changed).not.toHaveBeenCalled();
  });

  it.each([
    [3, 3],
    [10, 10],
    [2, 8],
    [8, 2],
  ])("returns the draft selection from %i to %i after escaping search", async (anchor, focus) => {
    const { editor, selection, text } = await openDraftSearch(anchor, focus);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(editor));
    expect(selection.anchorNode).toBe(text);
    expect(selection.anchorOffset).toBe(anchor);
    expect(selection.focusNode).toBe(text);
    expect(selection.focusOffset).toBe(focus);
  });

  it("preserves both DOM endpoints around an inline token on Escape", async () => {
    zh(
      shell(
        <div
          data-part="composer-input"
          contentEditable
          suppressContentEditableWarning
          data-testid="inline-editor"
        >
          Keep<span contentEditable={false}>file.txt</span>draft
        </div>,
      ),
    );
    const editor = screen.getByTestId("inline-editor");
    const selection = document.getSelection();
    const first = editor.firstChild,
      last = editor.lastChild;
    if (!first || !last || !selection) throw new Error("Missing token range");
    editor.focus();
    selection.setBaseAndExtent(last, 2, first, 1);
    fireEvent.keyDown(editor, { metaKey: true, key: "k" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    selection.removeAllRanges();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(editor));
    expect(selection.anchorNode).toBe(last);
    expect(selection.anchorOffset).toBe(2);
    expect(selection.focusNode).toBe(first);
    expect(selection.focusOffset).toBe(1);
  });

  it("does not replay a selection on a different route", async () => {
    const { editor, selection } = await openDraftSearch(8, 2);
    const url = location.href;
    try {
      history.replaceState(null, "", "/chat/other");
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(document.activeElement).toBe(editor));
      expect(selection.anchorOffset).not.toBe(8);
    } finally {
      history.replaceState(null, "", url);
    }
  });

  it.each(["edited", "replaced", "command"])(
    "does not replay a draft selection after %s",
    async (kind) => {
      const { editor, selection, text } = await openDraftSearch(8, 2);
      if (kind === "edited") text.textContent = "Other text";
      if (kind === "replaced") editor.textContent = "Keep draft";
      await userEvent.keyboard(kind === "command" ? "{Enter}" : "{Escape}");
      await waitFor(() => expect(document.activeElement).toBe(editor));
      expect(selection.anchorOffset).not.toBe(8);
    },
  );

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "leaves Ctrl+K with the composing editor for %o",
    (ime) => {
      zh(shell(<input data-part="composer-input" aria-label="Draft" />));
      const editor = screen.getByLabelText("Draft");
      expect(fireEvent.keyDown(editor, { key: "k", ctrlKey: true, ...ime })).toBe(true);
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("leaves Ctrl+K with the composer when the shell has no search", () => {
    zh(
      <AppShell sidebar={sidebar}>
        <input data-part="composer-input" aria-label="Draft" />
      </AppShell>,
    );
    const editor = screen.getByLabelText("Draft");
    expect(fireEvent.keyDown(editor, { key: "k", ctrlKey: true })).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    { metaKey: true },
    { ctrlKey: true, altKey: true },
    { ctrlKey: true, shiftKey: true },
    { ctrlKey: true, metaKey: true },
  ])("keeps the editor's normal keydown order for K with %o", (modifiers) => {
    zh(shell(<input data-part="composer-input" aria-label="Draft" />));
    const editor = screen.getByLabelText("Draft");
    const reachedEditor = vi.fn();
    editor.addEventListener("keydown", reachedEditor);
    fireEvent.keyDown(editor, { key: "k", ...modifiers });
    expect(reachedEditor).toHaveBeenCalledOnce();
  });

  it("leaves Ctrl+K delivery intact for other fields and portalled editors", () => {
    const reachedField = vi.fn();
    zh(
      shell(
        <>
          <input aria-label="Title" onKeyDown={reachedField} />
          {createPortal(
            <input aria-label="Draft" data-part="composer-input" onKeyDown={reachedField} />,
            document.body,
          )}
        </>,
      ),
    );
    fireEvent.keyDown(screen.getByLabelText("Title"), { key: "k", ctrlKey: true });
    fireEvent.keyDown(screen.getByLabelText("Draft"), {
      key: "k",
      ctrlKey: true,
    });
    expect(reachedField).toHaveBeenCalledTimes(2);
  });

  it("keeps browser search in the sidebar across the medium and expanded boundary", async () => {
    const media = matchMediaFor(841);
    window.matchMedia = media.matchMedia;
    const { container } = zh(shell());
    for (const width of [841, 840, 600, 841]) {
      act(() => media.resize(width));
      expect(container.querySelector(".cb-shell-rail-toggle, .cb-band-search")).toBeNull();
      expect(container.querySelector('[data-part="search"]')).not.toBeNull();
      expect(container.querySelector(".cb-shell")?.getAttribute("data-cap-state")).toContain(
        width === 841 ? "size=expanded" : "size=medium",
      );
    }
    await userEvent.click(screen.getByRole("button", { name: /搜索/ }));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("the sidebar's search button opens the command palette", async () => {
    zh(shell(<div />));
    const sidebarEl = document.querySelector('[data-part="sidebar"]') as HTMLElement;
    await userEvent.click(within(sidebarEl).getByRole("button", { name: /搜索/ }));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("below 600 there is no sidebar and no top bar: the floating row draws only the leading control", () => {
    stubWidth(500);
    zh(shell());
    expect(document.querySelector('[data-part="sidebar"]')).toBeNull();
    expect(document.querySelector('[data-part="top-bar"]')).toBeNull();
    const bar = document.querySelector('[data-part="floating-bar"]') as HTMLElement;
    // no chat surface here: a pushed page's back, and no search of its own (the drawer has it)
    expect(within(bar).getByRole("link", { name: "返回" })).toBeTruthy();
    expect(within(bar).queryByRole("button", { name: "搜索" })).toBeNull();
  });

  it("a skip link is the first tab stop and leads to the main content (m9)", async () => {
    zh(shell(<p>页面</p>));
    await userEvent.tab();
    const skip = screen.getByRole("link", { name: "跳到主要内容" });
    expect(document.activeElement).toBe(skip);
    const main = screen.getByRole("main");
    expect(skip.getAttribute("href")).toBe(`#${main.id}`);
    expect(main.id).not.toBe("");
    expect(main.getAttribute("tabindex")).toBe("-1");
  });

  it("draws the floating row in every render and lets CSS show it below 600 only", () => {
    const html = renderToString(<DesignProvider locale="zh">{shell()}</DesignProvider>);
    expect(html).toContain('data-part="floating-bar"');
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/shell.css"), "utf8");
    expect(css).toMatch(/\.cb-shell-float \{\s*display: none;/);
    expect(css).toMatch(
      /@media not all and \(min-width: 600px\) \{[\s\S]*?\.cb-shell-float \{\s*display: block;/,
    );
  });
});

describe("PageHeader", () => {
  it("while another action runs, the head's other buttons are disabled, never a dead click", () => {
    zh(
      <PageHeader
        path={[{ label: "admin" }]}
        title="pdf"
        actions={[
          { label: "启用", variant: "default", onSelect: () => {}, loading: true },
          { label: "设置范围", variant: "default", onSelect: () => {}, disabled: true },
        ]}
      />,
    );
    expect((screen.getByRole("button", { name: "设置范围" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("an action whose call is running shows the Button's loading state and is disabled", () => {
    zh(
      <PageHeader
        path={[{ label: "admin" }]}
        title="pdf"
        actions={[
          { label: "启用", variant: "default", onSelect: () => {}, loading: true },
          { label: "设置范围", variant: "default", onSelect: () => {} },
        ]}
      />,
    );
    const on = screen.getByRole("button", { name: "启用" }) as HTMLButtonElement;
    expect(on.getAttribute("aria-busy")).toBe("true");
    expect(on.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "设置范围" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("renders the path with separators and marks the last segment current", () => {
    zh(
      <PageHeader
        path={[
          { label: "capybara", href: "/" },
          { label: "agents", href: "/agents" },
          { label: "研究助手" },
        ]}
        title="编辑 Agent"
      />,
    );
    const nav = screen.getByRole("navigation", { name: "路径" });
    const links = within(nav).getAllByRole("link");
    expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["capybara", "/"],
      ["agents", "/agents"],
    ]);
    expect(nav.textContent).toBe("capybara/agents/研究助手");
    const last = nav.querySelector('[aria-current="page"]');
    expect(last?.textContent).toBe("研究助手");
    expect(screen.getByRole("heading", { level: 1, name: "编辑 Agent" })).toBeTruthy();
  });

  it("the path is labelled Path in English", () => {
    render(
      <DesignProvider locale="en">
        <PageHeader
          path={[{ label: "~" }, { label: "agents", href: "/agents" }, { label: "Home" }]}
          title="Home"
        />
      </DesignProvider>,
    );
    expect(screen.getByRole("navigation", { name: "Path" })).toBeTruthy();
  });

  it("renders tabs with counts and the search at the row end", () => {
    const onSearch = vi.fn();
    const onSelect = vi.fn();
    zh(
      <PageHeader
        path={[{ label: "capybara" }]}
        title="Agents"
        tabs={[
          { id: "all", label: "全部", count: 6 },
          { id: "mine", label: "我的", count: 3, onSelect },
        ]}
        activeTab="all"
        search={{ label: "搜索 Agent", value: "", onChange: onSearch }}
      />,
    );
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["全部6", "我的3"]);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    const row = document.querySelector<HTMLElement>(
      '[data-part="page-header-tabs"]',
    ) as HTMLElement;
    const input = within(row).getByRole("searchbox", { name: "搜索 Agent" });
    expect(row.lastElementChild?.contains(input)).toBe(true);
    fireEvent.click(tabs[1] as HTMLElement);
    expect(onSelect).toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "x" } });
    expect(onSearch).toHaveBeenCalledWith("x");
  });

  it("a title-less head draws the path and the actions in one row, the name as a hidden h1", () => {
    zh(
      <PageHeader
        path={[
          { label: "~", href: "/" },
          { label: "devices", href: "/devices" },
          { label: "Laptop" },
        ]}
        title="Laptop"
        titleHidden
        actions={[{ label: "重命名", variant: "default", onSelect: () => {} }]}
      />,
    );
    // the page's name stays an h1 for assistive tech, but there is no visible title row
    expect(screen.getByRole("heading", { level: 1, name: "Laptop" })).toBeTruthy();
    expect(document.querySelector('[data-part="page-header-title"]')).toBeNull();
    expect(document.querySelector('[data-part="page-header-row"]')).toBeNull();
    const row = document.querySelector('[data-part="page-header-titleless"]') as HTMLElement;
    expect(row.querySelector('[data-part="path"]')).toBeTruthy();
    expect(within(row).getByRole("button", { name: "重命名" })).toBeTruthy();
  });

  it("description renders under the title", () => {
    zh(<PageHeader path={[{ label: "~" }]} title="连接器" description="把外部服务接进来。" />);
    const h1 = screen.getByRole("heading", { level: 1 });
    const desc = screen.getByText("把外部服务接进来。");
    expect(desc.getAttribute("data-part")).toBe("page-header-description");
    expect(h1.compareDocumentPosition(desc) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(desc.getAttribute("title")).toBe("把外部服务接进来。");
  });

  it("two primaries throw; six metrics throw", () => {
    const p = (label: string): HeaderAction => ({ label, variant: "primary" });
    expect(() => assertHeader({ path: [], title: "x", actions: [p("a"), p("b")] })).toThrow();
    const m = Array.from({ length: 6 }, (_, i) => ({ label: `m${i}`, value: i }));
    expect(() => assertHeader({ path: [], title: "x", metrics: m } as PageHeaderProps)).toThrow();
    expect(() =>
      assertHeader({ path: [], title: "x", actions: [p("a")], metrics: m.slice(0, 5) }),
    ).not.toThrow();
  });

  it("an 80-character title keeps the full text in title", () => {
    const long = "长".repeat(80);
    zh(<PageHeader path={[{ label: "~" }]} title={long} />);
    expect(screen.getByRole("heading", { level: 1 }).getAttribute("title")).toBe(long);
  });

  it("actions call onSelect; a menu action renders a menu button", async () => {
    const onSelect = vi.fn();
    zh(
      <PageHeader
        path={[{ label: "~" }]}
        title="t"
        actions={[
          {
            menu: [
              { label: "导出", onSelect: () => {} },
              { label: "复制", onSelect: () => {} },
            ],
            label: "更多",
          },
          { label: "新建", variant: "primary", onSelect },
        ]}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "新建" }));
    expect(onSelect).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "更多" })).toBeTruthy();
  });

  it("a menu action with one safe item is that item, drawn directly; with none it is not drawn", () => {
    zh(
      <PageHeader
        path={[{ label: "~" }]}
        title="t"
        actions={[
          { menu: [{ label: "市场", href: "/m" }, "separator"], label: "更多 2" },
          { menu: [], label: "空" },
        ]}
      />,
    );
    expect(screen.queryByRole("button", { name: "更多 2" })).toBeNull();
    expect(screen.queryByRole("button", { name: "空" })).toBeNull();
    expect(screen.getByRole("link", { name: "市场" }).getAttribute("href")).toBe("/m");
  });

  it("a lone destructive item stays in its menu: never promoted to a button", async () => {
    const onDelete = vi.fn();
    zh(
      <PageHeader
        path={[{ label: "~" }]}
        title="t"
        actions={[{ menu: [{ label: "删除", danger: true, onSelect: onDelete }], label: "更多" }]}
      />,
    );
    expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "更多" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(onDelete).toHaveBeenCalled();
  });

  it("the primary action is drawn rightmost whatever the given order", () => {
    zh(
      <PageHeader
        path={[{ label: "~" }]}
        title="t"
        actions={[
          { label: "新建", variant: "primary", onSelect: () => {} },
          { label: "导入", variant: "default", onSelect: () => {} },
        ]}
      />,
    );
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["导入", "新建"]);
  });

  it("metrics are not drawn by the header (the template draws StatCards)", () => {
    zh(
      <PageHeader
        path={[{ label: "~" }]}
        title="t"
        metrics={[{ label: "成功率", value: "98%" }]}
      />,
    );
    expect(screen.queryByText("成功率")).toBeNull();
  });

  it("below 640 the actions other than the primary fold into more-horizontal", async () => {
    stubMedia(599);
    zh(
      <PageHeader
        path={[{ label: "~" }]}
        title="t"
        actions={[
          { label: "导入", variant: "default", onSelect: () => {} },
          { label: "导出", variant: "default", onSelect: () => {} },
          { label: "新建", variant: "primary", onSelect: () => {} },
        ]}
      />,
    );
    expect(screen.queryByRole("button", { name: "导入" })).toBeNull();
    expect(screen.getByRole("button", { name: "新建" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.getByRole("menuitem", { name: "导入" })).toBeTruthy();
  });

  it("below 600 a single action besides the primary folds too (responsive spec D1)", () => {
    stubMedia(599);
    zh(
      <PageHeader
        path={[{ label: "~" }]}
        title="t"
        actions={[
          { label: "导入", variant: "default", onSelect: () => {} },
          { label: "新建", variant: "primary", onSelect: () => {} },
        ]}
      />,
    );
    expect(screen.queryByRole("button", { name: "导入" })).toBeNull();
    expect(screen.getByRole("button", { name: "更多操作" })).toBeTruthy();
  });
});

describe("PageHeader first paint (m6)", () => {
  it("the server render draws both forms of the secondaries; ClassForms' CSS picks one", () => {
    const html = renderToString(
      <DesignProvider locale="zh">
        <PageHeader
          path={[{ label: "~" }]}
          title="t"
          actions={[
            { label: "导入", variant: "default", onSelect: () => {} },
            { label: "导出", variant: "default", onSelect: () => {} },
            { label: "新建", variant: "primary", onSelect: () => {} },
          ]}
        />
      </DesignProvider>,
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    const actions = doc.querySelector(".cb-pageheader-actions") as HTMLElement;
    const wide = actions.querySelector('[data-class-form="wide"]');
    expect([...(wide?.querySelectorAll("button") ?? [])].map((e) => e.textContent)).toEqual([
      "导入",
      "导出",
    ]);
    const compact = actions.querySelector('[data-class-form="compact"]');
    expect(compact?.querySelector('[aria-label="更多操作"]')).not.toBeNull();
    // the primary is drawn once, always, and last, outside both copies
    expect(actions.lastElementChild?.textContent).toBe("新建");
    expect(actions.querySelectorAll('[data-head-primary="true"]')).toHaveLength(1);
  });
});

describe("PageHeader tabs row (acceptance round 2, A5)", () => {
  it("the tabs sit on the row's bottom border and the search is centered; one row height", () => {
    zh(
      <PageHeader
        path={[{ label: "~" }]}
        title="t"
        tabs={[{ id: "a", label: "全部", count: 1 }]}
        search={{ label: "搜索", value: "", onChange: () => {} }}
      />,
    );
    const row = document.querySelector('[data-part="page-header-tabs"]') as HTMLElement;
    expect(row.querySelector(".cb-tabs")).not.toBeNull();
    expect(row.querySelector(".cb-pageheader-search")).not.toBeNull();
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/shell.css"), "utf8");
    const rule = (sel: string) => {
      const m = new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`).exec(css);
      return m?.[1] ?? "";
    };
    const tabsRow = rule(".cb-pageheader-tabs");
    // the tabs are aligned to the row bottom, the row keeps one height with or without search
    expect(tabsRow).toMatch(/align-items: flex-end;/);
    expect(tabsRow).toMatch(
      /height: calc\(var\(--cb-control-default\) \+ 2 \* var\(--cb-space-1\)\);/,
    );
    // the selected tab's underline overlaps the row's border
    expect(rule(".cb-pageheader-tabs .cb-tabs")).toMatch(/margin-bottom: -1px;/);
    const search = rule(".cb-pageheader-search");
    expect(search).toMatch(/align-self: center;/);
    expect(search).not.toMatch(/padding/);
  });
});

describe("StatCards", () => {
  it("one card per metric: label then value; warn / fail tone only the value", () => {
    zh(
      <StatCards
        metrics={[
          { label: "已接入", value: "24" },
          { label: "需要授权", value: "2", tone: "warn" },
          { label: "错误", value: "1", tone: "fail" },
        ]}
      />,
    );
    const cards = document.querySelectorAll('[data-part="stat-card"]');
    expect(cards.length).toBe(3);
    expect(cards[0]?.querySelector('[data-part="stat-label"]')?.textContent).toBe("已接入");
    expect(cards[0]?.querySelector('[data-part="stat-value"]')?.textContent).toBe("24");
    expect(cards[1]?.querySelector('[data-part="stat-value"]')?.getAttribute("data-tone")).toBe(
      "warn",
    );
    expect(
      cards[0]?.querySelector('[data-part="stat-value"]')?.getAttribute("data-tone"),
    ).toBeNull();
  });

  it("a metric with href is a link to its page: the whole card, named by label and value", () => {
    zh(
      <StatCards
        metrics={[
          { label: "组织", value: "3", href: "/admin/orgs" },
          { label: "账号", value: "12" },
        ]}
      />,
    );
    const link = screen.getByRole("link", { name: "组织 3" });
    expect(link.getAttribute("href")).toBe("/admin/orgs");
    expect(link.getAttribute("data-part")).toBe("stat-card");
    expect(link.querySelector('[data-part="stat-value"]')?.textContent).toBe("3");
    const plain = document.querySelectorAll('[data-part="stat-card"]')[1];
    expect(plain?.tagName).toBe("DIV");
  });

  it("six metrics throw", () => {
    const m = Array.from({ length: 6 }, (_, i) => ({ label: `m${i}`, value: i }));
    expect(() => zh(<StatCards metrics={m} />)).toThrow();
  });
});

describe("ActionRow", () => {
  it.each([
    [1, 2, "1 unsaved change", "2 errors"],
    [2, 1, "2 unsaved changes", "1 error"],
  ] as const)(
    "formats English change and error counts independently (%i, %i)",
    (unsaved, errors, changesText, errorsText) => {
      render(
        <DesignProvider locale="en">
          <ActionRow
            unsaved={unsaved}
            errors={errors}
            primary={{ label: "Save", onSelect: () => {} }}
          />
        </DesignProvider>,
      );
      expect(screen.getByText(changesText)).toBeTruthy();
      expect(screen.getByText(errorsText)).toBeTruthy();
    },
  );

  it("unsaved and errors on the left, primary last", () => {
    zh(
      <ActionRow
        unsaved={2}
        errors={1}
        cancel={{ label: "取消", onSelect: () => {} }}
        secondary={{ label: "存草稿", onSelect: () => {} }}
        primary={{ label: "保存", onSelect: () => {}, shortcut: "⌘S" }}
      />,
    );
    expect(screen.getByText("2 处未保存的修改")).toBeTruthy();
    const errors = document.querySelector('[data-part="action-row-errors"]') as HTMLElement;
    expect(errors.textContent).toBe("1 个错误");
    // the signed reference: the error count is fail-toned text, no icon, after an inline " · "
    expect(errors.querySelector("svg")).toBeNull();
    expect(errors.parentElement?.textContent).toBe("2 处未保存的修改 · 1 个错误");
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["取消", "存草稿", "保存⌘S"]);
  });

  it("unsaved=0 reads 没有未保存的修改; without counts nothing is shown", () => {
    const { unmount } = zh(
      <ActionRow unsaved={0} primary={{ label: "保存", onSelect: () => {} }} />,
    );
    expect(screen.getByText("没有未保存的修改")).toBeTruthy();
    unmount();
    zh(<ActionRow primary={{ label: "保存", onSelect: () => {} }} />);
    expect(screen.queryByText(/未保存/)).toBeNull();
  });

  it("primary click and loading", async () => {
    const onSelect = vi.fn();
    const { rerender } = zh(<ActionRow primary={{ label: "保存", onSelect }} />);
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    rerender(
      <DesignProvider locale="zh">
        <ActionRow primary={{ label: "保存", onSelect, loading: true }} />
      </DesignProvider>,
    );
    expect((screen.getByRole("button", { name: /保存/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("ActionRow consent and note (spec §4.4)", () => {
  const CONSENT = "我已了解此扩展将获得以上权限";
  const SECOND = "我已核对发布者";
  const row = () => document.querySelector('[data-part="action-row"]') as HTMLElement;

  function Consenting({ onChange }: { onChange?: (v: boolean) => void }) {
    const [checked, setChecked] = useState(false);
    return (
      <ActionRow
        unsaved={2}
        errors={1}
        consent={[
          {
            label: CONSENT,
            checked,
            onChange: (v) => {
              setChecked(v);
              onChange?.(v);
            },
          },
          { label: SECOND, checked: true, onChange: () => {}, disabled: true },
        ]}
        cancel={{ label: "取消", onSelect: () => {} }}
        primary={{ label: "批准", disabled: !checked, onSelect: () => {} }}
      />
    );
  }

  it("draws one checkbox per entry in the info slot and marks the row", () => {
    zh(<Consenting />);
    expect(row().getAttribute("data-consent")).toBe("true");
    const slot = row().querySelector('[data-part="action-row-consent"]') as HTMLElement;
    expect(slot.closest(".cb-actionrow-info")).toBeTruthy();
    const boxes = within(slot).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes).toHaveLength(2);
    expect(screen.getByRole("checkbox", { name: CONSENT })).toBe(boxes[0]);
    expect(screen.getByRole("checkbox", { name: SECOND })).toBe(boxes[1]);
    expect(boxes[0]?.checked).toBe(false);
    expect(boxes[1]?.checked).toBe(true);
    expect(boxes[1]?.disabled).toBe(true);
  });

  it("toggling calls onChange and the primary follows", async () => {
    const onChange = vi.fn();
    zh(<Consenting onChange={onChange} />);
    const approve = screen.getByRole("button", { name: "批准" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    await userEvent.click(screen.getByRole("checkbox", { name: CONSENT }));
    expect(onChange).toHaveBeenCalledWith(true);
    expect((screen.getByRole("checkbox", { name: CONSENT }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(approve.disabled).toBe(false);
  });

  it("consent wins over the unsaved / errors text and the note", () => {
    zh(
      <ActionRow
        unsaved={2}
        errors={1}
        note="此版本不能批准"
        consent={[{ label: CONSENT, checked: false, onChange: () => {} }]}
        primary={{ label: "批准", onSelect: () => {} }}
      />,
    );
    expect(screen.queryByText(/未保存/)).toBeNull();
    expect(row().querySelector('[data-part="action-row-errors"]')).toBeNull();
    expect(row().querySelector('[data-part="action-row-note"]')).toBeNull();
    expect(row().querySelector(".cb-actionrow-dot")).toBeNull();
  });

  it("a note shows muted when there is nothing to consent to and no counts", () => {
    const { unmount } = zh(
      <ActionRow
        note="此版本不能批准"
        consent={[]}
        cancel={{ label: "取消", onSelect: () => {} }}
        primary={{ label: "批准", disabled: true, onSelect: () => {} }}
      />,
    );
    const note = row().querySelector('[data-part="action-row-note"]') as HTMLElement;
    expect(note.textContent).toBe("此版本不能批准");
    expect(note.closest(".cb-actionrow-info")).toBeTruthy();
    expect(row().hasAttribute("data-consent")).toBe(false);
    expect(within(row()).queryAllByRole("checkbox")).toHaveLength(0);
    unmount();
    // the unsaved text, when there is one, is the row's sentence instead
    zh(
      <ActionRow
        unsaved={1}
        note="此版本不能批准"
        primary={{ label: "保存", onSelect: () => {} }}
      />,
    );
    expect(screen.getByText("1 处未保存的修改")).toBeTruthy();
    expect(row().querySelector('[data-part="action-row-note"]')).toBeNull();
  });

  it("without consent or note the row is unchanged", () => {
    zh(
      <ActionRow
        unsaved={2}
        errors={1}
        cancel={{ label: "取消", onSelect: () => {} }}
        primary={{ label: "保存", onSelect: () => {} }}
      />,
    );
    expect(row().hasAttribute("data-consent")).toBe(false);
    expect(row().querySelector('[data-part="action-row-consent"]')).toBeNull();
    expect(row().querySelector('[data-part="action-row-note"]')).toBeNull();
    expect(within(row()).queryAllByRole("checkbox")).toHaveLength(0);
    const errors = row().querySelector('[data-part="action-row-errors"]') as HTMLElement;
    expect(errors.parentElement?.textContent).toBe("2 处未保存的修改 · 1 个错误");
  });

  it("WizardPage passes consent through, and drops consent and note while loading", () => {
    const header = { path: [{ label: "x" }], title: "确认权限" };
    const actionRow = {
      consent: [{ label: CONSENT, checked: false, onChange: () => {} }],
      note: "此版本不能批准",
      primary: { label: "批准", onSelect: () => {} },
    };
    const { unmount } = zh(
      <WizardPage header={header} steps={["确认"]} current={0} actionRow={actionRow}>
        x
      </WizardPage>,
    );
    expect(screen.getByRole("checkbox", { name: CONSENT })).toBeTruthy();
    expect(row().getAttribute("data-consent")).toBe("true");
    unmount();
    zh(
      <WizardPage
        header={header}
        steps={["确认"]}
        current={0}
        actionRow={actionRow}
        loading={{ fields: 1 }}
      >
        x
      </WizardPage>,
    );
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(row().hasAttribute("data-consent")).toBe(false);
    expect(row().querySelector('[data-part="action-row-note"]')).toBeNull();
    expect((screen.getByRole("button", { name: "批准" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("styles: the consent row grows from the row height; compact keeps 44 tap lines", () => {
    const shell = parseCss(css("shell.css"));
    const base = shell.find(
      (r) => r.at === null && r.selector === '.cb-actionrow[data-consent="true"]',
    )?.decls;
    expect(base).toMatchObject({ height: "auto", "min-height": "var(--cb-layout-action-row)" });
    expect(
      shell.find((r) => r.at === null && r.selector === ".cb-actionrow-consent")?.decls,
    ).toMatchObject({ "flex-wrap": "wrap", color: "var(--cb-ink)", "white-space": "normal" });
    const compact = parseCss(css("templates.css")).filter(
      (r) => r.at === "not all and (min-width: 600px)",
    );
    const decl = (s: string) => compact.find((r) => r.selector === s)?.decls ?? {};
    expect(decl('.cb-actionrow[data-consent="true"] .cb-actionrow-consent')).toMatchObject({
      "font-size": "var(--cb-type-body-size)",
      "line-height": "var(--cb-type-body-line)",
    });
    expect(
      decl('.cb-actionrow[data-consent="true"] .cb-actionrow-consent > .cb-check')["min-height"],
    ).toBe("var(--cb-touch-hit)");
    expect(decl(".cb-actionrow .cb-actionrow-info:empty").display).toBe("none");
  });
});

describe("Body", () => {
  const body = (
    <Body
      layout="rail-inspector"
      rail={<div>筛选器内容</div>}
      inspector={<div>检查器内容</div>}
      inspectorTitle="运行详情"
    >
      <div>主内容</div>
    </Body>
  );

  it("宽屏直接渲染 rail / content / inspector", () => {
    zh(body);
    expect(screen.getByText("筛选器内容")).toBeTruthy();
    expect(screen.getByText("主内容")).toBeTruthy();
    expect(screen.getByText("检查器内容")).toBeTruthy();
  });

  it("< 1280：inspector 改为 Sheet，由「详情」按钮打开", async () => {
    stubWidth(1279);
    zh(body);
    expect(screen.queryByText("检查器内容")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "详情" }));
    expect(screen.getByText("检查器内容")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "运行详情" })).toBeTruthy();
  });

  it("the rail's fit is a container query on the body: both forms are drawn, CSS shows one", async () => {
    stubWidth(1100);
    zh(body);
    // a ~1100 window with the full sidebar leaves the body 844: the rail is inline (792 and up)
    const rail = document.querySelector('[data-part="rail"]') as HTMLElement;
    expect(rail.getAttribute("data-rail-fit")).toBe("inline");
    const tool = screen.getByRole("button", { name: "筛选" }).closest("[data-rail-fit]");
    expect(tool?.getAttribute("data-rail-fit")).toBe("button");
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/shell.css"), "utf8");
    expect(css).toMatch(/\.cb-body \{\s*container: cb-frame \/ inline-size;/);
    // content-min (552) beside the 240 rail: 792
    expect(css).toMatch(
      /@container cb-frame not \(min-width: 792px\) \{\s*\.cb-body \[data-rail-fit="inline"\] \{\s*display: none;/,
    );
    expect(css).toMatch(
      /@container cb-frame \(min-width: 792px\) \{\s*\.cb-body \[data-rail-fit="button"\] \{\s*display: none;/,
    );
    // the window width is not the rail's rule any more
    expect(css).not.toMatch(/data-responsive="(from|below)-960"/);
    await act(async () => {
      await userEvent.click(screen.getByRole("button", { name: "筛选" }));
    });
    expect(screen.getByRole("dialog", { name: "筛选" })).toBeTruthy();
  });

  it.each([
    [390, 840],
    [840, 390],
  ])(
    "keeps facet focus inside the replacement sheet from %i to %i until Escape",
    async (from, to) => {
      const media = matchMediaFor(from);
      window.matchMedia = media.matchMedia;
      zh(
        <Body
          layout="rail"
          rail={
            <>
              <input type="checkbox" aria-label="Active" />
              <input type="checkbox" aria-label="Draft" />
            </>
          }
        >
          <button type="button">Records</button>
        </Body>,
      );
      const filter = screen.getByRole("button", { name: "筛选" });
      const draft = () =>
        within(screen.getByRole("dialog")).getByRole("checkbox", { name: "Draft" });
      await userEvent.click(filter);
      draft().focus();
      act(() => media.resize(to));
      await waitFor(() => expect(document.activeElement).toBe(draft()));
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(document.activeElement).toBe(filter));
      expect(screen.queryByRole("dialog")).toBeNull();
      const records = screen.getByRole("button", { name: "Records" });
      records.focus();
      act(() => media.resize(from));
      expect(document.activeElement).toBe(records);
    },
  );

  it("centered: no anchor navigation; content at the content width", () => {
    zh(
      <Body layout="centered" loose width="content">
        <div>表单</div>
      </Body>,
    );
    expect(screen.queryByRole("navigation")).toBeNull();
    const content = document.querySelector('[data-part="content"]') as HTMLElement;
    expect(content.getAttribute("data-width")).toBe("content");
    expect(content.getAttribute("data-gap")).toBe("loose");
    expect(content.textContent).toBe("表单");
  });

  it("server render draws the rail and its Filter button; CSS media queries pick one", () => {
    const html = renderToString(
      <DesignProvider locale="zh">
        <Body layout="rail-inspector" rail={<div>r</div>} inspector={<div>i</div>}>
          <div>c</div>
        </Body>
      </DesignProvider>,
    );
    for (const v of ["from-1280", "below-1280"]) {
      expect(html).toContain(`data-responsive="${v}"`);
    }
    // the rail and its Filter button are both drawn; the container query shows one
    expect(html).toContain('data-rail-fit="inline"');
    expect(html).toContain('data-rail-fit="button"');
  });

  it("only the inspector's tool follows the window width; the tools container and the Filter button do not", () => {
    const html = renderToString(
      <DesignProvider locale="zh">
        <Body layout="rail-inspector" rail={<div>r</div>} inspector={<div>i</div>}>
          <div>c</div>
        </Body>
      </DesignProvider>,
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    const tools = doc.querySelector(".cb-body-tools") as HTMLElement;
    expect(tools.hasAttribute("data-responsive")).toBe(false);
    const filter = [...tools.querySelectorAll(".cb-body-tool")].find((el) =>
      el.textContent?.includes("筛选"),
    ) as HTMLElement;
    expect(filter.closest("[data-responsive]")).toBeNull();
    const details = [...tools.querySelectorAll(".cb-body-tool")].find((el) =>
      el.textContent?.includes("详情"),
    ) as HTMLElement;
    expect(details.getAttribute("data-responsive")).toBe("below-1280");
  });

  it("a body is the whole width unless a frame template asks for the content width", () => {
    zh(
      <Body layout="single">
        <div>主内容</div>
      </Body>,
    );
    expect(document.querySelector('[data-part="content"]')?.getAttribute("data-width")).toBe(
      "full",
    );
  });

  it("Rail 内容默认带内边距容器；railFlush 时直接贴边；contentPadded 标记内容区", () => {
    const { container } = zh(
      <Body layout="rail" rail={<div>筛选器内容</div>} contentPadded>
        <div>主内容</div>
      </Body>,
    );
    expect(screen.getByText("筛选器内容").parentElement?.className).toBe("cb-body-rail-inner");
    expect(container.querySelector(".cb-body-content")?.getAttribute("data-padded")).toBe("true");
    cleanup();
    const r = zh(
      <Body layout="rail" rail={<div>筛选器内容</div>} railFlush>
        <div>主内容</div>
      </Body>,
    );
    expect(screen.getByText("筛选器内容").parentElement?.className).toBe("cb-body-rail");
    expect(r.container.querySelector(".cb-body-content")?.getAttribute("data-padded")).toBeNull();
  });

  it("Inspector 内容放进带内边距的容器", () => {
    zh(
      <Body layout="inspector" inspector={<div>检查器内容</div>}>
        <div>主内容</div>
      </Body>,
    );
    expect(screen.getByText("检查器内容").parentElement?.className).toBe("cb-body-inspector-inner");
  });
});

describe("useMediaQuery", () => {
  it("同一 query 重渲染不重新订阅", () => {
    const add = vi.fn();
    const remove = vi.fn();
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      addEventListener: add,
      removeEventListener: remove,
    })) as unknown as typeof window.matchMedia;
    const r = zh(shell(<div />));
    const subscribed = add.mock.calls.length;
    r.rerender(
      <DesignProvider locale="zh">
        <AppShell sidebar={{ ...sidebar }} commands={commands}>
          <div />
        </AppShell>
      </DesignProvider>,
    );
    expect(add.mock.calls.length).toBe(subscribed);
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("Body 折叠与关闭、数值 0", () => {
  it("Rail 可折叠：收起筛选 / 展开筛选", async () => {
    zh(
      <Body layout="rail" rail={<div>筛选器内容</div>}>
        <div>主内容</div>
      </Body>,
    );
    await userEvent.click(screen.getByRole("button", { name: "收起侧栏" }));
    expect(screen.queryByText("筛选器内容")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "展开侧栏" }));
    expect(screen.getByText("筛选器内容")).toBeTruthy();
  });

  it("Inspector 传入 onInspectorClose 时可关闭", async () => {
    const onClose = vi.fn();
    zh(
      <Body layout="inspector" inspector={<div>检查器内容</div>} onInspectorClose={onClose}>
        <div>主内容</div>
      </Body>,
    );
    await userEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("未传 onInspectorClose 时没有关闭按钮", () => {
    zh(
      <Body layout="inspector" inspector={<div>检查器内容</div>}>
        <div>主内容</div>
      </Body>,
    );
    expect(screen.queryByRole("button", { name: "关闭" })).toBeNull();
  });

  it("PageHeader count=0 渲染 0", () => {
    zh(<PageHeader path={[{ label: "~" }]} title="Agents" count={0} />);
    expect(screen.getByText("0")).toBeTruthy();
  });
});

describe("清理：PageHeader 链接操作", () => {
  it("href 操作与按钮一样显示快捷键提示", () => {
    zh(
      <PageHeader
        path={[{ label: "~" }]}
        title="t"
        actions={[
          { label: "编辑", variant: "default", href: "/edit", shortcut: "E" },
          { label: "保存", variant: "primary", shortcut: "⌘S", onSelect() {} },
        ]}
      />,
    );
    const link = screen.getByRole("link", { name: /编辑/ });
    expect(link.getAttribute("href")).toBe("/edit");
    const linkHint = link.querySelector(".cb-btn-shortcut");
    expect(linkHint?.textContent).toBe("E");
    const button = screen.getByRole("button", { name: /保存/ });
    expect(button.querySelector(".cb-btn-shortcut")?.textContent).toBe("⌘S");
  });

  it("类型上 href 与 onSelect 互斥", () => {
    const ok: HeaderAction[] = [
      { label: "a", variant: "default", href: "/a" },
      { label: "b", variant: "default", onSelect() {} },
    ];
    // @ts-expect-error href 与 onSelect 不能同时给
    const bad: HeaderAction = { label: "c", variant: "default", href: "/c", onSelect() {} };
    expect(ok.length + (bad ? 1 : 0)).toBe(3);
  });
});

describe("AppShell on iOS: the document scrolled by the keyboard goes back to the top", () => {
  it("after a text field loses focus with the keyboard closed, the document returns to the top", async () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const raf = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });
    zh(shell(<input aria-label="消息" />));
    const input = screen.getByRole("textbox", { name: "消息" });
    input.focus();
    Object.defineProperty(window, "scrollY", { configurable: true, value: 120 });
    act(() => input.blur());
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    // Not scrolled: nothing to put back
    scrollTo.mockClear();
    Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
    input.focus();
    act(() => input.blur());
    expect(scrollTo).not.toHaveBeenCalled();
    scrollTo.mockRestore();
    raf.mockRestore();
  });
});

describe("the layered shell (layered shell spec §2, §3)", () => {
  const wide = parseCss(css("shell.css")).filter((r) => r.at === "(min-width: 600px)");
  const decls = (sel: string) => wide.find((r) => r.selector === sel)?.decls ?? {};

  it("from 600 up the shell paints the ground and the main is the paper", () => {
    expect(decls(".cb-shell").background).toBe("var(--cb-sidebar)");
    const main = decls(".cb-shell-main");
    expect(main.background).toBe("var(--cb-bg)");
    expect(main.margin).toBe("var(--cb-space-2) var(--cb-space-2) var(--cb-space-2) 0");
    expect(main["border-radius"]).toBe("var(--cb-radius-md)");
    expect(main.overflow).toBe("clip");
    expect(main["box-shadow"]).toBeUndefined();
    expect(main.border).toBeUndefined();
  });

  it("the top gutter is a band of space.2 across the column from 600 up, none below", () => {
    const g = decls(".cb-shell-gutter");
    expect(g.position).toBe("absolute");
    expect(g["inset-inline"]).toBe("0");
    expect(g.top).toBe("0");
    expect(g.height).toBe("var(--cb-space-2)");
    expect(decls(".cb-shell-column").position).toBe("relative");
    const base = parseCss(css("shell.css")).find(
      (r) => r.at === null && r.selector === ".cb-shell-gutter",
    );
    expect(base?.decls.display).toBe("none");
  });

  it("a template pads by space.6, 16 below 600", () => {
    const rules = parseCss(css("shell.css"));
    expect(
      rules.find((r) => r.at === null && r.selector === ".cb-template")?.decls["--cb-content-pad"],
    ).toBe("var(--cb-space-6)");
    expect(
      rules.find((r) => r.at === "not all and (min-width: 600px)" && r.selector === ".cb-template")
        ?.decls["--cb-content-pad"],
    ).toBe("16px");
  });
});

describe("PageHeader path row and title-row filler (layered shell spec §3)", () => {
  const two = [{ label: "acme", href: "/" }, { label: "agents" }];
  const three = [
    { label: "acme", href: "/" },
    { label: "agents", href: "/agents" },
    { label: "研究助手" },
  ];

  it("1 and 2 segments render no path row (server and expanded)", () => {
    for (const path of [[{ label: "acme" }], two]) {
      expect(
        renderToString(
          <DesignProvider locale="zh">
            <PageHeader path={path} title="Agents" />
          </DesignProvider>,
        ),
      ).not.toContain('data-part="path"');
      stubWidth(1280);
      zh(<PageHeader path={path} title="Agents" />);
      expect(document.querySelector('[data-part="path"]')).toBeNull();
      cleanup();
    }
  });

  it("an object page loading its name (two-segment parent path, loading.title) keeps the path row", () => {
    stubWidth(1280);
    zh(<PageHeader path={two} title="" loading={{ title: true }} />);
    expect(document.querySelector('[data-part="path"]')).toBeTruthy();
    cleanup();
    // loaded with a two-segment path it is a first-level page: no path row
    zh(<PageHeader path={two} title="Agents" />);
    expect(document.querySelector('[data-part="path"]')).toBeNull();
    cleanup();
    // a one-segment path stays first level while its title loads
    zh(<PageHeader path={[{ label: "acme" }]} title="" loading={{ title: true }} />);
    expect(document.querySelector('[data-part="path"]')).toBeNull();
  });

  it("3 segments render the path", () => {
    stubWidth(1280);
    zh(<PageHeader path={three} title="研究助手" />);
    const nav = document.querySelector('[data-part="path"]') as HTMLElement;
    expect(nav).toBeTruthy();
    expect(nav.textContent).toContain("研究助手");
  });

  it("the title row holds exactly one filler, between the text and the actions", () => {
    stubWidth(1280);
    zh(
      <PageHeader
        path={two}
        title="Agents"
        actions={[{ label: "新建", variant: "primary", onSelect: () => {} }]}
      />,
    );
    const row = document.querySelector('[data-part="page-header-row"]') as HTMLElement;
    const fills = row.querySelectorAll(":scope > .cb-drag-fill");
    expect(fills).toHaveLength(1);
    const fill = fills[0] as HTMLElement;
    expect(fill.previousElementSibling?.classList.contains("cb-pageheader-text")).toBe(true);
    expect(fill.nextElementSibling?.getAttribute("data-part")).toBe("page-header-actions");
  });

  it("the titleless head without a path holds a filler before its actions", () => {
    stubWidth(1280);
    zh(
      <PageHeader
        path={two}
        title="Device"
        titleHidden
        actions={[{ label: "重启", variant: "default", onSelect: () => {} }]}
      />,
    );
    const row = document.querySelector('[data-part="page-header-titleless"]') as HTMLElement;
    expect(row.querySelector('[data-part="path"]')).toBeNull();
    const fill = row.querySelector(":scope > .cb-drag-fill") as HTMLElement;
    expect(fill).toBeTruthy();
    expect(fill.nextElementSibling?.getAttribute("data-part")).toBe("page-header-actions");
  });
});

describe("the head's fillers on compact (layered shell spec §3, compact unchanged)", () => {
  it("below 600 they take no room, so the title keeps the row's width", () => {
    const rule = parseCss(css("shell.css")).find(
      (r) =>
        r.at === "not all and (min-width: 600px)" &&
        r.selector.includes(".cb-pageheader-row > .cb-drag-fill"),
    );
    expect(rule?.selector).toContain(".cb-pageheader-titleless > .cb-drag-fill");
    expect(rule?.decls.flex).toBe("0 0 0");
  });

  it("a hydrated compact titleless head without a path draws no filler", () => {
    stubWidth(390);
    zh(
      <PageHeader
        path={[{ label: "acme", href: "/" }, { label: "device" }]}
        title="Device"
        titleHidden
        actions={[{ label: "重启", variant: "default", onSelect: () => {} }]}
      />,
    );
    const row = document.querySelector('[data-part="page-header-titleless"]') as HTMLElement;
    expect(row.querySelector(":scope > .cb-drag-fill")).toBeNull();
  });
});

it("keeps the summary open on held Escape and blocks repeated Enter", () => {
  zh(<PageHeader path={[]} title="Summary" description={"one\ntwo"} />);
  const toggle = screen.getByRole("button", { name: /one/ });
  fireEvent.click(toggle);
  fireEvent.keyDown(toggle, { key: "Escape", repeat: true });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(fireEvent.keyDown(toggle, { key: "Enter", repeat: true })).toBe(false);
  fireEvent.keyDown(toggle, { key: "Escape" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});
