import { type TouchEvent, useCallback, useEffect, useRef, useState } from "react";
import { isTouchPointer } from "../shell/pointer";
import type { ComposerBoxProps } from "./composer";

// In the compact composer a new suggestion row moves the controls up. Chromium hit-tests the
// compatibility click again after touchend, so even a tap that starts and ends on the meter
// could otherwise activate "Use suggestion". Keep an existing offer interactive throughout.
export function useComposerSuggestion(suggestion: ComposerBoxProps["suggestion"], idle: boolean) {
  // The suggestion ends once per offer: a fill, an edit and a paste may all report it (an edit
  // made inside a key's handling reaches onChange after the key).
  const dismissed = useRef<string | null>(null);
  useEffect(() => {
    if (!suggestion) dismissed.current = null;
  }, [suggestion]);
  const dismissSuggestion = () => {
    if (!suggestion || dismissed.current === suggestion.text) return;
    dismissed.current = suggestion.text;
    suggestion.onDismiss();
  };

  // Read after mounting so the server render and hydration agree.
  const [touch, setTouch] = useState(false);
  const [holding, setHolding] = useState(false);
  // Only touches that started in this composer will send us an end or cancel event.
  const contacts = useRef(new Set<number>());
  const mouse = useRef<AbortController | null>(null);
  const frame = useRef<number | null>(null);
  const clearFrame = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    mouse.current?.abort();
    mouse.current = null;
  }, []);
  useEffect(() => {
    setTouch(isTouchPointer());
    return clearFrame;
  }, [clearFrame]);
  function release() {
    clearFrame();
    if (!contacts.current.size) setHolding(false);
  }
  function finish(event: TouchEvent) {
    for (const contact of Array.from(event.changedTouches)) {
      contacts.current.delete(contact.identifier);
    }
    if (!holding || contacts.current.size) return;
    // A drag or long press need not produce a click.
    if (event.type === "touchcancel") release();
    else frame.current = requestAnimationFrame(release);
  }
  return {
    touch,
    suggested: idle && !holding ? suggestion : undefined,
    dismissSuggestion,
    handlers: {
      onTouchStartCapture(event: TouchEvent) {
        clearFrame();
        for (const contact of Array.from(event.changedTouches)) {
          contacts.current.add(contact.identifier);
        }
        if (!idle || !suggestion) setHolding(true);
      },
      onTouchCancelCapture: finish,
      onTouchEndCapture: finish,
      onMouseDownCapture() {
        // Chromium can paint between the compatibility mousedown and mouseup. Resume the
        // no-click fallback only after mouseup, even if it lands outside the composer.
        if (frame.current === null) return;
        clearFrame();
        mouse.current = new AbortController();
        const options = { capture: true, once: true, signal: mouse.current.signal };
        window.addEventListener(
          "mouseup",
          () => {
            frame.current = requestAnimationFrame(release);
          },
          options,
        );
        window.addEventListener("blur", release, { once: true, signal: mouse.current.signal });
      },
      onClickCapture: holding ? release : undefined,
    },
  };
}
