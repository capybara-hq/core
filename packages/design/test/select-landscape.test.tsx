import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { DesignProvider, Select } from "../src/index";
import { matchMediaFor } from "./width";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openSelect(width = 874) {
  const user = userEvent.setup();
  const media = matchMediaFor(width);
  vi.stubGlobal("matchMedia", (q: string) =>
    media.matchMedia(q === "(pointer: coarse)" ? "(min-width: 1px)" : q),
  );
  const viewport = Object.assign(new EventTarget(), {
    width,
    height: width === 402 ? 383 : 78,
    offsetLeft: 0,
    offsetTop: 0,
    scale: 1,
  });
  vi.stubGlobal("visualViewport", viewport);
  // Safari reports the keyboard-reduced height for both viewports.
  vi.stubGlobal("innerHeight", width === 402 ? 714 : 78);
  const orientation = Object.assign(new EventTarget(), {
    type: width === 402 ? "portrait-primary" : "landscape-primary",
  });
  vi.stubGlobal("screen", { width: 402, height: 874, orientation });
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
  if (width === 874) {
    await waitFor(() => expect(wrapper?.dataset.selectSplit).toBe("true"));
    expect(wrapper?.style.getPropertyValue("--cb-select-height")).toBe("44px");
  }
  expect(trigger.getAttribute("value")).toBe("1");

  return { user, viewport, wrapper, trigger, rect, filter, orientation };
}

