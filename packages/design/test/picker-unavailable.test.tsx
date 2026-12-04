import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  arrangePickerGroups,
  ComposerBox,
  DesignProvider,
  filterPickerGroups,
  Picker,
  type PickerProps,
} from "../src/index";
import { findNestedBoxes } from "../src/reference/index";

// A picker's unavailable rows (spec §6.16.3 "Unavailable rows", org-usable spec "Members and
// guests"): a model the org turned off follows its provider's choices, under the same label, with
// its status and the one action ("Ask to turn on"); it is never choosable. The menu draws a row
// that runs the action; the phone sheet a row with a real button.

afterEach(cleanup);

const wrap = (ui: ReactElement) => render(<DesignProvider locale="en">{ui}</DesignProvider>);

const askVision = vi.fn();

function picker(over: Partial<PickerProps> = {}): PickerProps {
  return {
    label: "Model",
    value: "Northstar Standard",
    groups: [
      {
        label: "Northstar",
        items: [{ id: "ns/std", label: "Northstar Standard", checked: true }],
        unavailable: [
          {
            id: "ns/vision",
            label: "Vision",
            status: "Off in this organization",
            action: { label: "Ask to turn on", onSelect: askVision },
          },
          { id: "ns/audio", label: "Audio", status: "Request sent to organization admins" },
        ],
      },
      {
        label: "Southwind",
        items: [{ id: "sw/std", label: "Southwind Standard" }],
        // the same model name under another provider stays apart by its heading
        unavailable: [
          {
            id: "sw/vision",
            label: "Vision",
            status: "Off in this organization",
            action: { label: "Ask to turn on", onSelect: vi.fn() },
          },
        ],
      },
    ],
    onPick: vi.fn(),
    ...over,
  };
}

/** The menu's rows in order: group labels as `# label`, items by their text. */
const menuRows = (menu: HTMLElement) =>
  [...menu.querySelectorAll('[data-part="menu-label"], [role^="menuitem"]')].map((e) =>
    e.getAttribute("data-part") === "menu-label" ? `# ${e.textContent}` : e.textContent,
  );

describe("Picker unavailable rows (menu)", () => {
  it("follow their group's choices under its label; activating runs the action, never a pick", async () => {
    askVision.mockClear();
    const user = userEvent.setup();
    const p = picker();
    wrap(<Picker {...p} searchable />);
    await user.click(screen.getByRole("button", { name: "Model: Northstar Standard" }));
    const menu = screen.getByRole("menu");
    expect(menuRows(menu)).toEqual([
      "# Northstar",
      "Northstar Standard",
      "VisionOff in this organizationAsk to turn on",
      "AudioRequest sent to organization admins",
      "# Southwind",
      "Southwind Standard",
      "VisionOff in this organizationAsk to turn on",
    ]);
    // named by what activating it does, like the sheet's button; the status its description
    const ask = within(menu).getAllByRole("menuitem", { name: "Ask to turn on · Vision" })[0];
    expect(ask?.getAttribute("aria-checked")).toBeNull();
    expect(document.getElementById(ask?.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "Off in this organization",
    );
    expect(ask?.querySelector('[data-part="menu-trail"]')?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    await user.click(ask as HTMLElement);
    expect(askVision).toHaveBeenCalledTimes(1);
    expect(p.onPick).not.toHaveBeenCalled();
  });

  it("a pending row without an action is disabled, named by its name and status", async () => {
    const user = userEvent.setup();
    const p = picker();
    wrap(<Picker {...p} />);
    await user.click(screen.getByRole("button", { name: "Model: Northstar Standard" }));
    const sent = screen.getByRole("menuitem", {
      name: "Audio · Request sent to organization admins",
    });
    expect(sent.hasAttribute("data-disabled")).toBe(true);
    await user.click(sent);
    expect(p.onPick).not.toHaveBeenCalled();
  });

  it("the search keeps a row under its own heading, found by its name or its provider", async () => {
    const user = userEvent.setup();
    // more than eight models: the model search shows
    const many = Array.from({ length: 9 }, (_, i) => ({ id: `ns/m${i}`, label: `Model ${i}` }));
    const base = picker();
    const p = picker({
      groups: base.groups.map((g, i) => (i === 0 ? { ...g, items: [...g.items, ...many] } : g)),
    });
    wrap(<Picker {...p} searchable />);
    await user.click(screen.getByRole("button", { name: "Model: Northstar Standard" }));
    await user.type(screen.getByRole("textbox", { name: "Search models" }), "vision");
    const menu = screen.getByRole("menu");
    expect(menuRows(menu)).toEqual([
      "# Northstar",
      "VisionOff in this organizationAsk to turn on",
      "# Southwind",
      "VisionOff in this organizationAsk to turn on",
    ]);
  });

  it("the keyboard reaches the row and Enter runs its action", async () => {
    askVision.mockClear();
    const user = userEvent.setup();
    wrap(<Picker {...picker()} />);
    screen.getByRole("button", { name: "Model: Northstar Standard" }).focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Ask to turn on · Vision");
    await user.keyboard("{Enter}");
    expect(askVision).toHaveBeenCalledTimes(1);
  });

  it("onOpen runs each time the menu opens", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    wrap(<Picker {...picker({ onOpen })} />);
    const trigger = screen.getByRole("button", { name: "Model: Northstar Standard" });
    await user.click(trigger);
    expect(onOpen).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    await user.click(trigger);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });
});

describe("arrangePickerGroups / filterPickerGroups with unavailable rows", () => {
  it("rows stay in their group, never move to the pinned group, and are found by name or provider", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ id: `m${i}`, label: `Model ${i}` }));
    const groups = arrangePickerGroups(
      [
        { label: "Northstar", items: [{ id: "a", label: "A", checked: true }, ...many] },
        { label: "Southwind", items: [], unavailable: [{ id: "x", label: "X", status: "off" }] },
      ],
      "Current",
    );
    expect(groups.map((g) => g.label)).toEqual(["Current", "Northstar", "Southwind"]);
    expect(groups[2]?.unavailable?.map((u) => u.id)).toEqual(["x"]);
    expect(filterPickerGroups(groups, "south").map((g) => g.label)).toEqual(["Southwind"]);
    expect(filterPickerGroups(groups, "x").map((g) => g.unavailable?.length)).toEqual([1]);
    expect(filterPickerGroups(groups, "zzz")).toEqual([]);
  });
});

