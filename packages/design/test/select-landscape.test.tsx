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
  expect(wrapper?.style.getPropertyValue("--cb-select-height")).toBe("62px");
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

it("centers within the safe rectangle when the strip moves and the viewport pans", async () => {
  const { viewport, wrapper } = await openLandscapeSelect();
  const probe = document.querySelector<HTMLElement>(".cb-cmenu-insets");
  if (!probe || !wrapper) throw new Error("Expected the live menu and inset probe");
  const value = (key: string) => wrapper.style.getPropertyValue(`--cb-select-${key}`);
  expect(value("top")).toBe("8px");
  expect(value("left")).toBe("97px");
  probe.style.padding = "12px 0px 6px 48px";
  Object.assign(viewport, { offsetLeft: 10, offsetTop: 20 });
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
  await waitFor(() => expect(value("height")).toBe("44px"));
  expect(value("top")).toBe("40px");
  expect(value("left")).toBe("131px");

  probe.style.padding = "0px 48px 8px 0px";
  viewport.height = 128;
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
  await waitFor(() => expect(value("height")).toBe("86px"));
  expect(value("top")).toBe("37px");
  expect(value("left")).toBe("83px");
});

it.each([
  { engine: "WebKit", origin: 0 },
  { engine: "Chromium", origin: 60 },
])("measures a panned trigger in $engine for both layout and reveal", async ({ origin }) => {
  vi.stubGlobal(
    "CSS",
    Object.assign(Object.create(window.CSS ?? null), {
      supports: (property: string) => property === "-webkit-backdrop-filter" && origin === 0,
    }),
  );
  const { viewport, wrapper, trigger, rect } = await openLandscapeSelect();
  const reveal = vi.fn();
  trigger.scrollIntoView = reveal;
  Object.assign(viewport, { height: 156, offsetTop: 60 });
  const move = (top: number) => {
    rect.mockReturnValue(new DOMRect(12, origin + top, 417, 44));
    viewport.dispatchEvent(new Event("scroll"));
  };

  move(56);
  await waitFor(() => expect(wrapper?.style.getPropertyValue("--cb-select-top")).toBe("95px"));
  expect(wrapper?.dataset.selectSplit).toBe("true");

  // Exactly 94px fit below, then one pixel less.
  move(6);
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBeUndefined());
  expect(reveal).not.toHaveBeenCalled();
  move(7);
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBe("true"));

  // The stack fits above and the trigger extends one pixel past the visible bottom.
  move(113);
  await waitFor(() => expect(wrapper?.dataset.selectSplit).toBeUndefined());
  expect(reveal).toHaveBeenCalledTimes(1);
});
