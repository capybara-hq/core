import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ComposerBox,
  ComposerMenu,
  type ComposerMenuProps,
  type ConvMenuEntry,
  DesignProvider,
  filterMenuEntries,
  MENU_FILTER_THRESHOLD,
  menuPlacement,
  Picker,
  type PickerProps,
  QuickActions,
  useComposerMenu,
} from "../src/index";
import { SIZES } from "../src/tokens";
import { css, parseCss } from "./css-rules";

/**
 * The composer toolbar menus (spec §6.16.3) prefer the space above their trigger and cap the
 * height to the available room. Long menus have a filter and scroll the checked item into view.
 */
const CAP = SIZES.layout["menu-max-height"];

describe("menuPlacement", () => {
  it("opens below when the menu fits there, up to the cap", () => {
    expect(
      menuPlacement({
        triggerTop: 100,
        triggerBottom: 132,
        viewportHeight: 900,
        contentHeight: 3200,
      }),
    ).toEqual({ side: "bottom", maxHeight: CAP });
    // a short menu that fits below stays below even near the bottom
    expect(
      menuPlacement({
        triggerTop: 700,
        triggerBottom: 732,
        viewportHeight: 900,
        contentHeight: 120,
      }),
    ).toEqual({ side: "bottom", maxHeight: 900 - 732 - 4 - 8 });
  });

  it("flips above when the room below is short and above fits (the conversation page)", () => {
    expect(
      menuPlacement({
        triggerTop: 700,
        triggerBottom: 732,
        viewportHeight: 768,
        contentHeight: 3200,
      }),
    ).toEqual({ side: "top", maxHeight: CAP });
  });

  it.each([
    ["both sides fit", 220, 500, 140, "top", 208],
    ["only below fits", 30, 500, 140, "bottom", CAP],
    ["neither fits and above has more room", 260, 440, 3200, "top", 248],
    ["neither fits and below has more room", 140, 440, 3200, "bottom", 256],
    ["neither fits and both sides have equal room", 184, 400, 3200, "top", 172],
  ] as const)(
    "places an above-first menu when %s",
    (_case, triggerTop, viewportHeight, contentHeight, side, maxHeight) => {
      expect(
        menuPlacement({
          triggerTop,
          triggerBottom: triggerTop + 32,
          viewportHeight,
          contentHeight,
          prefer: "top",
        }),
      ).toEqual({ side, maxHeight });
    },
  );

  it("when neither side fits, opens on the side with more room, capped to it", () => {
    expect(
      menuPlacement({
        triggerTop: 180,
        triggerBottom: 212,
        viewportHeight: 400,
        contentHeight: 3200,
      }),
    ).toEqual({ side: "bottom", maxHeight: 400 - 212 - 12 });
    expect(
      menuPlacement({
        triggerTop: 250,
        triggerBottom: 282,
        viewportHeight: 400,
        contentHeight: 3200,
      }),
    ).toEqual({ side: "top", maxHeight: 250 - 12 });
    // never negative
    expect(
      menuPlacement({ triggerTop: 4, triggerBottom: 36, viewportHeight: 40, contentHeight: 300 })
        .maxHeight,
    ).toBe(0);
  });
});

describe("filterMenuEntries", () => {
  const entries: ConvMenuEntry[] = [
    { kind: "label", label: "Anthropic" },
    { kind: "item", id: "a1", label: "opus 5.5", onSelect: () => {} },
    { kind: "item", id: "a2", label: "sonnet 5", onSelect: () => {} },
    { kind: "separator" },
    { kind: "label", label: "OpenAI" },
    { kind: "item", id: "o1", label: "gpt-6", onSelect: () => {} },
    { kind: "note", text: "从下一条消息起生效" },
  ];
  it("keeps the matches under their group labels, and the notes", () => {
    expect(filterMenuEntries(entries, "SON").map((e) => e.kind)).toEqual(["label", "item", "note"]);
    expect(filterMenuEntries(entries, "  ")).toBe(entries);
    expect(filterMenuEntries(entries, "zzz").map((e) => e.kind)).toEqual(["note"]);
  });
});

