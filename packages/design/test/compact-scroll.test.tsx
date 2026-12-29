// The compact one scroller (responsive system spec §2.6, D7; design spec §6.65): the scrolled
// title (`titleAway`) and the quick-return bar (`barHidden`), read from one passive scroll listener
// at most once per frame, compact only.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCompactScroll } from "../src/index";
import { matchMediaFor } from "./width";

const realMatchMedia = window.matchMedia;
let frames: FrameRequestCallback[] = [];
beforeEach(() => {
  frames = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
  vi.restoreAllMocks();
});

/** Runs the frames requested so far. */
function flushFrames() {
  const due = frames;
  frames = [];
  act(() => {
    for (const cb of due) cb(0);
  });
}

/**
 * A scroller 600 px high whose content is `content` px high, with a title whose bottom sits 120 px
 * below the content's top and a quick-return bar after it that sticks at the scroller's top once
 * scrolled past (its offsetTop and rectangle follow `scrollTop` then); the rectangles follow
 * `scrollTop`.
 */
function page(content = 2000) {
  const scroller = document.createElement("div");
  const title = document.createElement("h1");
  const bar = document.createElement("div");
  scroller.append(title, bar);
  document.body.append(scroller);
  let top = 0;
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = v;
    },
  });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => content });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 600 });
  // sticky: once stuck, the bar's offset moves with the scroll
  Object.defineProperty(bar, "offsetTop", { configurable: true, get: () => Math.max(130, top) });
  bar.getBoundingClientRect = () => ({ top: Math.max(130 - top, 0) }) as DOMRect;
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect;
  title.getBoundingClientRect = () => ({ top: 80 - top, bottom: 120 - top }) as DOMRect;
  /** A person's scroll (a wheel first); `programmatic`: a scroll with no gesture (a restore). */
  const scrollTo = (v: number, programmatic = false) => {
    if (!programmatic) scroller.dispatchEvent(new Event("wheel"));
    top = v;
    scroller.dispatchEvent(new Event("scroll"));
  };
  return { scroller, els: { scroller, title, bar }, scrollTo };
}

let seen: { titleAway: boolean; barHidden: boolean } = { titleAway: false, barHidden: false };
function Probe(props: {
  scroller: HTMLElement | null;
  title: HTMLElement | null;
  bar?: HTMLElement | null;
}) {
  seen = useCompactScroll(props.scroller, props.title, props.bar);
  return null;
}

