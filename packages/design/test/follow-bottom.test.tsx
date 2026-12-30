import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationPage, DesignProvider } from "../src/index";
import { useFollowBottom } from "../src/templates/follow-bottom";

/**
 * The thread opens at its latest message (acceptance: a reload painted the thread from its top,
 * then jumped). CSS anchors the scroller at the bottom, so the server HTML already shows it; the
 * hook adds the follow slack and the fallback for browsers without scroll anchoring. jsdom cannot
 * lay out: the stylesheet rules are pinned as text and the scroll geometry is mocked.
 */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const css = readFileSync(
  resolve(import.meta.dirname, "../src/styles/conversation-page.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the top-level rules whose selector list holds `sel` exactly. */
function decls(sel: string): string {
  const out: string[] = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (m[1] ?? "").split(",").map((s) => s.trim().replace(/\s+/g, " "));
    if (selectors.includes(sel)) out.push(m[2] ?? "");
  }
  return out.join("\n");
}

const titleBar = {
  title: "t",
  untitled: "u",
  menu: [],
  properties: { pressed: false, onToggle: () => {} },
  panels: [],
};

describe("the thread's scroller is anchored at the bottom by CSS", () => {
  it("is a reversed column, so its scroll origin is the bottom before any script runs", () => {
    const rule = decls('.cb-conv-scroll:not([data-center="true"])');
    expect(rule).toMatch(/display:\s*flex/);
    expect(rule).toMatch(/flex-direction:\s*column-reverse/);
  });

  it("keeps a short thread at the top, centered on the composer's column", () => {
    const rule = decls('.cb-conv-scroll:not([data-center="true"]) > .cb-conv-thread');
    expect(rule).toMatch(/margin:\s*0 0 auto/);
    expect(rule).toMatch(/flex:\s*none/);
    expect(rule).toMatch(/margin-inline-start:[^;]*100cqw/);
    expect(decls(".cb-conv-center")).toMatch(/container-type:\s*inline-size/);
  });

  it("reserves the scrollbar gutter on the end side only (WebKit misplaces both-edges)", () => {
    expect(decls('.cb-conv-scroll:not([data-center="true"])')).toMatch(
      /scrollbar-gutter:\s*stable;/,
    );
  });

  it("reverses only the one wrapper: the items keep their top-to-bottom order", () => {
    const { container } = render(
      <DesignProvider locale="en">
        <ConversationPage
          titleBar={titleBar}
          thread={[<p key="a">first</p>, <p key="b">second</p>]}
          composer={<div>c</div>}
          right="none"
          onCloseRight={() => {}}
        />
      </DesignProvider>,
    );
    const scroll = container.querySelector(".cb-conv-scroll") as HTMLElement;
    expect(scroll.children.length).toBe(1);
    expect(scroll.firstElementChild?.getAttribute("data-part")).toBe("thread");
    const texts = [...scroll.querySelectorAll("p")].map((p) => p.textContent);
    expect(texts).toEqual(["first", "second"]);
  });
});

describe("useFollowBottom in a reversed scroller", () => {
  /** 40 px per <p>, a 100 px viewport; scrollTop runs from -(range) up to 0 (the bottom). */
  function mockReversedLayout() {
    const tops = new WeakMap<Element, number>();
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this.querySelectorAll("p").length * 40;
    });
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(100);
    vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
      return tops.get(this) ?? 0;
    });
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
      this: Element,
      v: number,
    ) {
      tops.set(this, Math.min(0, Math.max(v, -(this.scrollHeight - this.clientHeight))));
    });
  }
  function Thread({ n }: { n: number }) {
    const ref = useFollowBottom<HTMLDivElement>();
    return (
      <div ref={ref} data-testid="s" style={{ display: "flex", flexDirection: "column-reverse" }}>
        <div>
          {Array.from({ length: n }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static case
            <p key={i}>m {i}</p>
          ))}
        </div>
      </div>
    );
  }
  const scrollTo = (el: HTMLElement, top: number) => {
    el.scrollTop = top;
    el.dispatchEvent(new Event("scroll"));
  };
  const tick = () => new Promise((res) => setTimeout(res, 0));

  it("applies the floating reserve before restoring the reader and revealing a covered action", () => {
    const resize = stubResizeObserver();
    vi.stubGlobal("CSS", { supports: () => false });
    render(<style>{".cb-conv-scroll { display: flex; flex-direction: column-reverse; }"}</style>);
    const { container } = render(
      <DesignProvider locale="en">
        <ConversationPage
          titleBar={titleBar}
          thread={
            <div className="cb-hcard-actions">
              <button type="button">Approve</button>
            </div>
          }
          composer={<div>composer</div>}
          right="none"
          onCloseRight={() => {}}
        />
      </DesignProvider>,
    );
    const scroll = container.querySelector(".cb-conv-scroll") as HTMLElement;
    const composer = container.querySelector(".cb-conv-composer") as HTMLElement;
    const action = screen.getByRole("button", { name: "Approve" });
    const center = container.querySelector(".cb-conv-center") as HTMLElement;
    const reserve = () => Number.parseFloat(center.style.getPropertyValue("--cb-composer-h"));
    Object.defineProperties(scroll, {
      scrollTop: { value: 0, writable: true },
      scrollHeight: { get: () => 900 + reserve() },
      clientHeight: { value: 400 },
    });
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 300, 400);
    let height = 50;
    composer.getBoundingClientRect = () => new DOMRect(0, 400 - height, 300, height);
    scrollTo(scroll, -200);
    act(() => resize(composer));
    expect(scroll.scrollTop).toBe(-250);
    action.getBoundingClientRect = () => new DOMRect(0, 320, 100, 20);
    action.focus();
    height = 100;
    scroll.style.scrollPaddingBottom = "100px";
    act(() => resize(composer));
    // Preserve -300 first, then center the action at 150 in the uncovered viewport.
    expect(scroll.scrollTop).toBe(-120);
    // A keyboard resize can shrink the column without touching the composer.
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 300, 300);
    action.getBoundingClientRect = () => new DOMRect(0, 200, 100, 20);
    act(() => resize(center));
    expect(scroll.scrollTop).toBe(-10);
    expect(container.querySelector('[data-part="latest"]')).toBeNull();
  });

  function ThreadWithComposer({ attached }: { attached: boolean }) {
    const follow = useFollowBottom<HTMLDivElement>();
    return (
      <div data-testid="center">
        <div
          ref={attached ? follow : null}
          data-testid="scroll"
          style={{ flexDirection: "column-reverse" }}
        >
          <div />
        </div>
        <div className="cb-conv-composer" data-testid="composer" />
      </div>
    );
  }

  it.each([false, true])(
    "keeps a detached reader still when the browser supports anchoring and compensates padding: %s",
    (compensates) => {
      const resize = stubResizeObserver();
      vi.stubGlobal("CSS", { supports: () => true });
      const { getByTestId, rerender } = render(<ThreadWithComposer attached={false} />);
      const scroll = getByTestId("scroll");
      const composer = getByTestId("composer");
      const center = getByTestId("center");
      const thread = scroll.firstElementChild as HTMLElement;
      const reserve = () =>
        Number.parseFloat(center.style.getPropertyValue("--cb-composer-h")) || 189;
      let height = 231;
      let top = -220;
      const adjustment = () => (compensates ? 189 - reserve() : 0);
      const write = vi.fn((value: number) => {
        top = value - adjustment();
      });
      Object.defineProperties(scroll, {
        scrollTop: { get: () => top + adjustment(), set: write },
        scrollHeight: { get: () => 900 + reserve() },
        clientHeight: { value: 400 },
      });
      composer.getBoundingClientRect = () => new DOMRect(0, 400 - height, 300, height);
      thread.getBoundingClientRect = () =>
        new DOMRect(0, -500 - reserve() - scroll.scrollTop, 300, 900);
      const before = thread.getBoundingClientRect().top;
      rerender(<ThreadWithComposer attached />);
      act(() => resize(composer));
      expect(thread.getBoundingClientRect().top).toBe(before);
      expect(scroll.scrollTop).toBe(-262);
      height = 189;
      act(() => resize(composer));
      expect(thread.getBoundingClientRect().top).toBe(before);
      expect(scroll.scrollTop).toBe(-220);
      expect(write).toHaveBeenCalledTimes(compensates ? 0 : 2);
    },
  );

  it("records a pre-hydration reading position before replacing the fallback reserve", () => {
    const resize = stubResizeObserver();
    vi.stubGlobal("CSS", { supports: () => false });
    const { getByTestId, rerender } = render(<ThreadWithComposer attached={false} />);
    const scroll = getByTestId("scroll");
    const composer = getByTestId("composer");
    const center = getByTestId("center");
    const reserve = () => Number.parseFloat(center.style.getPropertyValue("--cb-composer-h")) || 80;
    Object.defineProperties(scroll, {
      scrollTop: { value: -200, writable: true },
      scrollHeight: { get: () => 900 + reserve() },
      clientHeight: { value: 400 },
    });
    composer.getBoundingClientRect = () => new DOMRect(0, 270, 300, 130);
    rerender(<ThreadWithComposer attached />);
    expect(reserve()).toBe(130);
    act(() => resize(composer));
    expect(scroll.scrollTop).toBe(-250);
  });

  it("never scrolls on attach: a reader who scrolled up before hydration stays", () => {
    mockReversedLayout();
    const set = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")?.set as (
      v: number,
    ) => void;
    const spy = vi.mocked(set);
    spy.mockClear();
    render(<Thread n={10} />);
    expect(spy).not.toHaveBeenCalled();
  });

  it("within 48 px of the bottom it snaps back to the bottom as content grows", async () => {
    mockReversedLayout();
    const r = render(<Thread n={10} />);
    const el = r.getByTestId("s");
    scrollTo(el, -40);
    r.rerender(<Thread n={11} />);
    await vi.waitFor(() => expect(el.scrollTop).toBe(0));
  });

  it.each([40, 200])(
    "preserves a keyboard move %i px above the bottom before the scroll event",
    async (distance) => {
      mockReversedLayout();
      vi.stubGlobal("CSS", { supports: () => true });
      const r = render(<Thread n={10} />);
      const el = r.getByTestId("s");
      const output = document.createElement("pre");
      output.dataset.part = "tool-output";
      output.tabIndex = -1;
      el.append(output);
      el.scrollTop = -distance;
      output.focus();
      // The mutation observer runs before the pending scroll event.
      await act(async () => {});
      expect(el.scrollTop).toBe(-distance);
      scrollTo(el, 0);
      output.remove();
      await act(async () => {});
      expect(el.scrollTop).toBe(0);
    },
  );

  it("scrolled up, the visible content stays put without scroll anchoring", async () => {
    mockReversedLayout();
    vi.stubGlobal("CSS", { supports: () => false });
    const r = render(<Thread n={10} />);
    const el = r.getByTestId("s");
    scrollTo(el, -200); // 100 px from the top
    r.rerender(<Thread n={12} />); // 80 px more below
    await vi.waitFor(() => expect(el.scrollTop).toBe(-280));
    vi.unstubAllGlobals();
  });

  it("scrolled up, it leaves the position to the browser's scroll anchoring", async () => {
    mockReversedLayout();
    vi.stubGlobal("CSS", { supports: () => true });
    const r = render(<Thread n={10} />);
    const el = r.getByTestId("s");
    scrollTo(el, -200);
    r.rerender(<Thread n={12} />);
    await tick();
    expect(el.scrollTop).toBe(-200);
    vi.unstubAllGlobals();
  });
});

