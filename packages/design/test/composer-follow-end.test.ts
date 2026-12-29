import { expect, it, vi } from "vitest";
import { followDraftEnd } from "../src/conversation/composer-editor/follow-end";

function withComposition(run: (input: HTMLElement, resize: () => void) => void) {
  // Isolate the follower from Lexical's own scroll-to-selection on commit.
  let resize = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const input = document.createElement("div");
  input.tabIndex = 0;
  input.textContent = "draft";
  document.body.append(input);
  input.focus();
  document.getSelection()?.collapse(input, 1);
  Object.defineProperties(input, {
    scrollHeight: { value: 520 },
    clientHeight: { configurable: true, value: 120 },
    clientWidth: { configurable: true, value: 600 },
  });
  input.scrollTop = 400;
  const disconnect = followDraftEnd(input);
  try {
    input.dispatchEvent(new CompositionEvent("compositionstart"));
    run(input, resize);
  } finally {
    disconnect();
    input.remove();
    vi.unstubAllGlobals();
  }
}

it("does not force the bottom after scrollback during an IME resize", () => {
  withComposition((input, resize) => {
    Object.defineProperty(input, "clientWidth", { value: 320 });
    resize();
    input.scrollTop = 36;
    input.dispatchEvent(new Event("scroll"));
    input.dispatchEvent(new CompositionEvent("compositionend"));
    resize();
    expect(input.scrollTop).toBe(36);
  });
});

it("keeps following after a grow and shrink coalesce during composition", () => {
  withComposition((input, resize) => {
    // A taller viewport clamped scrollTop before the observer saw the final shorter height.
    input.scrollTop = 380;
    Object.defineProperty(input, "clientHeight", { value: 80 });
    resize();
    expect(input.scrollTop).toBe(380);
    input.dispatchEvent(new CompositionEvent("compositionend"));
    resize();
    expect(input.scrollTop).toBeGreaterThanOrEqual(440);
  });
});

it("recognizes a clamped offset when composition ends before resize delivery", () => {
  withComposition((input, resize) => {
    input.scrollTop = 380;
    Object.defineProperty(input, "clientHeight", { value: 80 });
    input.dispatchEvent(new CompositionEvent("compositionend"));
    resize();
    expect(input.scrollTop).toBeGreaterThanOrEqual(440);
  });
});

it.each(["touchmove", "wheel"])("keeps %s scrollback before resize delivery", (event) => {
  withComposition((input, resize) => {
    Object.defineProperty(input, "clientHeight", { value: 80 });
    input.dispatchEvent(new Event(event));
    input.scrollTop = 36;
    input.dispatchEvent(new Event("scroll"));
    resize();
    input.dispatchEvent(new CompositionEvent("compositionend"));
    resize();
    expect(input.scrollTop).toBe(36);
  });
});

it("expires a gesture that did not scroll before the keyboard resized", () => {
  let nextFrame = () => {};
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    nextFrame = callback;
    return 1;
  });
  withComposition((input, resize) => {
    input.dispatchEvent(new Event("touchmove"));
    nextFrame();
    input.scrollTop = 380;
    Object.defineProperty(input, "clientHeight", { value: 80 });
    resize();
    input.dispatchEvent(new CompositionEvent("compositionend"));
    resize();
    expect(input.scrollTop).toBeGreaterThanOrEqual(440);
  });
});