describe("Picker unavailable rows (phone sheet)", () => {
  function Composer({ model }: { model: PickerProps }) {
    return (
      <ComposerBox
        segments={[]}
        onSubmit={() => {}}
        onChange={() => {}}
        placeholder="p"
        onAttach={() => {}}
        pickers={{ model }}
        send={{ mode: "send", disabled: true, onClick: () => {} }}
      />
    );
  }

  it("the model page lists them under their provider with a real button that keeps the sheet open; onOpen runs as the sheet opens", async () => {
    askVision.mockClear();
    const user = userEvent.setup();
    const onOpen = vi.fn();
    wrap(<Composer model={picker({ onOpen })} />);
    await user.click(screen.getByRole("button", { name: /^Conversation options/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: /^Model/ }));
    const sheet = screen.getByRole("dialog");
    const north = within(sheet).getByRole("group", { name: "Northstar" });
    expect(
      [...north.querySelectorAll('[data-part="options-unavailable-row"]')].map(
        (r) => r.textContent,
      ),
    ).toEqual([
      "VisionOff in this organizationAsk to turn on",
      "AudioRequest sent to organization admins",
    ]);
    // never a choice: the radios are the usable models only
    expect(
      within(sheet)
        .getAllByRole("radio")
        .map((r) => (r as HTMLInputElement).value),
    ).toEqual(["ns/std", "sw/std"]);
    const ask = within(north).getByRole("button", { name: "Ask to turn on · Vision" });
    expect(within(north).queryByRole("button", { name: /Audio/ })).toBeNull();
    await user.click(ask);
    expect(askVision).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("the model page's search filters the rows too, each kept under its provider", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 9 }, (_, i) => ({ id: `ns/m${i}`, label: `Model ${i}` }));
    const base = picker();
    const p = picker({
      groups: base.groups.map((g, i) => (i === 0 ? { ...g, items: [...g.items, ...many] } : g)),
    });
    wrap(<Composer model={p} />);
    await user.click(screen.getByRole("button", { name: /^Conversation options/ }));
    await user.click(screen.getByRole("button", { name: /^Model/ }));
    await user.type(screen.getByRole("searchbox", { name: "Search models" }), "audio");
    const sheet = screen.getByRole("dialog");
    expect(
      [...sheet.querySelectorAll('[data-part="options-unavailable-row"]')].map(
        (r) => r.textContent,
      ),
    ).toEqual(["AudioRequest sent to organization admins"]);
    expect(within(sheet).queryAllByRole("radio")).toEqual([]);
    expect(within(sheet).getByRole("group", { name: "Northstar" })).toBeTruthy();
    expect(within(sheet).queryByRole("group", { name: "Southwind" })).toBeNull();
  });

  it("the button shows loading while the ask runs; once it goes, focus moves to the row's status", async () => {
    const user = userEvent.setup();
    let finish: () => void = () => {};
    /** One row whose ask runs until `finish`, then turns into the pending state. */
    function Asking() {
      const [state, setState] = useState<"off" | "asking" | "sent">("off");
      const model = picker({
        groups: [
          {
            label: "Northstar",
            items: [{ id: "ns/std", label: "Northstar Standard", checked: true }],
            unavailable: [
              state === "sent"
                ? { id: "ns/vision", label: "Vision", status: "Request sent" }
                : {
                    id: "ns/vision",
                    label: "Vision",
                    status: "Off in this organization",
                    action: {
                      label: "Ask to turn on",
                      loading: state === "asking",
                      onSelect: () => {
                        setState("asking");
                        finish = () => setState("sent");
                      },
                    },
                  },
            ],
          },
        ],
      });
      return <Composer model={model} />;
    }
    wrap(<Asking />);
    await user.click(screen.getByRole("button", { name: /^Conversation options/ }));
    await user.click(screen.getByRole("button", { name: /^Model/ }));
    const ask = screen.getByRole("button", { name: "Ask to turn on · Vision" });
    ask.focus();
    await user.keyboard("{Enter}");
    // busy: the spinner, and a second press does nothing
    expect(ask.getAttribute("aria-busy")).toBe("true");
    act(() => finish());
    const status = screen.getByText("Request sent");
    expect(document.activeElement).toBe(status);
    expect(status.getAttribute("tabindex")).toBe("-1");
    expect(screen.queryByRole("button", { name: "Ask to turn on · Vision" })).toBeNull();
  });
});
