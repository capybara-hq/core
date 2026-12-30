import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { DesignProvider, Select } from "../src/index";
import { matchMediaFor } from "./width";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openLandscapeSelect() {
  const user = userEvent.setup();
  const media = matchMediaFor(874);
  vi.stubGlobal("matchMedia", (q: string) =>
    media.matchMedia(q === "(pointer: coarse)" ? "(min-width: 1px)" : q),
  );
  const viewport = Object.assign(new EventTarget(), {
    width: 874,
    height: 78,
    offsetLeft: 0,
    offsetTop: 0,
    scale: 1,
  });
  vi.stubGlobal("visualViewport", viewport);
  // Safari reports the keyboard-reduced height for both viewports.
  vi.stubGlobal("innerHeight", 78);
  vi.stubGlobal("screen", { width: 402, height: 874 });
  render(
    <DesignProvider locale="en">
      <Select
        searchable
        defaultValue="1"
        options={[
          { value: "1", label: "Model 001" },
          { value: "80", label: "Model 080" },
        ]}
      />
    </DesignProvider>,
  );
  const trigger = screen.getByRole("combobox");
  const rect = vi
    .spyOn(trigger, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(12, 7, 417, 32));
  await user.pointer([{ keys: "[TouchA]", target: trigger }]);
  const menu = await screen.findByRole("listbox");
  const filter = screen.getByRole("textbox");
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole("option", { selected: true })),
  );
  expect(menu.parentElement?.dataset.selectSplit).toBeUndefined();
  await user.type(filter, "080");
  const wrapper = menu.parentElement;
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBe("true"));
  expect(wrapper?.style.getPropertyValue("--cb-select-height")).toBe("66px");
  expect(trigger.getAttribute("value")).toBe("1");

  return { user, viewport, wrapper, trigger, rect, filter };
}

it("allows a direct pick with only 78px visible in landscape", async () => {
  const { user, trigger } = await openLandscapeSelect();
  await user.pointer([
    { keys: "[TouchA]", target: screen.getByRole("option", { name: "Model 080" }) },
  ]);
  expect(trigger.getAttribute("value")).toBe("80");
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("stacks again when either side fits and keeps the query across rotation", async () => {
  const { user, viewport, wrapper, trigger, rect, filter } = await openLandscapeSelect();
  // Exactly 94px remain below the trigger after the gap and collision padding.
  viewport.height = 145;
  viewport.dispatchEvent(new Event("resize"));
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBeUndefined());
  viewport.height = 144;
  viewport.dispatchEvent(new Event("resize"));
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBe("true"));

  rect.mockReturnValue(new DOMRect(12, 106, 417, 32));
  viewport.dispatchEvent(new Event("scroll"));
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBeUndefined());
  rect.mockReturnValue(new DOMRect(12, 105, 417, 32));
  viewport.dispatchEvent(new Event("scroll"));
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBe("true"));

  const reveal = vi.fn();
  trigger.scrollIntoView = reveal;
  rect.mockReturnValue(new DOMRect(12, 501, 378, 32));
  Object.assign(viewport, { width: 402, height: 383 });
  vi.stubGlobal("innerHeight", 714);
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
  viewport.dispatchEvent(new Event("resize"));
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBeUndefined());
  expect(reveal).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(filter);
  expect((filter as HTMLInputElement).value).toBe("080");
  await user.click(screen.getByRole("option", { name: "Model 080" }));
  expect(trigger.getAttribute("value")).toBe("80");
  expect(screen.queryByRole("listbox")).toBeNull();
});

it.each([156, 180])("uses the room on both sides of the trigger at %ipx", async (height) => {
  const { viewport, wrapper, rect } = await openLandscapeSelect();
  viewport.height = height;
  vi.stubGlobal("innerHeight", height);
  rect.mockReturnValue(new DOMRect(12, 4, 417, 44));
  viewport.dispatchEvent(new Event("resize"));
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBeUndefined());

  rect.mockReturnValue(new DOMRect(12, (height - 44) / 2, 417, 44));
  viewport.dispatchEvent(new Event("scroll"));
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBe("true"));

  rect.mockReturnValue(new DOMRect(12, height - 48, 417, 44));
  viewport.dispatchEvent(new Event("scroll"));
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBeUndefined());
});
