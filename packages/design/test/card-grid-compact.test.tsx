import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CardGrid, ObjectCard, type ObjectCardProps } from "../src/index";
import { css, parseCss } from "./css-rules";
import { renderAtClass } from "./width";

// Compact cards retain visible actions and share one sheet for long press and context menus.

/** The ActionSheets mounted right now (the real sheet, counted). */
const sheets = vi.hoisted(() => ({ live: 0 }));
vi.mock("../src/overlays/action-sheet", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/overlays/action-sheet")>();
  function Counted(props: Parameters<typeof real.ActionSheet>[0]) {
    useEffect(() => {
      sheets.live += 1;
      return () => {
        sheets.live -= 1;
      };
    }, []);
    return real.ActionSheet(props);
  }
  return { ...real, ActionSheet: Counted };
});

const real = window.matchMedia;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.matchMedia = real;
});

const card = (
  over: Partial<Extract<ObjectCardProps, { title: string }>> = {},
): ObjectCardProps => ({
  avatar: { kind: "preset", id: "capybara" },
  title: "研究助手",
  href: "/agents/a",
  description: "帮你检索资料、整理笔记，并按需生成摘要。",
  meta: ["grant", "仅自己"],
  primary: { label: "开始会话", onSelect: () => {} },
  menu: [
    { label: "设置", href: "/agents/a/settings" },
    { label: "运行记录", href: "/agents/a/runs" },
  ],
  ...over,
});

type Loaded = Extract<ObjectCardProps, { title: string }>;

/** A card without the named props (exactOptionalPropertyTypes: left out, never `undefined`). */
function without(c: ObjectCardProps, ...keys: (keyof Loaded)[]): ObjectCardProps {
  const out = { ...(c as Loaded) };
  for (const k of keys) delete out[k];
  return out;
}

function grid(cards: ObjectCardProps[]) {
  return (
    <CardGrid label="智能体">
      {cards.map((c, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed test cards
        <ObjectCard key={i} {...c} />
      ))}
    </CardGrid>
  );
}

const NAMES = ["研究助手", "周报助手", "客服助手"];
const three = () => grid(NAMES.map((n, i) => card({ title: n, href: `/a/${i}` })));

const row = (name: string) =>
  screen.getByRole("link", { name }).closest('[data-part="object-card"]') as HTMLElement;
const sheet = () => document.querySelector<HTMLElement>('[data-part="action-sheet"]');
const sheetItems = () =>
  [...document.querySelectorAll<HTMLElement>('[data-part="action-sheet-item"]')].map((e) =>
    e.textContent?.trim(),
  );

/** A touch pointer event (jsdom has no PointerEvent: a MouseEvent carrying pointerType). */
const touch = (type: string, el: Element, x = 10, y = 10) =>
  fireEvent(
    el,
    Object.assign(
      new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }),
      {
        pointerType: "touch",
      },
    ),
  );

/** Dispatches a cancelable event and reports whether something prevented its default. */
const prevented = (el: Element, type: "click" | "contextmenu") => {
  const e = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: type === "click" ? 0 : 2,
  });
  act(() => {
    el.dispatchEvent(e);
  });
  return e.defaultPrevented;
};