describe("useFollowBottom keeps the topmost visible item still when native anchoring is insufficient", () => {
  /**
   * A laid-out reversed scroller (history paging spec §6): 40 px per <p> in one wrapper, a 100 px
   * viewport at y 0; the content's top sits at -(range + scrollTop), so every <p> measures.
   */
  function mockMeasuredLayout() {
    const tops = new WeakMap<Element, number>();
    const range = (el: Element) => el.querySelectorAll("p").length * 40 - 100;
    const scroller = () => document.querySelector('[data-testid="s"]') as HTMLElement;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this.querySelectorAll("p").length * 40;
    });
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(100);
    vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
      return tops.get(this) ?? 0;
    });
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
      this: Element,
      v: number,
    ) {
      tops.set(this, Math.min(0, Math.max(v, -range(this))));
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const s = scroller();
      const contentTop = -(range(s) + (tops.get(s) ?? 0));
      const rect = (top: number, height: number) =>
        ({ top, bottom: top + height, height, left: 0, right: 0, width: 0 }) as DOMRect;
      if (this === s) return rect(0, 100);
      if (this === s.firstElementChild) return rect(contentTop, range(s) + 100);
      const i = [...s.querySelectorAll("p")].indexOf(this as HTMLParagraphElement);
      return i < 0 ? rect(0, 0) : rect(contentTop + i * 40, 40);
    });
  }
  function Thread({ before, n }: { before: number; n: number }) {
    const ref = useFollowBottom<HTMLDivElement>();
    return (
      <div ref={ref} data-testid="s" style={{ display: "flex", flexDirection: "column-reverse" }}>
        <div>
          {Array.from({ length: before + n }, (_, i) => i - before).map((id) => (
            // the items prepended above keep the others' keys
            <p key={id}>m {id}</p>
          ))}
        </div>
      </div>
    );
  }
  const scrollTo = (el: HTMLElement, top: number) => {
    el.scrollTop = top;
    el.dispatchEvent(new Event("scroll"));
  };
  const tick = () => new Promise((res) => setTimeout(res, 0));

  it("keeps the reader in place when native anchoring follows an offscreen summary", async () => {
    mockMeasuredLayout();
    vi.stubGlobal("CSS", { supports: () => true });
    try {
      const r = render(<Thread before={0} n={10} />);
      const el = r.getByTestId("s");
      const head = r.getByText("m 9");
      head.dataset.part = "process-head";
      const button = document.createElement("button");
      button.setAttribute("aria-expanded", "true");
      button.getBoundingClientRect = () => head.getBoundingClientRect();
      head.append(button);
      button.focus();
      scrollTo(el, -200);
      r.rerender(<Thread before={0} n={12} />);
      await vi.waitFor(() => expect(el.scrollTop).toBe(-280));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("history prepended above leaves the view where it was", async () => {
    mockMeasuredLayout();
    vi.stubGlobal("CSS", { supports: () => false });
    const r = render(<Thread before={0} n={10} />);
    const el = r.getByTestId("s");
    scrollTo(el, -280); // 20 px from the top: m 0 half visible
    r.rerender(<Thread before={5} n={10} />); // 200 px more above
    await tick();
    // a reversed scroller keeps the distance from the bottom: m 0 stays where it was
    expect(el.scrollTop).toBe(-280);
    vi.unstubAllGlobals();
  });

  it("content arriving below still leaves the view where it was", async () => {
    mockMeasuredLayout();
    vi.stubGlobal("CSS", { supports: () => false });
    const r = render(<Thread before={0} n={10} />);
    const el = r.getByTestId("s");
    scrollTo(el, -200);
    r.rerender(<Thread before={0} n={12} />);
    await vi.waitFor(() => expect(el.scrollTop).toBe(-280));
    vi.unstubAllGlobals();
  });
});

describe("useFollowBottom attaches again when the scroller is replaced", () => {
  it("the new conversation's center layout giving way to the thread still follows", async () => {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(100);
    const tops = new WeakMap<Element, number>();
    vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
      return tops.get(this) ?? 0;
    });
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
      this: Element,
      v: number,
    ) {
      tops.set(this, Math.min(v, 900));
    });
    const page = (fresh: boolean) => (
      <DesignProvider locale="en">
        <ConversationPage
          titleBar={titleBar}
          {...(fresh ? { newConversation: { agentName: "a" } } : {})}
          thread={<p>hi</p>}
          composer={<div>c</div>}
          right="none"
          onCloseRight={() => {}}
        />
      </DesignProvider>
    );
    const r = render(page(true));
    expect(document.querySelector(".cb-conv-scroll")?.getAttribute("data-center")).toBe("true");
    r.rerender(page(false));
    const scroll = document.querySelector(".cb-conv-scroll") as HTMLElement;
    expect(scroll.getAttribute("data-center")).toBeNull();
    // jsdom applies no stylesheet, so the scroller is not reversed here: attaching scrolls it
    // to the bottom, which proves the hook ran on the new element.
    await vi.waitFor(() => expect(scroll.scrollTop).toBe(900));
  });
});

