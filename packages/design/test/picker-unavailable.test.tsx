import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerBox, DesignProvider, Picker, type PickerProps } from "../src/index";
import { findNestedBoxes } from "../src/reference/index";

// A picker's unavailable rows (spec §6.16.3 "Unavailable rows", org-usable spec "Members and
// guests"): a model the org turned off is shown after the choices with its status and the one
// action ("Ask to turn on"); it is never choosable. The menu draws a row that runs the action; the
// phone sheet a row with a real button.

afterEach(cleanup);

const wrap = (ui: ReactElement) => render(<DesignProvider locale="en">{ui}</DesignProvider>);

function picker(over: Partial<PickerProps> = {}): PickerProps {
  return {
    label: "Model",
    value: "Northstar Standard",
    groups: [
      { label: "Northstar", items: [{ id: "ns/std", label: "Northstar Standard", checked: true }] },
    ],
    unavailable: [
      {
        id: "ns/vision",
        label: "Northstar Vision",
        status: "Off in this organization",
        action: { label: "Ask to turn on", onSelect: vi.fn() },
      },
      { id: "ns/audio", label: "Northstar Audio", status: "Request sent to organization admins" },
    ],
    onPick: vi.fn(),
    ...over,
  };
}

describe("Picker unavailable rows (menu)", () => {
  it("lists them after the choices with their status and action; activating runs the action, never a pick", async () => {
    const user = userEvent.setup();
    const p = picker();
    wrap(<Picker {...p} searchable />);
    await user.click(screen.getByRole("button", { name: "Model: Northstar Standard" }));
    const menu = screen.getByRole("menu");
    const items = [...menu.querySelectorAll('[role^="menuitem"]')];
    expect(items.map((i) => i.textContent)).toEqual([
      "Northstar Standard",
      "Northstar VisionOff in this organizationAsk to turn on",
      "Northstar AudioRequest sent to organization admins",
    ]);
    const ask = within(menu).getByRole("menuitem", { name: "Northstar Vision" });
    // a plain menuitem: no radio state, the status and the action its description
    expect(ask.getAttribute("aria-checked")).toBeNull();
    const described = (ask.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual(["Off in this organization", "Ask to turn on"]);
    expect(ask.querySelector('[data-part="menu-trail"]')?.textContent).toBe("Ask to turn on");
    await user.click(ask);
    expect(p.unavailable?.[0]?.action?.onSelect).toHaveBeenCalledTimes(1);
    expect(p.onPick).not.toHaveBeenCalled();
    // a separator parts the choices from the rows
    await user.click(screen.getByRole("button", { name: "Model: Northstar Standard" }));
    expect(within(screen.getByRole("menu")).getAllByRole("separator")).toHaveLength(1);
  });

  it("a row without an action is disabled and does nothing", async () => {
    const user = userEvent.setup();
    const p = picker();
    wrap(<Picker {...p} />);
    await user.click(screen.getByRole("button", { name: "Model: Northstar Standard" }));
    const sent = screen.getByRole("menuitem", { name: "Northstar Audio" });
    expect(sent.hasAttribute("data-disabled")).toBe(true);
    await user.click(sent);
    expect(p.onPick).not.toHaveBeenCalled();
  });

  it("the keyboard reaches the row and Enter runs its action", async () => {
    const user = userEvent.setup();
    const p = picker();
    wrap(<Picker {...p} />);
    screen.getByRole("button", { name: "Model: Northstar Standard" }).focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toContain("Northstar Vision");
    await user.keyboard("{Enter}");
    expect(p.unavailable?.[0]?.action?.onSelect).toHaveBeenCalledTimes(1);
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

  it("the model page lists them with a real button that keeps the sheet open; onOpen runs as the sheet opens", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const p = picker({ onOpen });
    wrap(<Composer model={p} />);
    await user.click(screen.getByRole("button", { name: /^Conversation options/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: /^Model/ }));
    const sheet = screen.getByRole("dialog");
    const rows = sheet.querySelectorAll('[data-part="options-unavailable-row"]');
    expect([...rows].map((r) => r.textContent)).toEqual([
      "Northstar VisionOff in this organizationAsk to turn on",
      "Northstar AudioRequest sent to organization admins",
    ]);
    // never a choice: the radios are the usable models only
    expect(
      within(sheet)
        .getAllByRole("radio")
        .map((r) => (r as HTMLInputElement).value),
    ).toEqual(["ns/std"]);
    const ask = within(sheet).getByRole("button", { name: "Ask to turn on · Northstar Vision" });
    expect(ask.getAttribute("aria-describedby")).not.toBeNull();
    expect(within(sheet).queryByRole("button", { name: /Northstar Audio/ })).toBeNull();
    await user.click(ask);
    expect(p.unavailable?.[0]?.action?.onSelect).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(findNestedBoxes(document.body)).toEqual([]);
  });
});