describe("CardGrid at 390", () => {
  it("keeps both actions next to the card link", () => {
    const { container } = renderAtClass(390, three());
    for (const item of screen.getAllByRole("listitem")) {
      expect(within(item).getByRole("button", { name: "开始会话" })).toBeTruthy();
      expect(within(item).getByRole("button", { name: "更多操作" })).toBeTruthy();
    }
    expect(screen.getAllByRole("link")).toHaveLength(3);
    expect(container.querySelector('[data-class-form="wide"]')).toBeNull();
    // the row's one link keeps the name as its accessible name
    expect(screen.getByRole("link", { name: "研究助手" }).getAttribute("href")).toBe("/a/0");
  });

  it("keeps the web card without a disclosure chevron", () => {
    renderAtClass(390, grid([card(), without(card({ title: "只读助手" }), "href")]));
    const chevron = row("研究助手").querySelector('[data-part="object-card-chevron"]');
    expect(chevron).toBeNull();
    const items = screen.getAllByRole("listitem");
    expect(items[1]?.querySelector('[data-part="object-card-chevron"]')).toBeNull();
  });

  it("a card without href keeps its one button and opens no sheet", () => {
    renderAtClass(390, grid([without(card(), "href", "menu")]));
    const item = screen.getByRole("listitem");
    expect(within(item).getByRole("button", { name: "开始会话" })).toBeTruthy();
    expect(prevented(item, "contextmenu")).toBe(false);
    expect(sheet()).toBeNull();
  });

  it("offers the same menu by button and long press without href", () => {
    renderAtClass(390, grid([without(card(), "href")]));
    const item = screen.getByRole("listitem");
    expect(within(item).getByRole("button", { name: "开始会话" })).toBeTruthy();
    expect(within(item).getByRole("button", { name: "更多操作" })).toBeTruthy();
    expect(prevented(item, "contextmenu")).toBe(true);
    expect(within(sheet() as HTMLElement).getByRole("heading").textContent).toBe("研究助手");
    expect(sheetItems()).toEqual(["设置", "运行记录"]);
  });

  it("a card without href or primary keeps its lone item as the button and opens no sheet", () => {
    renderAtClass(
      390,
      grid([
        without(card({ menu: [{ label: "查看", href: "/agents/a/view" }] }), "href", "primary"),
      ]),
    );
    const item = screen.getByRole("listitem");
    expect(within(item).getByRole("link", { name: "查看" })).toBeTruthy();
    expect(prevented(item, "contextmenu")).toBe(false);
    expect(sheet()).toBeNull();
  });

  it("while the primary runs, every sheet item waits, a link item as a disabled row", () => {
    renderAtClass(
      390,
      grid([
        card({
          primary: { label: "开始会话", onSelect: () => {}, loading: true },
          menu: [
            { label: "设置", href: "/agents/a/settings" },
            { label: "删除", danger: true, onSelect: () => {} },
          ],
        }),
      ]),
    );
    expect(prevented(screen.getByRole("link", { name: "研究助手" }), "contextmenu")).toBe(true);
    const rows = [
      ...document.querySelectorAll<HTMLButtonElement>('[data-part="action-sheet-item"]'),
    ];
    expect(rows.map((r) => r.textContent?.trim())).toEqual(["开始会话", "设置", "删除"]);
    expect(within(sheet() as HTMLElement).queryByRole("link")).toBeNull();
    for (const r of rows) expect(r.disabled).toBe(true);
  });

  it("contextmenu opens the sheet with 开始会话 then the menu items", () => {
    renderAtClass(390, three());
    const link = screen.getByRole("link", { name: "研究助手" });
    expect(prevented(link, "contextmenu")).toBe(true);
    const s = sheet() as HTMLElement;
    expect(s).not.toBeNull();
    expect(within(s).getByRole("heading").textContent).toBe("研究助手");
    expect(sheetItems()).toEqual(["开始会话", "设置", "运行记录"]);
  });

  it("a tap on More opens only its menu when WebKit releases outside the card", () => {
    vi.useFakeTimers();
    renderAtClass(390, grid([card()]));
    const more = screen.getByRole("button", { name: "更多操作" });
    touch("pointerdown", more.querySelector("svg") ?? more);
    expect(screen.getByRole("menu")).toBeTruthy();
    touch("pointerup", document.documentElement);
    act(() => vi.advanceTimersByTime(500));
    expect(sheet()).toBeNull();
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("long press opens the same sheet, and its release does not navigate", () => {
    vi.useFakeTimers();
    renderAtClass(390, three());
    const link = screen.getByRole("link", { name: "周报助手" });
    touch("pointerdown", link);
    act(() => vi.advanceTimersByTime(499));
    expect(sheet()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(within(sheet() as HTMLElement).getByRole("heading").textContent).toBe("周报助手");
    expect(sheetItems()).toEqual(["开始会话", "设置", "运行记录"]);
    touch("pointerup", link);
    expect(prevented(link, "click")).toBe(true);
  });

  it("a scroll gesture does not open the sheet", () => {
    vi.useFakeTimers();
    renderAtClass(390, three());
    const link = screen.getByRole("link", { name: "研究助手" });
    touch("pointerdown", link, 10, 10);
    touch("pointermove", link, 10, 30);
    act(() => vi.advanceTimersByTime(600));
    touch("pointerup", link);
    expect(sheet()).toBeNull();
  });

  it("a fast tap right after hydration opens the item", () => {
    vi.useFakeTimers();
    renderAtClass(390, three());
    const link = screen.getByRole("link", { name: "研究助手" });
    touch("pointerdown", link);
    touch("pointerup", link);
    expect(prevented(link, "click")).toBe(false);
    expect(sheet()).toBeNull();
  });

  it("a card without primary or menu opens no sheet", () => {
    renderAtClass(390, grid([without(card(), "primary", "menu")]));
    const link = screen.getByRole("link", { name: "研究助手" });
    expect(prevented(link, "contextmenu")).toBe(false);
    expect(sheet()).toBeNull();
  });

  it("loading keeps the skeleton cards as items of the grid's one list (the row look is CSS)", () => {
    renderAtClass(390, <CardGrid label="智能体" loading={3} />);
    const list = screen.getByRole("list", { name: "智能体" });
    expect(list.className).toBe("cb-card-grid");
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    for (const item of items) expect(item.getAttribute("data-skeleton")).toBe("true");
  });
});

describe("CardGrid at 1440", () => {
  it("at 1440 the card keeps its buttons and no contextmenu handling", () => {
    renderAtClass(1440, grid([card()]));
    const item = screen.getByRole("listitem");
    expect(within(item).getByRole("button", { name: "开始会话" })).toBeTruthy();
    expect(within(item).getByRole("button", { name: "更多操作" })).toBeTruthy();
    expect(item.querySelector('[data-part="object-card-chevron"]')).toBeNull();
    expect(prevented(screen.getByRole("link", { name: "研究助手" }), "contextmenu")).toBe(false);
    expect(sheet()).toBeNull();
  });

  it("roving focus still works at 1440", () => {
    renderAtClass(1440, three());
    const first = screen.getByRole("link", { name: "研究助手" });
    const second = screen.getByRole("link", { name: "周报助手" });
    expect(first.tabIndex).toBe(0);
    expect(second.tabIndex).toBe(-1);
    act(() => first.focus());
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "客服助手" }));
  });
});