it("allows a direct pick with only 78px visible in landscape", async () => {
  const { user, trigger } = await openSelect();
  await user.pointer([
    { keys: "[TouchA]", target: screen.getByRole("option", { name: "Model 080" }) },
  ]);
  expect(trigger.getAttribute("value")).toBe("80");
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("fits a filter above a full row of matches at 594 by 100 without losing focus", async () => {
  const { viewport, wrapper, filter } = await openSelect();
  Object.assign(viewport, { width: 594, height: 100 });
  viewport.dispatchEvent(new Event("resize"));
  await waitFor(() => expect(wrapper?.hasAttribute("data-select-rows")).toBe(true));
  expect(wrapper?.style.getPropertyValue("--cb-select-height")).toBe("92px");
  expect(wrapper?.style.getPropertyValue("--cb-select-top")).toBe("4px");
  const list = wrapper?.querySelector<HTMLElement>(".cb-cmenu-list");
  if (!list) throw new Error("Expected a result strip");
  list.scrollLeft = 80;
  fireEvent.change(filter, { target: { value: "08" } });
  expect(list.scrollLeft).toBe(0);
  fireEvent.change(filter, { target: { value: "080" } });
  viewport.height = 78;
  viewport.dispatchEvent(new Event("resize"));
  await waitFor(() => expect(wrapper?.hasAttribute("data-select-rows")).toBe(false));
  expect(document.activeElement).toBe(filter);
  expect((filter as HTMLInputElement).value).toBe("080");
});

it("drops a transient left safe inset after rotation without another window resize", async () => {
  let notify = () => {};
  let swap = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe(target: Element, options?: ResizeObserverOptions) {
        if (target.matches(".cb-cmenu-insets") && options?.box === "border-box") {
          if (target.hasAttribute("data-inset-corner")) swap = this.callback;
          else notify = this.callback;
        }
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const { viewport, wrapper, rect, filter } = await openSelect(402);
  const probe = document.querySelector<HTMLElement>(".cb-cmenu-insets");
  if (!probe || !wrapper) throw new Error("Expected the menu and its inset probe");
  const value = (key: string) => wrapper.style.getPropertyValue(`--cb-select-${key}`);
  rect.mockReturnValue(new DOMRect(43, 86, 508, 32));
  vi.stubGlobal("innerHeight", 382);
  Object.assign(viewport, { width: 594, height: 100 });
  probe.style.paddingLeft = "84px";
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
  await waitFor(() => expect(value("left")).toBe("92px"));
  expect(value("width")).toBe("494px");
  probe.style.padding = "0px 84px 0px 0px";
  act(() => swap());
  await waitFor(() => expect(value("left")).toBe("8px"));
  expect(value("width")).toBe("494px");
  probe.style.paddingRight = "0px";
  act(() => notify());
  await waitFor(() => expect(value("left")).toBe("43px"));
  expect(value("width")).toBe("508px");
  expect(document.activeElement).toBe(filter);
  expect((filter as HTMLInputElement).value).toBe("080");
});

it("centers within the layout viewport when rotation leaves a stale horizontal offset", async () => {
  const { viewport, wrapper, rect, filter } = await openSelect(402);
  if (!wrapper) throw new Error("Expected the open menu");
  const root = document.documentElement;
  const width = vi.spyOn(root, "clientWidth", "get").mockReturnValue(594);
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(-84, 0, 594, 382));
  rect.mockReturnValue(new DOMRect(-41, 66, 508, 32));
  vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(new DOMRect(43, 4, 508, 92));
  vi.stubGlobal("innerHeight", 382);
  Object.assign(viewport, { width: 594, height: 100, offsetLeft: 133 });
  viewport.dispatchEvent(new Event("resize"));
  const left = () => wrapper.style.getPropertyValue("--cb-select-left");
  await waitFor(() => expect(left()).toBe("43px"));
  expect(screen.getByRole("listbox").style.translate).toBe("");
  expect(document.activeElement).toBe(filter);
  expect((filter as HTMLInputElement).value).toBe("080");
  width.mockReturnValue(604);
  viewport.dispatchEvent(new Event("scroll"));
  await waitFor(() => expect(left()).toBe("53px"));
});

it("keeps a wide picker aligned after horizontal panning and keyboard dismissal", async () => {
  const { viewport, wrapper, rect, filter } = await openSelect();
  if (!wrapper) throw new Error("Expected the open menu");
  const menu = screen.getByRole("listbox");
  rect.mockReturnValue(new DOMRect(43, 86, 508, 32));
  vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(new DOMRect(85, 4, 508, 92));
  Object.assign(viewport, { width: 594, height: 100, offsetLeft: 42 });
  viewport.dispatchEvent(new Event("resize"));
  await waitFor(() => expect(wrapper.style.getPropertyValue("--cb-select-width")).toBe("508px"));
  expect(menu.style.translate).toBe("");
  act(() => filter.blur());
  viewport.height = 382;
  viewport.dispatchEvent(new Event("resize"));
  await waitFor(() => expect(wrapper.dataset.selectSplit).toBeUndefined());
  vi.mocked(wrapper.getBoundingClientRect).mockReturnValue(new DOMRect(92, 122, 508, 130));
  wrapper.style.transform = "translate(92px, 122px)";
  await waitFor(() => expect(menu.style.translate).toBe("-49px"));
  vi.mocked(wrapper.getBoundingClientRect).mockReturnValue(new DOMRect(43, 122, 508, 130));
  wrapper.style.transform = "translate(43px, 122px)";
  await waitFor(() => expect(menu.style.translate).toBe(""));
});

it("stacks again when either side fits and keeps the query across rotation", async () => {
  const { user, viewport, wrapper, trigger, rect, filter } = await openSelect();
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
  const { viewport, wrapper, rect } = await openSelect();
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
  const { viewport, wrapper } = await openSelect();
  const probe = document.querySelector<HTMLElement>(".cb-cmenu-insets");
  if (!probe || !wrapper) throw new Error("Expected the live menu and inset probe");
  const value = (key: string) => wrapper.style.getPropertyValue(`--cb-select-${key}`);
  expect(value("top")).toBe("17px");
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
  await waitFor(() => expect(value("height")).toBe("92px"));
  expect(value("top")).toBe("34px");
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
  const { viewport, wrapper, trigger, rect } = await openSelect();
  const reveal = vi.fn();
  trigger.scrollIntoView = reveal;
  Object.assign(viewport, { height: 156, offsetTop: 60 });
  const move = (top: number) => {
    rect.mockReturnValue(new DOMRect(12, origin + top, 417, 44));
    viewport.dispatchEvent(new Event("scroll"));
  };

  move(56);
  await waitFor(() => expect(wrapper?.style.getPropertyValue("--cb-select-top")).toBe("92px"));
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

async function focusedFilter(width = 402) {
  const { viewport, filter, orientation, trigger } = await openSelect(width);
  vi.useFakeTimers();
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  const blur = vi.spyOn(filter, "blur");
  const rotate = (type = "landscape-primary") => {
    orientation.type = type;
    orientation.dispatchEvent(new Event("change"));
  };
  const resize = (height: number, width = 750) => {
    Object.assign(viewport, { width, height });
    vi.stubGlobal("innerHeight", 292);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    viewport.dispatchEvent(new Event("resize"));
  };
  return { viewport, filter, trigger, advance, blur, rotate, resize };
}

it.each([14, -32])(
  "dismisses once after rotation settles at %ipx and reveals the match",
  async (height) => {
    const { filter, trigger, advance, blur, rotate, resize } = await focusedFilter();
    if (height === 14) rotate();
    resize(225);
    advance(500);
    resize(height);
    if (height < 0) window.dispatchEvent(new Event("orientationchange"));
    advance(400);
    expect(blur).toHaveBeenCalledTimes(1);
    expect((filter as HTMLInputElement).value).toBe("080");
    const row = screen.getByRole("option", { name: "Model 080" });
    const list = row.closest<HTMLElement>(".cb-cmenu-list");
    if (!list) throw new Error("Expected a scrollable list");
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(157, 61, 436, 46));
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(157, 89, 436, 36));
    resize(292);
    advance(400);
    expect(list.scrollTop).toBe(18);
    act(() => filter.focus());
    resize(14);
    advance(400);
    expect(document.activeElement).toBe(filter);
    expect(blur).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    await userEvent.setup().click(row);
    expect(trigger.getAttribute("value")).toBe("80");
  },
);

it.each(["resize", "composition", "zoom", "transient", "boundary", "expired"])(
  "keeps the keyboard during %s",
  async (reason) => {
    const { viewport, filter, advance, blur, rotate, resize } = await focusedFilter();
    if (reason === "composition") filter.dispatchEvent(new Event("compositionstart"));
    if (reason !== "resize") rotate();
    if (reason === "expired") advance(3000);
    if (reason === "zoom") viewport.scale = 2;
    resize(reason === "boundary" ? 44 : 14);
    if (reason === "transient") {
      advance(70);
      resize(78);
    }
    advance(500);
    expect(blur).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(filter);
  },
);

it.each([1400, 2000])(
  "handles portrait resize before orientation and returns to landscape after %i ms",
  async (delay) => {
    const { filter, advance, blur, rotate, resize } = await focusedFilter(874);
    resize(383, 402);
    rotate("portrait-primary");
    advance(delay);
    expect(document.activeElement).toBe(filter);
    rotate();
    resize(14);
    advance(400);
    expect(blur).toHaveBeenCalledTimes(1);
  },
);

it("rearms when returning to portrait during the previous rotation window", async () => {
  const { filter, advance, blur, rotate, resize } = await focusedFilter();
  rotate();
  resize(78);
  advance(300);
  rotate("portrait-primary");
  resize(383, 402);
  advance(2000);
  expect(document.activeElement).toBe(filter);
  rotate();
  resize(14);
  advance(400);
  expect(blur).toHaveBeenCalledTimes(1);
});

it.each([479, 480, 568])(
  "uses the split layout's landscape width threshold at %i px",
  async (width) => {
    const { advance, blur, rotate, resize } = await focusedFilter();
    rotate();
    resize(14, width);
    advance(400);
    expect(blur).toHaveBeenCalledTimes(width >= 480 ? 1 : 0);
  },
);