/** A ResizeObserver whose callbacks the test fires by hand (jsdom has none): one entry per target. */
function stubResizeObserver() {
  const live = new Set<RO>();
  class RO {
    readonly targets = new Set<Element>();
    constructor(private readonly cb: (entries: { target: Element }[]) => void) {
      live.add(this);
    }
    observe(t: Element, options?: ResizeObserverOptions) {
      if (t.matches(".cb-conv-center, .cb-conv-composer")) expect(options?.box).toBe("border-box");
      this.targets.add(t);
    }
    unobserve(t: Element) {
      this.targets.delete(t);
    }
    disconnect() {
      live.delete(this);
    }
    fire(changed?: Element) {
      if (changed && !this.targets.has(changed)) return;
      this.cb(
        (changed ? [changed] : [...this.targets]).map((target) => ({
          target,
          contentRect: target.getBoundingClientRect(),
        })),
      );
    }
  }
  vi.stubGlobal("ResizeObserver", RO);
  function fire(changed?: Element) {
    for (const o of [...live]) o.fire(changed);
  }
  fire.observersOf = (node: Element) => [...live].filter((o) => o.targets.has(node));
  return fire;
}

function stubFrames() {
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  const request = vi.fn((callback: FrameRequestCallback) => {
    frames.set(++id, callback);
    return id;
  });
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  const flush = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(0);
  };
  return { request, frames, flush };
}