describe("compact CSS (below 600)", () => {
  const rules = parseCss(css("card-grid.css"));
  const at = (selector: string, query: string | null = "not all and (min-width: 600px)") =>
    Object.assign(
      {},
      ...rules
        .filter((r) => r.at === query && r.selector.split(", ").includes(selector))
        .map((r) => r.decls),
    );

  it("keeps independent surfaces and a single column", () => {
    expect(at(".cb-card-grid")["grid-template-columns"]).toBe("1fr");
    expect(at(".cb-card-grid", null).gap).toBe("var(--cb-space-3)");
    expect(at(".cb-card-grid").gap).toBeUndefined();
    expect(at(".cb-object-card", null)).toMatchObject({
      border: "1px solid var(--cb-line-card)",
      background: "var(--cb-panel)",
      "border-radius": "var(--cb-radius-md)",
    });
    expect(at(".cb-object-card").padding).toBe("var(--cb-space-3)");
  });
  it("lets actions wrap independently of long metadata", () => {
    expect(at(".cb-object-card-foot")).toMatchObject({
      "border-top": "1px solid var(--cb-line-soft)",
      "flex-wrap": "wrap",
    });
    expect(at(".cb-object-card-meta")["max-width"]).toBe("100%");
  });
});

describe("CardGrid's one action sheet", () => {
  it("a compact grid mounts one sheet for all its cards", () => {
    renderAtClass(390, three());
    expect(sheets.live).toBe(1);
  });

  it("the sheet shows the chosen card, then another card's after a close", () => {
    renderAtClass(390, three());
    prevented(row("周报助手"), "contextmenu");
    expect(within(sheet() as HTMLElement).getByRole("heading").textContent).toBe("周报助手");
    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    });
    prevented(row("客服助手"), "contextmenu");
    expect(within(sheet() as HTMLElement).getByRole("heading").textContent).toBe("客服助手");
    expect(sheets.live).toBe(1);
  });

  it("an open sheet stays mounted when the window leaves compact", () => {
    const { resize } = renderAtClass(390, three());
    prevented(row("研究助手"), "contextmenu");
    expect(sheetItems()).toEqual(["开始会话", "设置", "运行记录"]);
    resize(1440);
    expect(sheetItems()).toEqual(["开始会话", "设置", "运行记录"]);
  });

  it("a wide grid mounts no sheet", () => {
    renderAtClass(1440, three());
    expect(sheets.live).toBe(0);
  });
});

describe("DataTable grouped rows", () => {
  const root = Object.assign(
    {},
    ...parseCss(css("base.css"))
      .filter((r) => r.at === null && r.selector === ":root")
      .map((r) => r.decls),
  );
  const table = parseCss(css("table.css"));
  const tableRule = (selector: string) =>
    Object.assign({}, ...table.filter((r) => r.selector === selector).map((r) => r.decls));

  it("the shared values: line-soft frame, space.4 sides, hairline inset space.4 + 40 + space.3", () => {
    expect(root["--cb-grouped-line"]).toBe("1px solid var(--cb-line-soft)");
    expect(root["--cb-grouped-pad"]).toBe("var(--cb-space-3) var(--cb-space-4)");
    expect(root["--cb-grouped-lead"]).toBe("40px");
    expect(root["--cb-grouped-row-lead"]).toBe(
      "calc(var(--cb-grouped-lead) + 2 * var(--cb-space-3))",
    );
    expect(root["--cb-grouped-inset"]).toBe("var(--cb-space-4)");
    expect(root["--cb-grouped-inset-lead"]).toBe(
      "calc(var(--cb-space-4) + var(--cb-grouped-lead) + var(--cb-space-3))",
    );
  });

  it("DataTable's grouped rows take the same values", () => {
    expect(
      tableRule('.cb-table[data-framed="true"][data-compact-map="true"] > .cb-table-box').border,
    ).toBe("var(--cb-grouped-line)");
    expect(tableRule(".cb-table-compact-row").padding).toBe("var(--cb-grouped-pad)");
    expect(tableRule('.cb-table-compact-row[data-lead="true"]')["min-height"]).toBe(
      "var(--cb-grouped-row-lead)",
    );
    expect(tableRule(".cb-table-compact-row + .cb-table-compact-row::before").left).toBe(
      "var(--cb-grouped-inset)",
    );
    expect(tableRule('.cb-table-compact-row[data-lead="true"]::before').left).toBe(
      "var(--cb-grouped-inset-lead)",
    );
    expect(tableRule(".cb-table-compact-lead").width).toBe("var(--cb-grouped-lead)");
  });
});
