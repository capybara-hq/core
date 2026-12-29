import { expect, it, vi } from "vitest";
import { followDraftEnd } from "../src/conversation/composer-editor/follow-end";

it("does not force the bottom after scrollback during an IME resize", () => {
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
    clientHeight: { value: 120 },
    clientWidth: { configurable: true, value: 600 },
  });
  input.scrollTop = 400;
  const disconnect = followDraftEnd(input);
  try {
    input.dispatchEvent(new CompositionEvent("compositionstart"));
    Object.defineProperty(input, "clientWidth", { value: 320 });
    resize();
    input.scrollTop = 36;
    input.dispatchEvent(new Event("scroll"));
    input.dispatchEvent(new CompositionEvent("compositionend"));
    resize();
    expect(input.scrollTop).toBe(36);
  } finally {
    disconnect();
    input.remove();
    vi.unstubAllGlobals();
  }
});