// ── The components, with 100 entries ─────────────────────────────────────────────────────────

const wrap = (ui: ReactElement) => render(<DesignProvider locale="zh">{ui}</DesignProvider>);

function models(onPick = vi.fn(), checked = "p2/model-80", perGroup = 50): PickerProps {
  return {
    label: "切换模型",
    value: "model-80",
    groups: ["p1", "p2"].map((p, gi) => ({
      label: p === "p1" ? "Provider One" : "Provider Two",
      items: Array.from({ length: perGroup }, (_, i) => {
        const n = gi * perGroup + i + 1;
        return {
          id: `${p}/model-${n}`,
          label: `model-${n}`,
          checked: `${p}/model-${n}` === checked,
        };
      }),
    })),
    note: "从下一条消息起生效",
    onPick,
  };
}

let rect = { top: 100, bottom: 132 };
const proto = HTMLElement.prototype;
const PROPS = ["scrollHeight", "offsetTop", "offsetHeight", "clientHeight", "scrollTop"] as const;
const original = {
  rect: proto.getBoundingClientRect,
  props: Object.fromEntries(
    PROPS.map((k) => [
      k,
      Object.getOwnPropertyDescriptor(Element.prototype, k) ??
        Object.getOwnPropertyDescriptor(proto, k),
    ]),
  ),
};
/** What the menu set as the list's scrollTop. */
const scrolledTo = vi.fn();

/** A viewport `height` px high: jsdom has none, floating-ui (Radix) reads it from <html>. */
function viewport(height: number) {
  vi.stubGlobal("innerHeight", height);
  Object.defineProperty(document.documentElement, "clientHeight", {
    configurable: true,
    value: height,
  });
  Object.defineProperty(document.documentElement, "clientWidth", {
    configurable: true,
    value: 1024,
  });
}