describe("useCompactScroll", () => {
  it("useCompactScroll reports titleAway past the title", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    const listen = vi.spyOn(p.scroller, "addEventListener");
    render(<Probe {...p.els} />);
    expect(seen.titleAway).toBe(false);
    expect(listen).toHaveBeenCalledWith("scroll", expect.any(Function), { passive: true });

    p.scrollTo(60);
    flushFrames();
    expect(seen.titleAway).toBe(false);
    p.scrollTo(130);
    flushFrames();
    expect(seen.titleAway).toBe(true);
    p.scrollTo(10);
    flushFrames();
    expect(seen.titleAway).toBe(false);
  });

  it("titleAway counts the floating row (--cb-float-row on the scroller)", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    p.scroller.style.setProperty("--cb-float-row", "56px");
    render(<Probe {...p.els} />);
    p.scrollTo(60);
    flushFrames();
    expect(seen.titleAway).toBe(false);
    // the title's bottom (120 - 64 = 56) reaches the row's bottom edge
    p.scrollTo(64);
    flushFrames();
    expect(seen.titleAway).toBe(true);
  });

  it("a calc() floating row is resolved by a probe", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    p.scroller.style.setProperty("--cb-float-row", "calc(8px + 48px)");
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return { height: this.style.height.includes("--cb-float-row") ? 56 : 0 } as DOMRect;
    });
    render(<Probe {...p.els} />);
    p.scrollTo(64);
    flushFrames();
    expect(seen.titleAway).toBe(true);
    expect(p.scroller.children).toHaveLength(2);
  });

  it("reads the scroll once per frame", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    render(<Probe {...p.els} />);
    p.scrollTo(50);
    p.scrollTo(100);
    p.scrollTo(150);
    expect(frames).toHaveLength(1);
    flushFrames();
    expect(seen.titleAway).toBe(true);
    p.scrollTo(160);
    expect(frames).toHaveLength(1);
  });

  it("barHidden on scroll down, shown on scroll up", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    render(<Probe {...p.els} />);
    // above the title's bottom a scroll down keeps it
    p.scrollTo(40);
    flushFrames();
    expect(seen.barHidden).toBe(false);
    p.scrollTo(300);
    flushFrames();
    expect(seen.barHidden).toBe(true);
    p.scrollTo(290);
    flushFrames();
    expect(seen.barHidden).toBe(false);
    p.scrollTo(400);
    flushFrames();
    expect(seen.barHidden).toBe(true);
  });

  it("a stuck sticky bar still hides on scroll down", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    render(<Probe {...p.els} />);
    p.scrollTo(500);
    flushFrames();
    p.scrollTo(450);
    flushFrames();
    expect(seen.barHidden).toBe(false);
    // stuck: its offsetTop is 450 now and follows the scroll
    p.scrollTo(470);
    flushFrames();
    expect(seen.barHidden).toBe(true);
  });

  it("an overscroll bounce past the end does not bring the bar back", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    render(<Probe {...p.els} />);
    p.scrollTo(1400);
    flushFrames();
    expect(seen.barHidden).toBe(true);
    // a rubber band past the end (max 1400) settles back to the end
    p.scrollTo(1460);
    flushFrames();
    p.scrollTo(1400);
    flushFrames();
    expect(seen.barHidden).toBe(true);
  });

  it("without a bar nothing is hidden", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    render(<Probe scroller={p.els.scroller} title={p.els.title} />);
    p.scrollTo(500);
    flushFrames();
    expect(seen.barHidden).toBe(false);
    expect(seen.titleAway).toBe(true);
  });

  it("short content never hides the bar", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page(600);
    render(<Probe {...p.els} />);
    // an elastic overscroll on content that fits still fires scroll events
    p.scrollTo(120);
    flushFrames();
    expect(seen.barHidden).toBe(false);
  });

  it("titleAway follows restored scroll", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    // back from a detail: the list's scroller is already at its old position when the page mounts
    p.scroller.scrollTop = 900;
    render(<Probe {...p.els} />);
    // read before paint (a layout effect), with no frame in between
    expect(frames).toHaveLength(0);
    expect(seen.titleAway).toBe(true);
    // a restore lands on the bar shown: only a scroll down hides it
    expect(seen.barHidden).toBe(false);
    p.scrollTo(950);
    flushFrames();
    expect(seen.barHidden).toBe(true);
  });

  it("a programmatic restore after mount keeps the bar shown", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    render(<Probe {...p.els} />);
    p.scrollTo(900, true);
    flushFrames();
    expect(seen).toEqual({ titleAway: true, barHidden: false });
    p.scrollTo(950);
    flushFrames();
    expect(seen.barHidden).toBe(true);
  });

  it("a scroller that mounts later or is replaced is watched, the old one let go", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const { rerender } = render(<Probe scroller={null} title={null} bar={null} />);
    const p = page();
    p.scroller.scrollTop = 900;
    rerender(<Probe {...p.els} />);
    expect(seen.titleAway).toBe(true);
    const q = page();
    rerender(<Probe {...q.els} />);
    expect(seen.titleAway).toBe(false);
    p.scrollTo(1000);
    expect(frames).toHaveLength(0);
    q.scrollTo(300);
    flushFrames();
    expect(seen).toEqual({ titleAway: true, barHidden: true });
  });

  it("no-op at 768", () => {
    window.matchMedia = matchMediaFor(768).matchMedia;
    const p = page();
    p.scroller.scrollTop = 900;
    const listen = vi.spyOn(p.scroller, "addEventListener");
    render(<Probe {...p.els} />);
    p.scrollTo(1000);
    expect(frames).toHaveLength(0);
    expect(listen).not.toHaveBeenCalled();
    expect(seen).toEqual({ titleAway: false, barHidden: false });
  });

  it("leaving compact resets both", () => {
    const mm = matchMediaFor(390);
    window.matchMedia = mm.matchMedia;
    const p = page();
    render(<Probe {...p.els} />);
    p.scrollTo(500);
    flushFrames();
    expect(seen).toEqual({ titleAway: true, barHidden: true });
    act(() => mm.resize(768));
    expect(seen).toEqual({ titleAway: false, barHidden: false });
  });

  it.each([
    { top: 50, height: 32, delta: -58 },
    { top: 200, height: 32, delta: 0 },
    { top: 700, height: 32, delta: 240 },
    { top: 300, height: 600, delta: 192 },
  ])(
    "widening reveals the focused field at $top without moving a visible one",
    ({ top, height, delta }) => {
      const mm = matchMediaFor(390);
      window.matchMedia = mm.matchMedia;
      const p = page();
      p.scroller.className = "cb-template";
      const body = document.createElement("div");
      body.className = "cb-body-content";
      body.style.fontSize = "16px";
      const input = document.createElement("textarea");
      body.append(input);
      p.scroller.append(body);
      Object.defineProperty(body, "clientHeight", { value: 400 });
      body.getBoundingClientRect = () => new DOMRect(0, 100, 300, 400);
      input.getBoundingClientRect = () => new DOMRect(0, top, 300, height);
      render(<Probe {...p.els} />);
      input.focus();
      body.scrollTop = 100;
      act(() => mm.resize(720));
      expect(document.activeElement).toBe(input);
      expect(body.scrollTop).toBe(100 + delta);
      p.scroller.remove();
    },
  );

  it.each([
    { role: "combobox", left: 0, delta: -38 },
    { role: "slider", left: 0, delta: -38 },
    { role: "textbox", left: 0, delta: -38 },
    { role: "textbox", left: 320, delta: 0 },
  ])("reveals a $role behind a sticky navigation at $left", ({ role, left, delta }) => {
    const mm = matchMediaFor(390);
    window.matchMedia = mm.matchMedia;
    const p = page();
    p.scroller.className = "cb-template";
    const body = document.createElement("div");
    body.className = "cb-body-content";
    body.style.fontSize = "16px";
    const nav = document.createElement("nav");
    nav.className = "cb-settings-nav";
    nav.style.position = "sticky";
    nav.getBoundingClientRect = () => new DOMRect(left, 100, 300, 40);
    const tag = { textbox: "input", combobox: "button", slider: "div" };
    const field = document.createElement(tag[role as keyof typeof tag]);
    field.setAttribute("role", role);
    field.tabIndex = 0;
    field.getBoundingClientRect = () => new DOMRect(20, 110, 180, 32);
    body.append(nav, field);
    p.scroller.append(body);
    Object.defineProperty(body, "clientHeight", { value: 400 });
    body.getBoundingClientRect = () => new DOMRect(0, 100, 600, 400);
    render(<Probe {...p.els} />);
    field.focus();
    body.scrollTop = 100;
    act(() => mm.resize(720));
    expect(document.activeElement).toBe(field);
    expect(body.scrollTop).toBe(100 + delta);
    p.scroller.remove();
  });

  it("reveals the focused input above the wrapped settings footer", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    p.scroller.className = "cb-template";
    p.scroller.style.fontSize = "16px";
    const group = document.createElement("div");
    group.className = "cb-skeleton-group";
    const input = document.createElement("input");
    const footer = document.createElement("section");
    footer.className = "cb-actionrow";
    input.getBoundingClientRect = () => new DOMRect(0, 530, 200, 44);
    footer.getBoundingClientRect = () => new DOMRect(0, 548, 390, 52);
    group.append(input, footer);
    p.scroller.append(group);
    render(<Probe {...p.els} />);
    input.focus();
    expect(p.scroller.scrollTop).toBe(34);
    p.scroller.remove();
  });

  it("reveals a field above the floating title when the compact scroll position returns", () => {
    const mm = matchMediaFor(720);
    window.matchMedia = mm.matchMedia;
    const p = page();
    p.scroller.className = "cb-template";
    p.scroller.style.setProperty("--cb-float-row", "44px");
    p.scroller.style.fontSize = "16px";
    const body = document.createElement("div");
    body.className = "cb-body-content";
    const input = document.createElement("input");
    body.append(input);
    p.scroller.append(body);
    p.scroller.scrollTop = 250;
    input.getBoundingClientRect = () => new DOMRect(0, 260 - p.scroller.scrollTop, 200, 44);
    render(<Probe {...p.els} />);
    input.focus();
    act(() => mm.resize(390));
    expect(input.getBoundingClientRect().top).toBe(52);
    expect(document.activeElement).toBe(input);
    p.scroller.remove();
  });

  it.each([
    { shell: "web", x: 280, bottom: 592 },
    { shell: "desktop", x: 280, bottom: 520 },
    { shell: "desktop", x: 10, bottom: 592 },
  ])("keeps the focused menu at x=$x visible on compact $shell", ({ shell, x, bottom }) => {
    const mm = matchMediaFor(1440);
    window.matchMedia = mm.matchMedia;
    const p = page();
    p.scroller.className = "cb-template";
    p.scroller.style.fontSize = "16px";
    const body = document.createElement("div");
    body.className = "cb-body-content";
    const trigger = document.createElement("button");
    trigger.dataset.cbTrigger = "menu";
    body.append(trigger);
    p.scroller.append(body);
    p.scroller.dataset.fab = "true";
    const action = document.createElement("div");
    action.dataset.headPrimary = "true";
    const button = document.createElement("button");
    button.className = "cb-btn";
    button.style.bottom = "16px";
    button.getBoundingClientRect = () => new DOMRect(248, 528, 56, 56);
    action.append(button);
    p.scroller.append(action);
    const root = document.documentElement;
    const previous = root.dataset.shell;
    root.dataset.shell = shell;
    let resize = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: () => void) {}
        observe(element: Element) {
          if (element === p.scroller) resize = this.callback;
        }
        disconnect() {}
      },
    );
    try {
      trigger.getBoundingClientRect = () => new DOMRect(x, 636 - p.scroller.scrollTop, 24, 24);
      render(<Probe {...p.els} />);
      trigger.focus();
      const compactRect = p.scroller.getBoundingClientRect;
      p.scroller.getBoundingClientRect = () => new DOMRect(0, 0, 320, 900);
      act(() => mm.resize(320));
      expect(p.scroller.scrollTop).toBe(0);
      p.scroller.getBoundingClientRect = compactRect;
      resize();
      expect(trigger.getBoundingClientRect().bottom).toBe(bottom);
      expect(document.activeElement).toBe(trigger);
    } finally {
      vi.unstubAllGlobals();
      if (previous === undefined) delete root.dataset.shell;
      else root.dataset.shell = previous;
      p.scroller.remove();
    }
  });

  it("keeps a restored menu trigger below the sticky list bar", () => {
    const mm = matchMediaFor(720);
    window.matchMedia = mm.matchMedia;
    const p = page();
    p.scroller.className = "cb-template";
    p.scroller.style.fontSize = "16px";
    const bar = document.createElement("div");
    bar.className = "cb-list-compact-bar";
    bar.style.position = "sticky";
    bar.getBoundingClientRect = () => new DOMRect(0, 0, 320, 52);
    const body = document.createElement("div");
    body.className = "cb-body-content";
    const trigger = document.createElement("button");
    trigger.dataset.cbTrigger = "menu";
    body.append(trigger);
    p.scroller.append(bar, body);
    p.scroller.scrollTop = 250;
    trigger.getBoundingClientRect = () => new DOMRect(288, 258 - p.scroller.scrollTop, 24, 24);
    render(<Probe {...p.els} />);
    trigger.focus();
    act(() => mm.resize(320));
    expect(trigger.getBoundingClientRect().top).toBe(60);
    p.scroller.remove();
  });

  it("accounts for a header reflow after switching to the wider body", () => {
    const mm = matchMediaFor(390);
    window.matchMedia = mm.matchMedia;
    const p = page();
    p.scroller.className = "cb-template";
    const body = document.createElement("div");
    body.className = "cb-body-content";
    body.style.fontSize = "16px";
    const input = document.createElement("input");
    body.append(input);
    p.scroller.append(body);
    let bottom = 760;
    Object.defineProperty(body, "clientHeight", { get: () => bottom - 126 });
    body.getBoundingClientRect = () => new DOMRect(0, 126, 300, bottom - 126);
    input.getBoundingClientRect = () => new DOMRect(0, 700 - body.scrollTop, 300, 44);
    render(<Probe {...p.els} />);
    input.focus();
    let resize = () => {};
    const disconnect = vi.fn();
    const observe = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          resize = cb;
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
    try {
      act(() => mm.resize(600));
      expect(body.scrollTop).toBe(0);
      expect(observe).toHaveBeenCalledWith(body);
      bottom = 739;
      resize();
      expect(body.scrollTop).toBe(13);
      input.blur();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
    p.scroller.remove();
  });

  it("does not scroll on wide mount or when the page title changes", () => {
    window.matchMedia = matchMediaFor(720).matchMedia;
    const p = page();
    p.scroller.className = "cb-template";
    const body = document.createElement("div");
    body.className = "cb-body-content";
    const input = document.createElement("input");
    body.append(input);
    p.scroller.append(body);
    Object.defineProperty(body, "clientHeight", { value: 400 });
    body.getBoundingClientRect = () => new DOMRect(0, 100, 300, 400);
    input.getBoundingClientRect = () => new DOMRect(0, 700, 300, 32);
    input.focus();
    const { rerender } = render(<Probe {...p.els} />);
    expect(body.scrollTop).toBe(0);
    body.scrollTop = 40;
    rerender(<Probe {...p.els} title={null} />);
    expect(body.scrollTop).toBe(40);
    p.scroller.remove();
  });

  it("a scroller that goes away while compact resets both", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    const { rerender } = render(<Probe {...p.els} />);
    p.scrollTo(500);
    flushFrames();
    expect(seen).toEqual({ titleAway: true, barHidden: true });
    rerender(<Probe scroller={null} title={p.els.title} bar={p.els.bar} />);
    expect(seen).toEqual({ titleAway: false, barHidden: false });
  });

  it("the floating row is read again when the window resizes", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    render(<Probe {...p.els} />);
    p.scrollTo(64);
    flushFrames();
    expect(seen.titleAway).toBe(false);
    // the shell's row grows (a safe-area inset after a rotation): 56 px from now on
    p.scroller.style.setProperty("--cb-float-row", "56px");
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    flushFrames();
    expect(seen.titleAway).toBe(true);
  });

  it("typing is no scroll gesture; a navigation key outside a field is", () => {
    window.matchMedia = matchMediaFor(390).matchMedia;
    const p = page();
    const field = document.createElement("input");
    document.body.append(field);
    render(<Probe {...p.els} />);
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    p.scrollTo(900, true);
    flushFrames();
    expect(seen).toEqual({ titleAway: true, barHidden: false });
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
    p.scrollTo(1200, true);
    flushFrames();
    expect(seen.barHidden).toBe(true);
    field.remove();
  });
});