/** scrollHeight 400; clientHeight is mutable (the keyboard). Not reversed: jsdom has no CSS. */
function mockPlainLayout(view: { h: number }) {
  const tops = new WeakMap<Element, number>();
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(400);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => view.h);
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
    return tops.get(this) ?? 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
    this: Element,
    v: number,
  ) {
    tops.set(this, Math.max(0, Math.min(v, this.scrollHeight - view.h)));
  });
}

describe("a resize is not a scroll (the keyboard opening, a sheet closing)", () => {
  function Plain({ n, onUnseen }: { n: number; onUnseen?: (u: boolean) => void }) {
    const ref = useFollowBottom<HTMLDivElement>(onUnseen);
    return (
      <div ref={ref} data-testid="s">
        <div>
          {Array.from({ length: n }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static case
            <p key={i}>m {i}</p>
          ))}
        </div>
      </div>
    );
  }

  it("at the bottom, shrinking the scroller by 300 px keeps it at the bottom", () => {
    const view = { h: 500 };
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => view.h);
    const tops = new WeakMap<Element, number>();
    vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
      return tops.get(this) ?? 0;
    });
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
      this: Element,
      v: number,
    ) {
      tops.set(this, Math.max(0, Math.min(v, 1000 - view.h)));
    });
    const fire = stubResizeObserver();
    const r = render(<Plain n={3} />);
    const el = r.getByTestId("s");
    expect(el.scrollTop).toBe(500);
    view.h = 200;
    fire(el);
    expect(el.scrollTop).toBe(800);
    view.h = 500;
    fire();
    expect(el.scrollTop).toBe(500);
  });

  it("away from the bottom a resize neither follows nor raises the latest signal", () => {
    const view = { h: 100 };
    mockPlainLayout(view);
    const fire = stubResizeObserver();
    const onUnseen = vi.fn();
    const r = render(<Plain n={3} onUnseen={onUnseen} />);
    const el = r.getByTestId("s");
    el.scrollTop = 100;
    el.dispatchEvent(new Event("scroll"));
    view.h = 50;
    fire();
    expect(el.scrollTop).toBe(100);
    expect(onUnseen).not.toHaveBeenCalledWith(true);
  });

  /** The scroller spans 0..100; a row is below it, or above it when marked `data-above`. */
  function mockRects() {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const r = (top: number, bottom: number) =>
        ({
          top,
          bottom,
          height: bottom - top,
          width: 300,
          left: 0,
          right: 300,
          x: 0,
          y: top,
          toJSON: () => ({}),
        }) as DOMRect;
      if (this.dataset.testid === "s") return r(0, 100);
      return this.dataset.above ? r(-60, -10) : r(400, 450);
    });
  }

  it("away from the bottom, a row appended at the end raises the latest signal; scrolling back clears it", async () => {
    mockPlainLayout({ h: 100 });
    mockRects();
    stubResizeObserver();
    const onUnseen = vi.fn();
    const r = render(<Plain n={3} onUnseen={onUnseen} />);
    const el = r.getByTestId("s");
    el.scrollTop = 50;
    el.dispatchEvent(new Event("scroll"));
    r.rerender(<Plain n={4} onUnseen={onUnseen} />);
    await vi.waitFor(() => expect(onUnseen).toHaveBeenLastCalledWith(true));
    el.scrollTop = 300;
    el.dispatchEvent(new Event("scroll"));
    expect(onUnseen).toHaveBeenLastCalledWith(false);
  });

  it("batches the latest valid row heights outside resize delivery and skips unchanged styles", () => {
    const { request, flush } = stubFrames();
    const fire = stubResizeObserver();
    const r = render(<Plain n={2} />);
    const first = r.getByText("m 0");
    const second = r.getByText("m 1");
    const write = vi.spyOn(first.style, "setProperty");
    let height = 60;
    first.getBoundingClientRect = () => new DOMRect(0, 0, 300, height);
    second.getBoundingClientRect = () => new DOMRect(0, 0, 300, 50);
    fire();
    height = 80;
    fire(first);
    height = 0;
    fire(first);
    expect(write).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    flush();
    expect(first.style.getPropertyValue("contain-intrinsic-size")).toBe("none auto 80px");
    expect(second.style.getPropertyValue("contain-intrinsic-size")).toBe("none auto 50px");

    write.mockClear();
    height = 80.1;
    fire(first);
    flush();
    expect(write).not.toHaveBeenCalled();
    height = 90;
    fire(first);
    flush();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("contain-intrinsic-size", "none auto 90px");
  });

  it("drops replaced rows from the batch and cancels the frame on unmount", async () => {
    const { frames, flush } = stubFrames();
    const fire = stubResizeObserver();
    const r = render(<Plain n={1} />);
    const row = r.getByText("m 0");
    const replacement = document.createElement("p");
    row.getBoundingClientRect = () => new DOMRect(0, 0, 300, 60);
    replacement.getBoundingClientRect = row.getBoundingClientRect;
    fire(row);
    row.replaceWith(replacement);
    await Promise.resolve();
    fire(replacement);
    expect(replacement.style.getPropertyValue("content-visibility")).toBe("");
    flush();
    expect(row.style.getPropertyValue("content-visibility")).toBe("");
    expect(replacement.style.getPropertyValue("content-visibility")).toBe("auto");

    replacement.getBoundingClientRect = () => new DOMRect(0, 0, 300, 100);
    fire(replacement);
    expect(frames.size).toBe(1);
    r.unmount();
    expect(frames.size).toBe(0);
  });

  it("the intrinsic size is the content box: a padded row is not grown by its padding at each measure", async () => {
    mockPlainLayout({ h: 100 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      height: 120,
      width: 300,
      top: 0,
      bottom: 120,
      left: 0,
      right: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const { flush } = stubFrames();
    const fire = stubResizeObserver();
    const r = render(<Plain n={1} />);
    const row = r.getByTestId("s").querySelector("p") as HTMLElement;
    row.style.padding = "10px 0";
    row.style.border = "2px solid";
    fire();
    flush();
    expect(row.getAttribute("style")).toMatch(/contain-intrinsic-size:\s*none auto 96px/);
    fire();
    flush();
    expect(row.getAttribute("style")).toMatch(/contain-intrinsic-size:\s*none auto 96px/);
  });

  it("history prepended above while away raises nothing", async () => {
    mockPlainLayout({ h: 100 });
    mockRects();
    stubResizeObserver();
    const onUnseen = vi.fn();
    const r = render(<Plain n={3} onUnseen={onUnseen} />);
    const el = r.getByTestId("s");
    el.scrollTop = 50;
    el.dispatchEvent(new Event("scroll"));
    const wrapper = el.firstElementChild as HTMLElement;
    const older = document.createElement("p");
    older.dataset.above = "true";
    older.textContent = "older";
    await act(async () => {
      wrapper.prepend(older);
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(onUnseen).not.toHaveBeenCalledWith(true);
  });

  it("layout growth without a new row (an image, a block, a size swap) raises nothing", async () => {
    mockPlainLayout({ h: 100 });
    mockRects();
    const fire = stubResizeObserver();
    let height = 400;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => height);
    const onUnseen = vi.fn();
    const r = render(<Plain n={3} onUnseen={onUnseen} />);
    const el = r.getByTestId("s");
    el.scrollTop = 50;
    el.dispatchEvent(new Event("scroll"));
    height = 700;
    fire();
    await act(async () => {
      el.querySelector("p")?.append(" more text");
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(onUnseen).not.toHaveBeenCalledWith(true);
  });

  it("releasing the scroller (a switched conversation) clears the signal", async () => {
    mockPlainLayout({ h: 100 });
    mockRects();
    stubResizeObserver();
    const onUnseen = vi.fn();
    const r = render(<Plain n={3} onUnseen={onUnseen} />);
    const el = r.getByTestId("s");
    el.scrollTop = 50;
    el.dispatchEvent(new Event("scroll"));
    r.rerender(<Plain n={4} onUnseen={onUnseen} />);
    await vi.waitFor(() => expect(onUnseen).toHaveBeenLastCalledWith(true));
    r.unmount();
    expect(onUnseen).toHaveBeenLastCalledWith(false);
  });

  it.each([false, true])("observes new log rows with a nested stack: %s", async (stacked) => {
    mockPlainLayout({ h: 100 });
    mockRects();
    const { flush } = stubFrames();
    const fire = stubResizeObserver();
    const onUnseen = vi.fn();
    function Logged({ n }: { n: number }) {
      const ref = useFollowBottom<HTMLDivElement>(onUnseen);
      const messages = Array.from({ length: n }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static case
        <p key={i}>m {i}</p>
      ));
      return (
        <div ref={ref} data-testid="s">
          <div>
            <div role="log" data-testid="log">
              {stacked ? <div className="cb-stack">{messages}</div> : messages}
            </div>
          </div>
        </div>
      );
    }
    const r = render(<Logged n={2} />);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const top = this.dataset.testid === "s" ? 0 : 400;
      const bottom = this.dataset.testid === "s" ? 100 : 450;
      return {
        top,
        bottom,
        height: bottom - top,
        width: 1,
        left: 0,
        right: 1,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });
    fire();
    flush();
    const rows = r.getByTestId("log").querySelectorAll("p");
    expect(rows[0]?.style.getPropertyValue("content-visibility")).toBe("auto");
    expect((r.getByTestId("log") as HTMLElement).style.getPropertyValue("content-visibility")).toBe(
      "",
    );
    const el = r.getByTestId("s");
    el.scrollTop = 50;
    el.dispatchEvent(new Event("scroll"));
    r.rerender(<Logged n={3} />);
    await vi.waitFor(() => expect(onUnseen).toHaveBeenLastCalledWith(true));
  });

  it("thread items get content-visibility auto and their measured height after the first measure", async () => {
    mockPlainLayout({ h: 100 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      height: 120,
      width: 300,
      top: 0,
      bottom: 120,
      left: 0,
      right: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const { flush } = stubFrames();
    const fire = stubResizeObserver();
    const r = render(<Plain n={2} />);
    const items = [...r.getByTestId("s").querySelectorAll("p")] as HTMLElement[];
    // not before the first measure: a first paint is never skipped
    expect(items[0]?.style.contentVisibility ?? "").toBe("");
    fire();
    flush();
    for (const p of items) {
      expect(p.getAttribute("style")).toMatch(/content-visibility:\s*auto/);
      expect(p.getAttribute("style")).toMatch(/contain-intrinsic-size:\s*none auto 120px/);
    }
  });
});

describe("ConversationPage latest button", () => {
  const props = (thread: React.ReactNode) => (
    <DesignProvider locale="en">
      <ConversationPage
        titleBar={titleBar}
        thread={thread}
        composer={<div>c</div>}
        right="none"
        onCloseRight={() => {}}
      />
    </DesignProvider>
  );

  it("appears when a message arrives away from the bottom; one tap scrolls down and hides it", async () => {
    mockPlainLayout({ h: 100 });
    stubResizeObserver();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const scroller = this.classList.contains("cb-conv-scroll");
      const top = scroller ? 0 : 400;
      const bottom = scroller ? 100 : 450;
      return {
        top,
        bottom,
        height: bottom - top,
        width: 1,
        left: 0,
        right: 1,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });
    const r = render(props(<p>one</p>));
    const scroll = document.querySelector(".cb-conv-scroll") as HTMLElement;
    expect(screen.queryByRole("button", { name: "Latest" })).toBeNull();
    scroll.scrollTop = 50;
    fireEvent.scroll(scroll);
    r.rerender(props([<p key="a">one</p>, <p key="b">two</p>]));
    const button = await screen.findByRole("button", { name: "Latest" });
    act(() => button.click());
    expect(scroll.scrollTop).toBe(300);
    fireEvent.scroll(scroll);
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Latest" })).toBeNull());
  });
});

it("pins only a fully departed prompt without moving a detached reader or covering focus", () => {
  const resize = stubResizeObserver();
  // Model a reversed viewport with native anchoring. jsdom has no layout or negative scroll range.
  vi.stubGlobal("CSS", { supports: () => true });
  render(<style>{".cb-conv-scroll { display: flex; flex-direction: column-reverse; }"}</style>);
  const long = "very long prompt ".repeat(500);
  let bottom = 101;
  let height = 400;
  let focusTop = 105;
  let composerTop = 500;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.hasAttribute("data-prompt-key")) return new DOMRect(0, bottom - 800, 300, 800);
    if (this.matches(".cb-conv-scroll")) return new DOMRect(0, 100, 300, height);
    if (this.matches(".cb-conv-composer"))
      return new DOMRect(0, composerTop, 300, 540 - composerTop);
    if (this.matches("button")) return new DOMRect(0, focusTop, 50, 20);
    return new DOMRect(0, 100, 300, 32);
  });
  let frame: FrameRequestCallback = () => {};
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frame = cb;
    return 123;
  });
  const cancel = vi.fn();
  vi.stubGlobal("cancelAnimationFrame", cancel);
  const page = (key: string, text: string, loading = false, history = false) => (
    <DesignProvider locale="en">
      <ConversationPage
        titleBar={titleBar}
        latestPrompt={{ key, text }}
        loading={{ thread: loading }}
        thread={
          <div role="log">
            {history ? <div>earlier</div> : null}
            <div data-prompt-key={key}>original</div>
            <button type="button">action</button>
          </div>
        }
        composer={<div>composer</div>}
        right="none"
        onCloseRight={() => {}}
      />
    </DesignProvider>
  );
  const { container, rerender, unmount } = render(page("a:e1", long));
  const scroll = container.querySelector(".cb-conv-scroll") as HTMLElement;
  Object.defineProperty(scroll, "scrollTop", { value: 0, writable: true });
  scroll.scrollTop = -210;
  const move = (y: number) => {
    bottom = y;
    fireEvent.scroll(scroll);
    act(() => frame(0));
  };
  const pinned = () => container.querySelector(".cb-conv-prompt")?.textContent;
  expect(pinned()).toBeFalsy();
  move(100);
  expect(pinned()).toBe(long);
  const composer = container.querySelector(".cb-conv-composer") as HTMLElement;
  composerTop = 150;
  act(() => resize(composer));
  expect(pinned()).toBeFalsy();
  composerTop = 500;
  act(() => resize(composer));
  expect(pinned()).toBe(long);
  const overlay = container.querySelector(".cb-conv-prompt") as HTMLElement;
  expect(overlay.getAttribute("aria-hidden")).toBe("true");
  expect(overlay.children).toHaveLength(0);
  expect(scroll.contains(overlay)).toBe(false);
  expect(decls(".cb-conv-prompt")).toMatch(/white-space:\s*nowrap/);
  expect(decls(".cb-conv-prompt")).toMatch(/text-overflow:\s*ellipsis/);
  bottom = 150;
  rerender(page("a:e1", long, false, true));
  act(() => resize());
  expect(pinned()).toBeFalsy();
  move(100);
  expect(pinned()).toBe(long);
  move(1500);
  expect(pinned()).toBeFalsy();
  move(0);
  const button = screen.getByRole("button", { name: "action" });
  act(() => button.focus());
  expect(pinned()).toBeFalsy();
  focusTop = 200;
  act(() => resize());
  expect(pinned()).toBe(long);
  expect(document.activeElement).toBe(button);
  const center = container.querySelector(".cb-conv-center") as HTMLElement;
  // A short keyboard viewport lets the reserve grow even the scroller's border box.
  expect(resize.observersOf(scroll)).toHaveLength(0);
  expect(resize.observersOf(center)).toHaveLength(2);
  expect(resize.observersOf(composer)).toHaveLength(2);
  height = 40;
  act(() => resize(center));
  expect(pinned()).toBeFalsy();
  height = 400;
  move(0);
  expect(scroll.scrollTop).toBe(-210);
  expect(container.querySelector('[data-part="latest"]')).toBeNull();
  fireEvent.scroll(scroll);
  const stale = frame;
  bottom = 110;
  rerender(page("b:e1", "replacement"));
  act(() => stale(0));
  expect(pinned()).toBeFalsy();
  move(0);
  expect(pinned()).toBe("replacement");
  rerender(page("b:e2", "newest"));
  expect(pinned()).toBe("newest");
  expect(scroll.scrollTop).toBe(-210);
  height = 0;
  act(() => resize());
  expect(pinned()).toBeFalsy();
  fireEvent.scroll(scroll);
  rerender(page("b:e2", "newest", true));
  expect(pinned()).toBeFalsy();
  expect(cancel).toHaveBeenCalledWith(123);
  unmount();
  expect(resize.observersOf(center)).toHaveLength(0);
  expect(resize.observersOf(composer)).toHaveLength(0);
});