beforeEach(() => {
  rect = { top: 100, bottom: 132 };
  viewport(900);
  // the trigger's box; a list 100 rows (3200 px) long showing 300 px; the checked row at 2560
  proto.getBoundingClientRect = function (this: HTMLElement) {
    return {
      top: rect.top,
      bottom: rect.bottom,
      left: 0,
      right: 100,
      width: 100,
      height: rect.bottom - rect.top,
      x: 0,
      y: rect.top,
      toJSON: () => ({}),
    } as DOMRect;
  };
  const isList = (el: HTMLElement) => el.classList.contains("cb-cmenu-list");
  Object.defineProperty(proto, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isList(this) ? 3200 : 0;
    },
  });
  Object.defineProperty(proto, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isList(this) ? 300 : 0;
    },
  });
  Object.defineProperty(proto, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute("data-part") === "menu-item" ? 32 : 0;
    },
  });
  Object.defineProperty(proto, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute("aria-checked") === "true" ? 2560 : 0;
    },
  });
  scrolledTo.mockReset();
  Object.defineProperty(proto, "scrollTop", {
    configurable: true,
    get: () => 0,
    set(this: HTMLElement, v: number) {
      if (isList(this)) scrolledTo(v);
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  proto.getBoundingClientRect = original.rect;
  for (const k of PROPS) {
    const d = original.props[k];
    if (d) Object.defineProperty(proto, k, d);
    else delete (proto as unknown as Record<string, unknown>)[k];
  }
  delete (document.documentElement as unknown as Record<string, unknown>).clientHeight;
  delete (document.documentElement as unknown as Record<string, unknown>).clientWidth;
});

// Radix names the menu by its trigger (aria-labelledby)
const menu = () => screen.getByRole("menu", { name: "切换模型: model-80" });
/** The room Radix measured on the menu's side (what the CSS cap reads, live). */
const room = (m: HTMLElement) =>
  (m.parentElement as HTMLElement).style.getPropertyValue("--radix-popper-available-height");

describe("the composer's permission picker", () => {
  function Harness({ readOnlyDisabled = false }: { readOnlyDisabled?: boolean }) {
    const [profile, setProfile] = useState("approveForMe");
    const choices = [
      { id: "readOnly", label: "Read only" },
      { id: "approveForMe", label: "Approve for me" },
      { id: "fullAccess", label: "Full access" },
    ];
    return (
      <ComposerBox
        segments={[]}
        onSubmit={() => {}}
        onChange={() => {}}
        placeholder="Message"
        onAttach={() => {}}
        pickers={{
          device: { label: "Device", value: "Laptop", groups: [], onPick: () => {} },
          permission: {
            label: "Permissions",
            value: choices.find((choice) => choice.id === profile)?.label ?? "",
            groups: [
              {
                items: choices.map((choice) => ({
                  ...choice,
                  checked: profile === choice.id,
                  ...(readOnlyDisabled && choice.id === "readOnly"
                    ? { disabled: true, tag: "This device cannot enforce read-only access" }
                    : {}),
                })),
              },
            ],
            onPick: setProfile,
          },
          model: { label: "Model", value: "gpt-6", groups: [], onPick: () => {} },
          effort: { label: "Effort", value: "High", groups: [], onPick: () => {} },
        }}
        send={{ mode: "send", onClick: () => {} }}
      />
    );
  }

  it("places permissions after the model", () => {
    wrap(<Harness />);
    const pickers = document.querySelectorAll('.cb-composer-pickers [data-part="picker"]');
    expect([...pickers].map((button) => button.getAttribute("aria-label"))).toEqual([
      "Device: Laptop",
      "Model: gpt-6 High",
      "Permissions: Approve for me",
    ]);
  });

  // one profile per case: each opens the menu twice, which is slow in jsdom under load
  it.each(["Read only", "Full access", "Approve for me"])(
    "selects %s with the same neutral presentation as every profile",
    async (label) => {
      const user = userEvent.setup();
      wrap(<Harness />);
      const pickers = document.querySelector('[data-part="composer-permission"]') as HTMLElement;
      await user.click(within(pickers).getByRole("button", { name: /^Permissions:/ }));
      const menu = screen.getByRole("menu");
      const items = within(menu).getAllByRole("menuitemradio");
      expect(items.map((item) => item.className)).toEqual([
        "cb-cmenu-item",
        "cb-cmenu-item",
        "cb-cmenu-item",
      ]);
      for (const item of items) {
        expect(item.getAttribute("data-tone")).toBeNull();
        expect(item.getAttribute("style")).toBeNull();
        expect(item.querySelector(".cb-badge, [data-tone]")).toBeNull();
      }
      await user.click(within(menu).getByRole("menuitemradio", { name: label }));
      expect(screen.queryByRole("menu")).toBeNull();
      await user.click(within(pickers).getByRole("button", { name: `Permissions: ${label}` }));
      const selected = within(screen.getByRole("menu")).getByRole("menuitemradio", { name: label });
      expect(selected.getAttribute("aria-checked")).toBe("true");
      expect(selected.querySelector('[data-icon="check"]')).not.toBeNull();
      expect(screen.getByRole("menu").querySelectorAll('[data-icon="check"]')).toHaveLength(1);
      await user.keyboard("{Escape}");
    },
  );

  it("shows an unsupported capability reason and keeps its profile unselectable", async () => {
    const user = userEvent.setup();
    wrap(<Harness readOnlyDisabled />);
    await user.click(screen.getByRole("button", { name: "Permissions: Approve for me" }));
    const item = screen.getByRole("menuitemradio", {
      name: /^Read only/,
    });
    expect(within(item).getByText("This device cannot enforce read-only access")).toBeTruthy();
    expect(item.getAttribute("aria-disabled")).toBe("true");
    await user.click(item);
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(
      screen.getByRole("menuitemradio", { name: "Approve for me" }).getAttribute("aria-checked"),
    ).toBe("true");
  });
});

describe("picker rows with an icon and a description (permission profiles)", () => {
  const ROWS = [
    {
      id: "request",
      label: "Request approval",
      icon: "hand",
      description: "Asks you outside the project.",
    },
    {
      id: "approve",
      label: "Approve for me",
      icon: "shield-check",
      description: "Extra access goes to review.",
    },
    {
      id: "full",
      label: "Full access",
      icon: "lock-open",
      description: "Uses the device's granted access.",
    },
  ] as const;
  function Rows({
    fullDisabled = false,
    onAction,
  }: {
    fullDisabled?: boolean;
    onAction?: () => void;
  }) {
    const [picked, setPicked] = useState("approve");
    return (
      <Picker
        label="Permissions"
        value={ROWS.find((r) => r.id === picked)?.label ?? ""}
        groups={[
          {
            items: ROWS.map((r) => ({
              ...r,
              checked: r.id === picked,
              ...(fullDisabled && r.id === "full"
                ? { disabled: true, tag: "Choose a device first" }
                : {}),
            })),
          },
        ]}
        note="If a review model is unavailable or uncertain, you will be asked."
        {...(onAction
          ? {
              action: {
                label: "Set up the review model",
                icon: "settings" as const,
                onSelect: onAction,
              },
            }
          : {})}
        onPick={setPicked}
      />
    );
  }

  it("permission rows expose descriptions and disabled reasons by keyboard", async () => {
    const user = userEvent.setup();
    wrap(<Rows fullDisabled />);
    screen.getByRole("button", { name: "Permissions: Approve for me" }).focus();
    await user.keyboard("{Enter}");
    const m = screen.getByRole("menu");
    const items = within(m).getAllByRole("menuitemradio");
    // the name is the label (and a disabled row's reason), the explanation its description
    expect(items.map((i) => i.textContent)).toEqual([
      "Request approvalAsks you outside the project.",
      "Approve for meExtra access goes to review.",
      "Full accessChoose a device firstUses the device's granted access.",
    ]);
    expect(within(m).getByRole("menuitemradio", { name: "Request approval" })).toBe(items[0]);
    expect(
      within(m).getByRole("menuitemradio", { name: "Full access Choose a device first" }),
    ).toBe(items[2]);
    for (const [i, r] of ROWS.entries()) {
      const item = items[i] as HTMLElement;
      const desc = document.getElementById(item.getAttribute("aria-describedby") ?? "");
      expect(desc?.textContent).toBe(r.description);
      expect(item.querySelector(`[data-icon="${r.icon}"]`)?.getAttribute("width")).toBe("20");
      if (r.id === "approve") {
        expect(item.querySelector('[data-icon="check"]')?.getAttribute("width")).toBe("16");
      }
      expect(item.getAttribute("data-described")).toBe("true");
    }
    expect(items[2]?.getAttribute("aria-disabled")).toBe("true");
    // the arrows skip the disabled row; Enter picks, the menu closes with the new value
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(items[0]);
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("button", { name: "Permissions: Request approval" })).toBeTruthy();
  });

  it("all profile icons use identical neutral color", async () => {
    const user = userEvent.setup();
    wrap(<Rows />);
    await user.click(screen.getByRole("button", { name: "Permissions: Approve for me" }));
    const items = within(screen.getByRole("menu")).getAllByRole("menuitemradio");
    const looks = items.map((i) => ({
      cls: i.className,
      tone: i.getAttribute("data-tone"),
      style: i.getAttribute("style"),
      icon: i.querySelector(".cb-icon")?.getAttribute("class"),
      badge: i.querySelector(".cb-badge, [data-tone]"),
    }));
    expect(new Set(looks.map((l) => JSON.stringify(l))).size).toBe(1);
    expect(looks[0]).toMatchObject({ tone: null, style: null, badge: null });
    // jsdom proves the structure only; the CSS gives every described row's icon and text one color
    const css = readFileSync(resolve(__dirname, "../src/styles/conversation-page.css"), "utf8");
    expect(css).toMatch(/\.cb-cmenu-desc \{[^}]*color: var\(--cb-muted\)/);
    expect(css).not.toMatch(/cb-cmenu-item\[data-described[^{]*\{[^}]*(warn|fail|accent)/);
  });

  it("uses the standard menu and selection colors for described rows", () => {
    const rules = parseCss(css("conversation-page.css"));
    const index = (selector: string) =>
      rules.findIndex((r) => r.at === null && r.selector.split(", ").includes(selector));
    const rule = (selector: string) => rules[index(selector)];
    expect(rule(".cb-cmenu")?.decls.background).toBe("var(--cb-raised)");
    expect(
      rules.filter((r) => r.selector.includes("data-described") && r.decls.background),
    ).toEqual([]);
    const highlighted = ".cb-cmenu-item[data-highlighted]";
    const checked = '.cb-cmenu-item[aria-checked="true"]';
    expect(rule(highlighted)?.decls.background).toBe("var(--cb-hover)");
    expect(rule(checked)?.decls.background).toBe("var(--cb-selected)");
    expect(index(checked)).toBeGreaterThan(index(highlighted));
    expect(rule(".cb-cmenu-segment-row")?.decls.background).toBe("var(--cb-selected)");
    expect(rule('.cb-cmenu-segment[aria-checked="true"]')?.decls).toMatchObject({
      background: "var(--cb-raised)",
      "box-shadow": "var(--cb-shadow-1)",
    });
  });

  it("offers the picker's action as a plain item after the rows", async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    wrap(<Rows onAction={onAction} />);
    await user.click(screen.getByRole("button", { name: "Permissions: Approve for me" }));
    const action = screen.getByRole("menuitem", { name: "Set up the review model" });
    expect(action.getAttribute("aria-checked")).toBeNull();
    await user.click(action);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("button", { name: "Permissions: Approve for me" })).toBeTruthy();
  });
});

