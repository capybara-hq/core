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
  const frame = useRef<number | null>(null);
  const clearFrame = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);
  useEffect(() => {
    setTouch(isTouchPointer());
    return clearFrame;
  }, [clearFrame]);
  function release() {
    clearFrame();
    setHolding(false);
  }
  return {
    touch,
    suggested: idle && !holding ? suggestion : undefined,
    dismissSuggestion,
    handlers: {
      onTouchStartCapture() {
        clearFrame();
        if (!idle || !suggestion) setHolding(true);
      },
      onTouchCancelCapture: release,
      onTouchEndCapture(event: TouchEvent) {
        // A drag or long press need not produce a click.
        if (holding && !event.touches.length) frame.current = requestAnimationFrame(release);
      },
      onClickCapture: holding ? release : undefined,
    },
  };
}