it("yields to floating Latest and center-pane focus rings while detached", async () => {
  mockPlainLayout({ h: 100 });
  const resize = stubResizeObserver();
  let latestTop = 94;
  let actionTop = 190;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.matches(".cb-conv-scroll")) return new DOMRect(0, 100, 390, 100);
    if (this.matches(".cb-conv-prompt")) return new DOMRect(16, 100, 358, 36);
    if (this.matches(".cb-conv-composer")) return new DOMRect(0, 200, 390, 80);
    if (this.closest(".cb-conv-latest")) return new DOMRect(320, latestTop, 46, 46);
    if (this.matches("button")) return new DOMRect(20, actionTop, 80, 40);
    if (this.matches("p")) return new DOMRect(0, 210, 300, 40);
    return new DOMRect(0, 0, 300, 50);
  });
  const page = (more: boolean) => (
    <DesignProvider locale="en">
      <ConversationPage
        titleBar={titleBar}
        latestPrompt={{ key: "a:e1", text: "summary" }}
        thread={
          <>
            <div data-prompt-key="a:e1">original</div>
            {more ? <p>output</p> : null}
          </>
        }
        composer={<button type="button">compose</button>}
        right="none"
        onCloseRight={() => {}}
      />
    </DesignProvider>
  );
  const { container, rerender } = render(page(false));
  const scroll = container.querySelector(".cb-conv-scroll") as HTMLElement;
  const preview = () => container.querySelector(".cb-conv-prompt")?.textContent;
  scroll.scrollTop = 50;
  fireEvent.scroll(scroll);
  expect(preview()).toBe("summary");
  rerender(page(true));
  const latest = await screen.findByRole("button", { name: "Latest" });
  expect(preview()).toBeFalsy();
  act(() => latest.focus());
  latestTop = 139;
  act(() => resize());
  expect(preview()).toBeFalsy();
  latestTop = 150;
  act(() => resize());
  expect(preview()).toBe("summary");
  expect(document.activeElement).toBe(latest);
  actionTop = 138;
  const compose = screen.getByRole("button", { name: "compose" });
  act(() => compose.focus());
  expect(preview()).toBeFalsy();
  expect(scroll.scrollTop).toBe(50);
  expect(latest.isConnected).toBe(true);
});