describe("an anchored picker menu with 100 models", () => {
  it("falls back below and keeps the checked model and note in view", async () => {
    const user = userEvent.setup();
    wrap(<Picker {...models()} />);
    await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
    const m = menu();
    expect(m.getAttribute("data-anchored")).toBe("true");
    await vi.waitFor(() => expect(m.getAttribute("data-side")).toBe("bottom"));
    // no fixed height of its own: CSS takes min(token, Radix's room), so it follows a resize
    expect(m.style.maxHeight).toBe("");
    expect(m.style.getPropertyValue("--radix-dropdown-menu-content-available-height")).toBe(
      "var(--radix-popper-available-height)",
    );
    await vi.waitFor(() => expect(room(m)).toBe(`${900 - 132 - 4 - 8}px`));
    // the checked model (at 2560, 32 high) is brought to the list's view (300 high)
    expect(scrolledTo).toHaveBeenCalledWith(2560 + 32 - 300);
    // the list scrolls; the note stays outside it, visible
    const list = m.querySelector('[data-part="menu-list"]') as HTMLElement;
    expect(within(list).getAllByRole("menuitemradio")).toHaveLength(100);
    const note = m.querySelector('[data-part="menu-note"]') as HTMLElement;
    expect(list.contains(note)).toBe(false);
    // long labels: the whole label is the tooltip
    expect(within(list).getAllByRole("menuitemradio")[0]?.getAttribute("title")).toBe("model-1");
  });

  it("the CSS cap is min(layout.menu-max-height, Radix's available height)", () => {
    const css = readFileSync(
      resolve(import.meta.dirname, "../src/styles/conversation-page.css"),
      "utf8",
    );
    const at = css.indexOf('.cb-cmenu[data-anchored="true"] {');
    const rule = css.slice(at, css.indexOf("}", at)).replace(/\s+/g, " ");
    expect(rule).toContain(
      "max-height: min( var(--cb-layout-menu-max-height), var(--radix-dropdown-menu-content-available-height, var(--cb-layout-menu-max-height)) );",
    );
  });

  it("flips above when the trigger sits near the bottom (the conversation page)", async () => {
    rect = { top: 700, bottom: 732 };
    viewport(768);
    const user = userEvent.setup();
    wrap(<Picker {...models()} />);
    await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
    await vi.waitFor(() => expect(menu().getAttribute("data-side")).toBe("top"));
    await vi.waitFor(() => expect(room(menu())).toBe(`${700 - 4 - 8}px`));
  });

  it("when neither side fits, the side with more room, capped to it", async () => {
    rect = { top: 180, bottom: 212 };
    viewport(400);
    const user = userEvent.setup();
    wrap(<Picker {...models()} />);
    await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
    await vi.waitFor(() => expect(menu().getAttribute("data-side")).toBe("bottom"));
    await vi.waitFor(() => expect(room(menu())).toBe(`${400 - 212 - 4 - 8}px`));
  });

  it(`ten items or fewer: no filter (the threshold is ${MENU_FILTER_THRESHOLD})`, async () => {
    const user = userEvent.setup();
    const few = models();
    few.groups = [{ items: (few.groups[0]?.items ?? []).slice(0, MENU_FILTER_THRESHOLD) }];
    wrap(<Picker {...few} />);
    await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
    expect(within(menu()).queryByRole("textbox")).toBeNull();
    expect(within(menu()).getAllByRole("menuitemradio")).toHaveLength(MENU_FILTER_THRESHOLD);
  });
});

