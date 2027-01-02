import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIELDS } from "../src/controls/a11y";
import {
  DesignProvider,
  Field,
  MENU_FILTER_THRESHOLD,
  Select,
  type SelectChangeEvent,
} from "../src/index";
import { describeNestedBox, findNestedBoxes } from "../src/reference/index";
import { openSelect, optionLabels, optionOf, pickOption } from "./support/select";

/**
 * The form Select (spec §6.2): a `combobox` button opening the design system's anchored listbox
 * (§6.16.3) instead of the browser's popup.
 */
const zh = (ui: React.ReactElement) => render(<DesignProvider locale="zh">{ui}</DesignProvider>);

const MODELS = [
  { value: "fast", label: "快速" },
  { value: "balanced", label: "均衡" },
  { value: "deep", label: "深度" },
];
const MANY = Array.from({ length: 40 }, (_, i) => ({ value: `m${i}`, label: `model-${i}` }));

function Controlled({
  options = MODELS,
  initial = "balanced",
  onChange,
}: {
  options?: { value: string; label: string; disabled?: boolean }[];
  initial?: string;
  onChange?: (e: SelectChangeEvent) => void;
}) {
  const [v, setV] = useState(initial);
  return (
    <Field label="模型" help="选一个">
      <Select
        options={options}
        value={v}
        onChange={(e) => {
          onChange?.(e);
          setV(e.target.value);
        }}
      />
    </Field>
  );
}

afterEach(cleanup);