it("clears the focus ring when only a nested output viewport scrolls", () => {
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frame = cb;
    return 1;
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.matches(".cb-conv-scroll")) return new DOMRect(0, 100, 300, 400);
    if (this.matches(".cb-conv-prompt")) return new DOMRect(0, 100, 300, 32);
    if (this.matches(".cb-conv-composer")) return new DOMRect(0, 500, 300, 40);
    if (this.matches("button"))
      return new DOMRect(10, 180 - (this.parentElement?.scrollTop ?? 0), 80, 24);
    return new DOMRect(0, 0, 300, 50);
  });
  const { container } = render(
    <DesignProvider locale="en">
      <ConversationPage
        titleBar={titleBar}
        latestPrompt={{ key: "a:e1", text: "summary" }}
        thread={
          <>
            <div data-prompt-key="a:e1">original</div>
            <div data-testid="output">
              <button type="button">Show gap</button>
            </div>
          </>
        }
        composer={<div>composer</div>}
        right="none"
        onCloseRight={() => {}}
      />
    </DesignProvider>,
  );
  const outer = container.querySelector(".cb-conv-scroll") as HTMLElement;
  const position = outer.scrollTop;
  const output = screen.getByTestId("output");
  Object.defineProperty(output, "scrollTop", { value: 0, writable: true });
  const gap = screen.getByRole("button", { name: "Show gap" });
  const preview = () => container.querySelector(".cb-conv-prompt")?.textContent;
  act(() => gap.focus());
  expect(preview()).toBe("summary");
  const scrollOutput = (top: number) => {
    frame = undefined;
    output.scrollTop = top;
    expect(gap.getBoundingClientRect().top).toBe(180 - top);
    fireEvent.scroll(output, { bubbles: false });
    act(() => frame?.(0));
    expect(document.activeElement).toBe(gap);
    expect(outer.scrollTop).toBe(position);
  };
  scrollOutput(60);
  expect(preview()).toBeFalsy();
  scrollOutput(0);
  expect(preview()).toBe("summary");
});