/**
 * The filter of a long picker menu. 24 models are enough (the filter shows above
 * MENU_FILTER_THRESHOLD items): every keystroke re-renders the list, and 100 Radix items per
 * keystroke outlast the test timeout in jsdom under load.
 */
describe("the filter of a long picker menu", () => {
  const filterable = (onPick = vi.fn()) => models(onPick, undefined, 12);

  it("has a filter: focus starts there, typing narrows (group labels stay), ↓ moves into the matches", async () => {
    const user = userEvent.setup();
    wrap(<Picker {...filterable()} />);
    await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
    const filter = await screen.findByRole("textbox", { name: "筛选" });
    await vi.waitFor(() => expect(document.activeElement).toBe(filter));
    // the field drives the list and is described by the live count
    const list = menu().querySelector('[data-part="menu-list"]') as HTMLElement;
    expect(filter.getAttribute("aria-controls")).toBe(list.id);
    const count = document.getElementById(filter.getAttribute("aria-describedby") ?? "");
    expect(count?.getAttribute("role")).toBe("status");
    await user.keyboard("model-1");
    const items = () =>
      within(menu())
        .getAllByRole("menuitemradio")
        .map((i) => i.textContent);
    // model-1 and model-10…12 in the first group, model-13…19 in the second
    expect(items()).toEqual([
      "model-1",
      ...Array.from({ length: 10 }, (_, i) => `model-${10 + i}`),
    ]);
    expect(count?.textContent).toBe("11 项匹配");
    const labels = [...menu().querySelectorAll('[data-part="menu-label"]')].map(
      (l) => l.textContent,
    );
    expect(labels).toEqual(["Provider One", "Provider Two"]);
    // ↓ goes to the first match
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toContain("model-1");
  });

  it("a filter query that matches nothing says so", async () => {
    const user = userEvent.setup();
    wrap(<Picker {...filterable()} />);
    await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
    const filter = await screen.findByRole("textbox", { name: "筛选" });
    await vi.waitFor(() => expect(document.activeElement).toBe(filter));
    const count = document.getElementById(filter.getAttribute("aria-describedby") ?? "");
    await user.keyboard("zzz");
    expect(within(menu()).queryAllByRole("menuitemradio")).toHaveLength(0);
    expect(within(menu()).getAllByText("没有匹配项").length).toBeGreaterThan(0);
    expect(count?.textContent).toBe("没有匹配项");
  });

  it("Enter in the filter picks the first match and closes", async () => {
    const onPick = vi.fn();
    const user = userEvent.setup();
    wrap(<Picker {...filterable(onPick)} />);
    await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
    const filter = await screen.findByRole("textbox", { name: "筛选" });
    await vi.waitFor(() => expect(document.activeElement).toBe(filter));
    await user.keyboard("model-12{Enter}");
    expect(onPick).toHaveBeenCalledWith("p1/model-12");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("after the pointer moved the focus onto an item, typing and Backspace land in the filter again", async () => {
    const user = userEvent.setup();
    wrap(<Picker {...filterable()} />);
    await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
    const filter = (await screen.findByRole("textbox", { name: "筛选" })) as HTMLInputElement;
    await vi.waitFor(() => expect(document.activeElement).toBe(filter));
    await user.keyboard("model-1");
    // the pointer grazes the list: Radix focuses the item under it
    const item = within(menu()).getAllByRole("menuitemradio")[2] as HTMLElement;
    await user.hover(item);
    item.focus();
    expect(document.activeElement).toBe(item);
    await user.keyboard("5");
    expect(document.activeElement).toBe(filter);
    expect(filter.value).toBe("model-15");
    // Backspace from the menu itself (the pointer left it) goes back to the filter too
    menu().focus();
    await user.keyboard("{Backspace}");
    expect(document.activeElement).toBe(filter);
    expect(filter.value).toBe("model-1");
  });

  it("Space on a focused item picks it; Space in the filter is text", async () => {
    const onPick = vi.fn();
    const user = userEvent.setup();
    wrap(<Picker {...filterable(onPick)} />);
    await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
    const filter = (await screen.findByRole("textbox", { name: "筛选" })) as HTMLInputElement;
    await vi.waitFor(() => expect(document.activeElement).toBe(filter));
    await user.keyboard("model-1 ");
    expect(filter.value).toBe("model-1 ");
    await user.keyboard("{Backspace}{ArrowDown}");
    expect(document.activeElement?.textContent).toContain("model-1");
    await user.keyboard(" ");
    expect(onPick).toHaveBeenCalledWith("p1/model-1");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("↑ on the first item returns to the filter", async () => {
    const user = userEvent.setup();
    wrap(<Picker {...filterable()} />);
    await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
    const filter = await screen.findByRole("textbox", { name: "筛选" });
    await vi.waitFor(() => expect(document.activeElement).toBe(filter));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toContain("model-1");
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(filter);
  });

  it.each([{ isComposing: true }, { isComposing: false, keyCode: 229 }])(
    "keeps the filter focused during IME input with %o",
    async (ime) => {
      const onPick = vi.fn();
      const user = userEvent.setup();
      wrap(<Picker {...filterable(onPick)} />);
      await user.click(screen.getByRole("button", { name: "切换模型: model-80" }));
      const filter = await screen.findByRole("textbox", { name: "筛选" });
      await vi.waitFor(() => expect(document.activeElement).toBe(filter));
      expect(fireEvent.keyDown(filter, { key: "Enter", ...ime })).toBe(true);
      expect(fireEvent.keyDown(filter, { key: "ArrowDown", ...ime })).toBe(true);
      expect(onPick).not.toHaveBeenCalled();
      expect(screen.queryByRole("menu")).not.toBeNull();
      expect(document.activeElement).toBe(filter);
      fireEvent.keyDown(filter, { key: "Enter" });
      expect(onPick).toHaveBeenCalledWith("p1/model-1");
    },
  );
});

describe("the quick actions menu with 100 items", () => {
  it("is anchored and capped, filters, and Enter picks after the menu closed", async () => {
    const onPick = vi.fn();
    const items = Array.from({ length: 100 }, (_, i) => ({ id: `q${i}`, title: `任务 ${i}` }));
    const user = userEvent.setup();
    wrap(<QuickActions items={items} onPick={onPick} />);
    await user.click(screen.getByRole("button", { name: "常用任务" }));
    const m = screen.getByRole("menu", { name: "常用任务" });
    expect(m.getAttribute("data-anchored")).toBe("true");
    await vi.waitFor(() => expect(room(m)).toBe(`${900 - 132 - 4 - 8}px`));
    const filter = await screen.findByRole("textbox", { name: "筛选" });
    await vi.waitFor(() => expect(document.activeElement).toBe(filter));
    await user.keyboard("任务 9");
    expect(within(m).getAllByRole("menuitem")).toHaveLength(11);
    await act(async () => {
      await user.keyboard("{Enter}");
    });
    await vi.waitFor(() => expect(onPick).toHaveBeenCalledWith("q9"));
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("the composer's settings chip (touch, §6.16.2)", () => {
  const realMatchMedia = window.matchMedia;
  afterEach(() => {
    window.matchMedia = realMatchMedia;
  });

  it("keeps all seven effort IDs in one scrollable segmented control", async () => {
    window.matchMedia = ((q: string) => ({
      matches: q === "(pointer: coarse)",
      media: q,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    const ids = ["minimal", "low", "medium", "high", "xhigh", "ultra", "persistent"];
    const onPick = vi.fn();
    render(
      <DesignProvider locale="en">
        <ComposerBox
          segments={[]}
          onSubmit={() => {}}
          onChange={() => {}}
          placeholder="p"
          onAttach={() => {}}
          pickers={{
            model: { label: "Model", value: "m", groups: [], onPick: vi.fn() },
            effort: {
              label: "Thinking effort",
              value: "medium",
              groups: [{ items: ids.map((id) => ({ id, label: id, checked: id === "medium" })) }],
              onPick,
            },
          }}
          send={{ mode: "send", onClick: vi.fn() }}
        />
      </DesignProvider>,
    );
    await userEvent.click(document.querySelector('[data-part="composer-options"]') as HTMLElement);
    const group = screen.getByRole("dialog").querySelector('[data-group="effort"]') as HTMLElement;
    expect(group.querySelector('[data-part="segmented"]')).not.toBeNull();
    expect(within(group).getAllByRole("radio")).toHaveLength(7);
    await userEvent.click(within(group).getByRole("radio", { name: "persistent" }));
    expect(onPick).toHaveBeenCalledWith("persistent");
  });

  it("uses the same effort track with a narrow mouse window and touch input", async () => {
    const box = (
      <DesignProvider locale="zh">
        <ComposerBox
          segments={[]}
          onSubmit={() => {}}
          onChange={() => {}}
          placeholder="p"
          onAttach={() => {}}
          pickers={{
            model: { label: "模型", value: "m", groups: [], onPick: () => {} },
            effort: {
              label: "思考程度",
              value: "中",
              groups: [
                {
                  items: ["低", "中", "高"].map((l) => ({ id: l, label: l, checked: l === "中" })),
                },
              ],
              onPick: () => {},
            },
          }}
          send={{ mode: "send", onClick: () => {} }}
        />
      </DesignProvider>
    );
    const open = async () => {
      await userEvent.click(
        document.querySelector('[data-part="composer-options"]') as HTMLElement,
      );
      return screen.getByRole("dialog");
    };
    const first = render(box);
    expect((await open()).querySelector('[data-part="segmented"]')).not.toBeNull();
    first.unmount();
    window.matchMedia = ((q: string) => ({
      matches: q === "(pointer: coarse)",
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    render(box);
    expect((await open()).querySelector('[data-part="segmented"]')).not.toBeNull();
  });
});

it("the add picker tracks the visual viewport and never exceeds the design cap", () => {
  const viewport = Object.assign(new EventTarget(), { height: 780, offsetTop: 20 });
  vi.stubGlobal("visualViewport", viewport);
  function PickerFrame() {
    const props: ComposerMenuProps = {
      kind: "plus",
      groups: [],
      query: "",
      empty: "No matches",
      onClose: vi.fn(),
    };
    const controller = useComposerMenu(props);
    return (
      <div data-part="composer">
        <ComposerMenu {...props} controller={controller} />
      </div>
    );
  }
  const { container } = render(
    <DesignProvider locale="en">
      <PickerFrame />
    </DesignProvider>,
  );
  const frame = container.querySelector('[data-part="composer"]') as HTMLElement;
  const menu = within(frame)
    .getByRole("listbox")
    .closest('[data-part="composer-menu"]') as HTMLElement;
  vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 250, 720, 100));
  viewport.dispatchEvent(new Event("resize"));
  expect(menu.dataset.side).toBe("bottom");
  expect(menu.style.getPropertyValue("--cb-cmm-room")).toBe(`${CAP}px`);
  viewport.height = 400;
  viewport.dispatchEvent(new Event("resize"));
  expect(menu.dataset.side).toBe("top");
  expect(menu.style.getPropertyValue("--cb-cmm-room")).toBe("214px");

  // The new chat scrollport starts below the title and ends above the viewport edge.
  container.style.overflowY = "auto";
  vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 80, 720, 320));
  viewport.dispatchEvent(new Event("resize"));
  expect(menu.style.getPropertyValue("--cb-cmm-room")).toBe("154px");
  vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 120, 720, 100));
  window.dispatchEvent(new Event("scroll"));
  expect(menu.dataset.side).toBe("bottom");
  expect(menu.style.getPropertyValue("--cb-cmm-room")).toBe("164px");
});