describe("Select: the closed field", () => {
  it("is a combobox button named by its Field label, showing the current option", () => {
    zh(<Controlled />);
    const box = screen.getByLabelText("模型");
    expect(box).toBe(screen.getByRole("combobox", { name: "模型" }));
    expect(box.tagName).toBe("BUTTON");
    expect(box.getAttribute("aria-haspopup")).toBe("listbox");
    expect(box.getAttribute("aria-expanded")).toBe("false");
    expect((box as HTMLButtonElement).value).toBe("balanced");
    expect(box.getAttribute("aria-describedby")).toBeTruthy();
    expect(box.getAttribute("data-part")).toBe("select");
    expect(box.getAttribute("data-density")).toBe("default");
    // every label sits in the field (its width is the widest option's); only the current one shows
    const shown = box.querySelector('[data-current="true"]');
    expect(shown?.textContent).toBe("均衡");
    expect(box.querySelectorAll('[aria-hidden="true"].cb-select-label')).toHaveLength(2);
    // nothing is a listbox or an option until it opens
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("shows the placeholder while the value matches no option", () => {
    zh(<Select aria-label="渠道" value="" placeholder="选择渠道" options={MODELS} />);
    const shown = screen
      .getByRole("combobox", { name: "渠道" })
      .querySelector('[data-current="true"]');
    expect(shown?.textContent).toBe("选择渠道");
    expect(shown?.getAttribute("data-placeholder")).toBe("true");
  });

  it("disabled: a disabled button that never opens; invalid: the error state", async () => {
    zh(
      <>
        <Select aria-label="甲" value="fast" options={MODELS} disabled />
        <Field label="乙" error="必须选择">
          <Select options={MODELS} value="fast" />
        </Field>
      </>,
    );
    const a = screen.getByRole("combobox", { name: "甲" }) as HTMLButtonElement;
    expect(a.disabled).toBe(true);
    expect(a.getAttribute("data-state")).toBe("disabled");
    await userEvent.setup().click(a);
    expect(screen.queryByRole("listbox")).toBeNull();
    const b = screen.getByRole("combobox", { name: "乙" });
    expect(b.getAttribute("aria-invalid")).toBe("true");
    expect(b.getAttribute("data-state")).toBe("error");
  });
});

describe("Select: disabled while a save runs", () => {
  it("toggling disabled keeps the same button (no remount, the focus and references stay)", () => {
    const ui = (disabled: boolean) => (
      <DesignProvider locale="zh">
        <Select aria-label="策略" value="fast" options={MODELS} disabled={disabled} />
      </DesignProvider>
    );
    const { rerender } = render(ui(false));
    const before = screen.getByRole("combobox", { name: "策略" });
    rerender(ui(true));
    expect(screen.getByRole("combobox", { name: "策略" })).toBe(before);
    rerender(ui(false));
    expect(screen.getByRole("combobox", { name: "策略" })).toBe(before);
  });
});

describe("Select: a pick that disables the field while it saves", () => {
  it("closes for good: the list does not reopen when the save settles", async () => {
    function Saving() {
      const [v, setV] = useState("fast");
      const [busy, setBusy] = useState(false);
      return (
        <>
          <Select
            aria-label="策略"
            value={v}
            disabled={busy}
            options={MODELS}
            onChange={(e) => {
              setV(e.target.value);
              setBusy(true);
            }}
          />
          <button type="button" onClick={() => setBusy(false)}>
            保存完成
          </button>
        </>
      );
    }
    zh(<Saving />);
    const user = userEvent.setup();
    await pickOption(screen.getByRole("combobox", { name: "策略" }), "deep", user);
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.click(screen.getByRole("button", { name: "保存完成" }));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("combobox", { name: "策略" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  });
});

describe("Select: the list", () => {
  it("opens the anchored listbox named like the field, the selected option checked and focused", async () => {
    zh(<Controlled />);
    const user = userEvent.setup();
    const box = screen.getByRole("combobox", { name: "模型" });
    await user.click(box);
    const list = await screen.findByRole("listbox", { name: "模型" });
    expect(list.getAttribute("data-anchored")).toBe("true");
    expect(box.getAttribute("aria-expanded")).toBe("true");
    expect(box.getAttribute("aria-controls")).toBe(list.id);
    const options = within(list).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["快速", "均衡", "深度"]);
    expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
    // the check sits on the selected option only
    expect(options[1]?.querySelector("svg.cb-icon")).toBeTruthy();
    expect(options[0]?.querySelector("svg.cb-icon")).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(options[1]));
  });

  it("a click picks: onChange gets a change-like event, the list closes, focus returns", async () => {
    const onChange = vi.fn();
    zh(<Controlled onChange={onChange} />);
    const user = userEvent.setup();
    const box = screen.getByRole("combobox", { name: "模型" });
    await pickOption(box, "deep", user);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ target: { value: "deep" } });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect((box as HTMLButtonElement).value).toBe("deep");
    expect(document.activeElement).toBe(box);
    // the current option again: no change
    await pickOption(box, "深度", user);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("keyboard: ↓ opens, arrows move, Enter picks; Escape closes without a change; Space picks", async () => {
    const onChange = vi.fn();
    zh(<Controlled onChange={onChange} />);
    const user = userEvent.setup();
    const box = screen.getByRole("combobox", { name: "模型" });
    box.focus();
    await user.keyboard("{ArrowDown}");
    const list = await screen.findByRole("listbox");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("均衡"));
    // No timer between keys: Enter must activate the newly focused option.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ value: "deep" }) }),
    );
    expect(list.isConnected).toBe(false);
    await user.keyboard("{Enter}");
    await screen.findByRole("listbox");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(box);
    // ↑ opens too; Space picks the focused option
    await user.keyboard("{ArrowUp}");
    await screen.findByRole("listbox");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("深度"));
    await user.keyboard("{ArrowUp} ");
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ value: "balanced" }) }),
    );
  });

  it("typeahead without a filter: typing moves to the option it starts", async () => {
    zh(
      <Controlled
        initial="a"
        options={[
          { value: "a", label: "alpha" },
          { value: "b", label: "bravo" },
          { value: "c", label: "charlie" },
        ]}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    const list = await screen.findByRole("listbox");
    expect(within(list).queryByRole("textbox")).toBeNull();
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("alpha"));
    await user.keyboard("c");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("charlie"));
  });

  it("keeps an early arrow move when the deferred opening focus runs", () => {
    vi.useFakeTimers();
    try {
      const onChange = vi.fn();
      zh(<Controlled initial="fast" onChange={onChange} />);
      const trigger = screen.getByRole("combobox");
      trigger.focus();
      fireEvent.keyDown(trigger, { key: "ArrowDown" });
      const list = screen.getByRole("listbox");
      const next = optionOf(list, "balanced");
      expect(document.activeElement).toBe(optionOf(list, "fast"));
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
      expect(document.activeElement).toBe(next);
      act(() => vi.advanceTimersByTime(0));
      expect(document.activeElement).toBe(next);
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ target: expect.objectContaining({ value: "balanced" }) }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves immediately across groups, skipping disabled options and stopping at each end", async () => {
    zh(
      <Select
        aria-label="Model"
        defaultValue="a"
        options={[
          { value: "a", label: "Alpha" },
          {
            group: "More",
            options: [
              { value: "b", label: "Beta", disabled: true },
              { value: "c", label: "Gamma" },
            ],
          },
        ]}
      />,
    );
    const list = await openSelect(screen.getByRole("combobox"));
    const first = optionOf(list, "a");
    const last = optionOf(list, "c");
    await vi.waitFor(() => expect(document.activeElement).toBe(first));
    fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "ArrowDown" });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "ArrowUp" });
    expect(document.activeElement).toBe(first);
  });

  it("a disabled option cannot be picked", async () => {
    const onChange = vi.fn();
    zh(
      <Controlled
        onChange={onChange}
        options={[MODELS[0], { ...MODELS[2], disabled: true }] as typeof MODELS}
        initial="fast"
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    const off = optionOf(await screen.findByRole("listbox"), "deep");
    expect(off.getAttribute("data-disabled")).not.toBeNull();
    await user.click(off);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("Select: Tab leaves the list like a native select (review fix 1)", () => {
  function Form({ onChange, options = MODELS }: { onChange: () => void; options?: typeof MODELS }) {
    return (
      <form>
        <input aria-label="前一个" />
        <Select
          aria-label="模型"
          name="model"
          value={options[1]?.value}
          options={options}
          onChange={onChange}
        />
        <input aria-label="后一个" />
      </form>
    );
  }

  it("Tab closes it without a change and moves on to the next field; Shift+Tab to the previous", async () => {
    const onChange = vi.fn();
    zh(<Form onChange={onChange} />);
    const user = userEvent.setup();
    const box = screen.getByRole("combobox", { name: "模型" });
    await user.click(box);
    await screen.findByRole("listbox");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("均衡"));
    await user.keyboard("{ArrowDown}{Tab}");
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "后一个" })),
    );
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect((box as HTMLButtonElement).value).toBe("balanced");
    expect(box.getAttribute("aria-expanded")).toBe("false");
    await user.click(box);
    await screen.findByRole("listbox");
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "前一个" })),
    );
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("from the filter of a long list too", async () => {
    const onChange = vi.fn();
    zh(<Form onChange={onChange} options={MANY} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    const filter = within(await screen.findByRole("listbox")).getByRole("textbox", {
      name: "筛选",
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(filter));
    await user.keyboard("model-2{Tab}");
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "后一个" })),
    );
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("Select: its Field label (review fix 3)", () => {
  it("a label click after a cancelled touch still only focuses the field", () => {
    zh(<Controlled />);
    const trigger = screen.getByRole("combobox", { name: "模型" });
    for (const type of ["pointerdown", "pointercancel"]) {
      fireEvent(
        trigger,
        Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true }), {
          pointerType: "touch",
        }),
      );
    }
    fireEvent.click(screen.getByText("模型"));
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("a click on the label focuses the field without opening it", () => {
    zh(<Controlled />);
    // the label's activation clicks the button with no pointer (detail 0); browsers do not focus it
    fireEvent.click(screen.getByText("模型"));
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "模型" }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("a click without a pointer on the button (a label's activation) focuses it too", () => {
    zh(<Select aria-label="档位" value="fast" options={MODELS} />);
    const box = screen.getByRole("combobox", { name: "档位" });
    fireEvent.click(box, { detail: 0 });
    expect(document.activeElement).toBe(box);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe(`Select: a long list (more than ${MENU_FILTER_THRESHOLD} options)`, () => {
  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "keeps the filter focused on IME Escape (%j) and dismisses on plain Escape",
    async (ime) => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      zh(<Controlled options={MANY} initial="m30" onChange={onChange} />);
      await user.click(screen.getByRole("combobox", { name: "模型" }));
      const list = await screen.findByRole("listbox");
      const filter = within(list).getByRole("textbox");
      await vi.waitFor(() => expect(document.activeElement).toBe(filter));
      await user.keyboard("model-1");
      fireEvent.keyDown(filter, { key: "Escape", ...ime });
      expect(screen.queryByRole("listbox")).toBe(list);
      expect(document.activeElement).toBe(filter);
      expect(screen.getByDisplayValue("model-1")).toBe(filter);
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it("has the menu's filter: focus starts there, typing narrows, Enter picks the first match", async () => {
    const onChange = vi.fn();
    zh(<Controlled options={MANY} initial="m30" onChange={onChange} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "模型" }));
    const list = await screen.findByRole("listbox");
    const filter = within(list).getByRole("textbox", { name: "筛选" });
    await vi.waitFor(() => expect(document.activeElement).toBe(filter));
    await user.keyboard("model-1");
    expect(within(list).getAllByRole("option")).toHaveLength(11);
    await user.keyboard("2{Enter}");
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ value: "m12" }) }),
    );
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it.each([{ isComposing: true }, { isComposing: false, keyCode: 229 }])(
    "leaves filter and option keys to the IME with %o",
    async (ime) => {
      const onChange = vi.fn();
      zh(<Controlled options={MANY} initial="m30" onChange={onChange} />);
      const user = userEvent.setup();
      await user.click(screen.getByRole("combobox", { name: "模型" }));
      const list = await screen.findByRole("listbox");
      const filter = within(list).getByRole("textbox", { name: "筛选" });
      await vi.waitFor(() => expect(document.activeElement).toBe(filter));
      for (const key of ["Tab", "ArrowDown", "Enter"]) {
        expect(fireEvent.keyDown(filter, { key, ...ime })).toBe(true);
        expect(document.activeElement).toBe(filter);
      }
      expect(onChange).not.toHaveBeenCalled();
      await user.keyboard("model-3{ArrowDown}");
      const first = optionOf(list, "m3");
      expect(document.activeElement).toBe(first);
      for (const key of ["ArrowDown", "Backspace", "Enter", "Tab"]) {
        expect(fireEvent.keyDown(first, { key, ...ime })).toBe(true);
        expect(document.activeElement).toBe(first);
      }
      expect(onChange).not.toHaveBeenCalled();
      expect(fireEvent.keyDown(first, { key: "ArrowUp", shiftKey: true })).toBe(true);
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(first, { key: "ArrowUp" });
      expect(document.activeElement).toBe(filter);
      await user.keyboard("{ArrowDown}{ArrowDown}");
      expect(document.activeElement?.textContent).toBe("model-30");
      await user.keyboard(" ");
      // m30 is the current value: picking it again changes nothing, but the list closes
      expect(onChange).not.toHaveBeenCalled();
      expect(screen.queryByRole("listbox")).toBeNull();
    },
  );
});

