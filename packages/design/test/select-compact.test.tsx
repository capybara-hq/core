// Compact Select uses the anchored listbox with touch Back and focus return.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesignProvider, Field, MENU_FILTER_THRESHOLD, Select } from "../src/index";
import { css, parseCss } from "./css-rules";
import { matchMediaFor, renderAtClass } from "./width";

const realMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
});

const MODELS = [
  { value: "fast", label: "快速" },
  { value: "balanced", label: "均衡" },
  { value: "deep", label: "深度" },
];
const MANY = Array.from({ length: MENU_FILTER_THRESHOLD + 5 }, (_, i) => ({
  value: `m${i}`,
  label: `model-${i}`,
}));

describe("Select on compact", () => {
  it("keeps single-line Web touch options compact without resizing descriptions or sheets", () => {
    const rules = parseCss(css("conversation-page.css"));
    const options = rules.filter((rule) => rule.selector.includes('.cb-cmenu-item[role="option"]'));
    expect(options).toHaveLength(1);
    expect(options[0]?.at).toContain("(pointer: coarse)");
    expect(options[0]?.selector).toContain(":not([data-native-nav])");
    expect(options[0]?.selector).toContain(":not([data-compact-sheet])");
    expect(options[0]?.selector).toContain(":not([data-described])");
    expect(options[0]?.decls.height).toBe("36px");
  });

  it("keeps a compact flush search frame with a full touch target", async () => {
    const user = userEvent.setup();
    renderAtClass(390, <Select aria-label="Model" options={MODELS} searchable />);
    await user.click(screen.getByRole("combobox"));
    const input = within(await screen.findByRole("listbox")).getByRole("textbox");
    const frame = input.parentElement;
    expect(frame?.className).toBe("cb-select-filter");
    const rules = parseCss(css("conversation-page.css")).filter((rule) =>
      rule.at?.includes("(pointer: coarse)"),
    );
    const style = (selector: string) => rules.find((rule) => rule.selector === selector)?.decls;
    expect(style(".cb-select-filter")).toMatchObject({
      height: "var(--cb-space-7)",
      flex: "none",
    });
    expect(style(".cb-select-filter::before")).toMatchObject({ inset: "0" });
    expect(style(".cb-select-filter > .cb-cmenu-filter")).toMatchObject({
      height: "var(--cb-touch-hit)",
      "margin-bottom": "0",
    });
  });

  it("opens a list with options", async () => {
    const user = userEvent.setup();
    renderAtClass(
      390,
      <Field label="模型">
        <Select options={MODELS} defaultValue="balanced" />
      </Field>,
    );
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    const list = await screen.findByRole("listbox", { name: "模型" });
    expect(screen.queryByRole("dialog")).toBeNull();
    const radios = within(list).getAllByRole("option");
    expect(radios.map((r) => r.textContent)).toEqual(["快速", "均衡", "深度"]);
    expect(within(list).getByRole("option", { name: "均衡" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(within(list).queryByRole("textbox")).toBeNull();
  });

  it.each(["mouse", "touch"])("keeps %s focus quiet until keyboard navigation", async (input) => {
    const user = userEvent.setup();
    renderAtClass(390, <Select aria-label="Model" options={MODELS} defaultValue="balanced" />);
    const box = screen.getByRole("combobox");
    if (input === "touch") await user.pointer([{ keys: "[TouchA]", target: box }]);
    else await user.click(box);
    const selected = await screen.findByRole("option", { selected: true });
    await waitFor(() => expect(document.activeElement).toBe(selected));
    expect(selected.dataset.quietFocus).toBe("true");
    await user.keyboard("{Shift}");
    expect(selected.dataset.quietFocus).toBe("true");
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole("option")[2]));
    expect(selected.dataset.quietFocus).toBeUndefined();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(box));
    await user.keyboard("{Enter}");
    const reopened = await screen.findByRole("option", { selected: true });
    await waitFor(() => expect(document.activeElement).toBe(reopened));
    expect(reopened.dataset.quietFocus).toBeUndefined();
  });

  it("touch opens a searchable list on the chosen option without starting text input", async () => {
    const user = userEvent.setup();
    renderAtClass(390, <Select aria-label="模型" options={MANY} defaultValue="m2" />);
    const box = screen.getByRole("combobox");
    await user.pointer([{ keys: "[TouchA]", target: box }]);
    const list = await screen.findByRole("listbox");
    await waitFor(() =>
      expect(document.activeElement).toBe(within(list).getByRole("option", { name: "model-2" })),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(box));
    await user.keyboard("{Enter}");
    const filter = within(await screen.findByRole("listbox")).getByRole("textbox");
    await waitFor(() => expect(document.activeElement).toBe(filter));
  });

  it("over 10 options shows a search field that filters", async () => {
    const user = userEvent.setup();
    renderAtClass(390, <Select aria-label="模型" options={MANY} />);
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    const list = await screen.findByRole("listbox", { name: "模型" });
    const search = within(list).getByRole("textbox");
    await user.type(search, "model-1");
    const names = within(list)
      .getAllByRole("option")
      .map((r) => r.textContent);
    expect(names).toContain("model-1");
    expect(names).toContain("model-10");
    expect(names).not.toContain("model-2");
  });

  it("a pick closes the list and calls onChange with the selection haptic", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const haptics = vi.fn();
    window.matchMedia = matchMediaFor(390).matchMedia;
    render(
      <DesignProvider locale="zh" native={{ haptics }}>
        <Select aria-label="模型" options={MODELS} defaultValue="balanced" onChange={onChange} />
      </DesignProvider>,
    );
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    const list = await screen.findByRole("listbox", { name: "模型" });
    fireEvent.click(within(list).getByRole("option", { name: "深度" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0].target.value).toBe("deep");
    expect(haptics).toHaveBeenCalledWith("selection");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("keeps the anchored listbox at 1440", async () => {
    const user = userEvent.setup();
    renderAtClass(1440, <Select aria-label="模型" options={MODELS} />);
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    expect(await screen.findByRole("listbox")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("tapping the current option closes the list without onChange or haptic", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const haptics = vi.fn();
    window.matchMedia = matchMediaFor(390).matchMedia;
    render(
      <DesignProvider locale="zh" native={{ haptics }}>
        <Select aria-label="模型" options={MODELS} defaultValue="balanced" onChange={onChange} />
      </DesignProvider>,
    );
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    const list = await screen.findByRole("listbox", { name: "模型" });
    await user.click(within(list).getByRole("option", { name: "均衡" }));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(haptics).not.toHaveBeenCalled();
  });

  it("returns focus to the trigger on close", async () => {
    const user = userEvent.setup();
    renderAtClass(390, <Select aria-label="模型" options={MODELS} />);
    const trigger = screen.getByRole("combobox", { name: "模型" });
    await user.click(trigger);
    await screen.findByRole("listbox");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("back closes the list", async () => {
    const user = userEvent.setup();
    const mm = matchMediaFor(390).matchMedia;
    // the overlay history only runs on a touch window
    window.matchMedia = ((q: string) =>
      q.includes("pointer: coarse") || q.includes("not (any-pointer: fine)")
        ? ({ matches: true, media: q, addEventListener() {}, removeEventListener() {} } as never)
        : mm(q)) as typeof window.matchMedia;
    render(
      <DesignProvider locale="zh">
        <Select aria-label="模型" options={MODELS} />
      </DesignProvider>,
    );
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    await screen.findByRole("listbox");
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("ArrowUp opens the anchored listbox", async () => {
    const user = userEvent.setup();
    renderAtClass(390, <Select aria-label="模型" options={MODELS} />);
    screen.getByRole("combobox", { name: "模型" }).focus();
    await user.keyboard("{ArrowUp}");
    expect(await screen.findByRole("listbox")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps grouped touch options in the horizontal split row", () => {
    const rules = parseCss(css("conversation-page.css"));
    const group = rules.find((r) => r.selector === "[data-select-split] .cb-cmenu-group");
    expect(group?.decls).toMatchObject({ display: "flex", flex: "none", height: "100%" });
  });

  it("arrow keys move the focused option in the group", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderAtClass(
      390,
      <Select aria-label="模型" options={MODELS} defaultValue="fast" onChange={onChange} />,
    );
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    const list = await screen.findByRole("listbox");
    within(list).getByRole("option", { name: "快速" }).focus();
    await user.keyboard("{ArrowDown}");
    expect(onChange).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(onChange.mock.calls[0]?.[0].target.value).toBe("balanced");
  });

  it("shows an empty state when the search matches nothing", async () => {
    const user = userEvent.setup();
    renderAtClass(390, <Select aria-label="模型" options={MANY} />);
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    const list = await screen.findByRole("listbox");
    await user.type(within(list).getByRole("textbox"), "zzz");
    expect(within(list).queryAllByRole("option")).toHaveLength(0);
    expect(within(list).getByRole("status").textContent).toBe("没有匹配项");
    expect(list.querySelector('[data-part="menu-empty"]')?.textContent).toBe("没有匹配项");
  });

  it("an unlabelled select still names its list", async () => {
    const user = userEvent.setup();
    renderAtClass(390, <Select options={MODELS} />);
    await user.click(screen.getByRole("combobox"));
    expect(await screen.findByRole("listbox", { name: "快速" })).toBeTruthy();
  });

  it("keeps the trigger mounted across the hydration class change", async () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const { container } = render(
      <DesignProvider locale="zh">
        <Select aria-label="模型" options={MODELS} />
      </DesignProvider>,
    );
    const first = container.querySelector("button.cb-select");
    await Promise.resolve();
    expect(container.querySelector("button.cb-select")).toBe(first);
  });
});