describe("Select in a form", () => {
  it("submits its value under its name and validates required; the copy is hidden from roles", () => {
    const { container } = zh(
      <form>
        <Select
          aria-label="模型"
          name="model"
          required
          value=""
          placeholder="选择"
          options={MODELS}
        />
        <Select aria-label="档位" name="effort" defaultValue="deep" options={MODELS} />
      </form>,
    );
    const form = container.querySelector("form") as HTMLFormElement;
    expect(form.checkValidity()).toBe(false);
    const data = new FormData(form);
    expect(data.get("model")).toBe("");
    expect(data.get("effort")).toBe("deep");
    // the hidden copies are no comboboxes or options, and no field to start on
    expect(screen.getAllByRole("combobox")).toHaveLength(2);
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(form.querySelector(FIELDS)).toBe(screen.getByRole("combobox", { name: "模型" }));
    expect(screen.getByRole("combobox", { name: "模型" }).getAttribute("aria-required")).toBe(
      "true",
    );
  });

  it("an uncontrolled one keeps the pick; its form copy follows", async () => {
    const { container } = zh(
      <form>
        <Select aria-label="档位" name="effort" defaultValue="fast" options={MODELS} />
      </form>,
    );
    const box = screen.getByRole("combobox", { name: "档位" });
    await pickOption(box, "均衡");
    expect((box as HTMLButtonElement).value).toBe("balanced");
    expect(new FormData(container.querySelector("form") as HTMLFormElement).get("effort")).toBe(
      "balanced",
    );
    expect(await optionLabels(box)).toEqual(["快速", "均衡", "深度"]);
  });
});

describe("Select styles", () => {
  const css = readFileSync(resolve(import.meta.dirname, "../src/styles/controls.css"), "utf8");
  it("the field keeps the input look and shows its focus ring while the list is open", () => {
    expect(css).toMatch(/\.cb-select\[aria-expanded="true"\]/);
    expect(css).toMatch(/\.cb-select-label\[data-current="true"\]\s*\{\s*visibility: visible;/);
  });
});

describe("Select options with a person (§6.2)", () => {
  const PEOPLE = [
    { value: "ada", label: "Ada", person: { avatarUrl: null } },
    { value: "grace", label: "Grace", person: { avatarUrl: "/g.png" } },
    { value: "plain", label: "Plain" },
  ];

  it("shows the circle avatar before the label in the trigger and in the menu", async () => {
    zh(<Select aria-label="负责人" options={PEOPLE} defaultValue="ada" />);
    const box = screen.getByRole("combobox", { name: "负责人" });
    const inTrigger = box.querySelectorAll('[data-part="avatar"]');
    expect(inTrigger).toHaveLength(2);
    const first = inTrigger[0] as HTMLElement;
    expect(first.getAttribute("data-shape")).toBe("circle");
    expect(first.getAttribute("data-size")).toBe("16");
    expect(first.textContent).toBe("A");
    expect(box.querySelector('[data-person="true"][data-current="true"]')?.textContent).toBe(
      "AAda",
    );
    const listbox = await openSelect(box);
    expect(within(optionOf(listbox, "ada")).getByText("A").getAttribute("data-shape")).toBe(
      "circle",
    );
    expect(optionOf(listbox, "grace").querySelector("img")?.getAttribute("src")).toBe("/g.png");
    expect(optionOf(listbox, "plain").querySelector('[data-part="avatar"]')).toBeNull();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });
});

it("filters a short model list without accepting arbitrary text", async () => {
  const pick = vi.fn();
  zh(
    <Select
      searchable
      aria-label="Model"
      options={[
        { value: "one", label: "First" },
        { value: "two", label: "Second" },
      ]}
      value="one"
      onChange={pick}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: "Model" }));
  const filter = within(await screen.findByRole("listbox")).getByRole("textbox");
  await user.type(filter, "other{Enter}");
  expect(pick).not.toHaveBeenCalled();
  await user.clear(filter);
  await user.type(filter, "sec{Enter}");
  expect(pick).toHaveBeenCalledWith(
    expect.objectContaining({ target: expect.objectContaining({ value: "two" }) }),
  );
});

it("does not accept a held Enter or the final IME key in the filter", async () => {
  const onChange = vi.fn();
  zh(<Controlled options={MANY} initial="m30" onChange={onChange} />);
  await userEvent.setup().click(screen.getByRole("combobox", { name: "模型" }));
  const field = await screen.findByRole("textbox");
  fireEvent.compositionEnd(field, { data: "文" });
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(field, { key: "Enter", repeat: true });
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.getByRole("listbox")).toBeTruthy();
});

it("pauses Enter when a filter's first result changes under it", async () => {
  const onChange = vi.fn();
  const view = (options: typeof MANY) => (
    <DesignProvider locale="zh">
      <Controlled options={options} initial="m30" onChange={onChange} />
    </DesignProvider>
  );
  const { rerender } = render(view(MANY));
  await userEvent.setup().click(screen.getByRole("combobox", { name: "模型" }));
  const field = await screen.findByRole("textbox");
  rerender(view(MANY.slice(1)));
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onChange).toHaveBeenCalledOnce();
});
