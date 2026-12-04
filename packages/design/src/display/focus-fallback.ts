import { type FocusEvent, type RefObject, useLayoutEffect, useRef } from "react";

const ENABLED =
  "button:not(:disabled), a[href], input:not(:disabled), [tabindex]:not([tabindex='-1'])";

/**
 * Keeps keyboard focus in a row whose action changes under it (an unavailable
 * row's "Ask to turn on" turning into "Request sent"): while focus was inside `region` and the
 * page lost it (a pressed button went busy, then away), focus returns to the region's next enabled
 * control, or, once the region holds none and nothing in it is busy, to `fallback` (the row's
 * status line, `tabIndex={-1}`; a card's link). Focus the person moved elsewhere is never taken
 * back. Checks after every render, so the caller passes no state.
 */
export function useFocusFallback<R extends HTMLElement>(
  fallback: () => HTMLElement | null,
): {
  region: {
    ref: RefObject<R | null>;
    onFocusCapture(): void;
    onBlurCapture(e: FocusEvent<R>): void;
  };
} {
  const ref = useRef<R | null>(null);
  const within = useRef(false);
  const onFocusCapture = () => {
    within.current = true;
  };
  // focus that moved to something real outside ends the watch; a removal or a disable (no
  // related target) keeps it, so the effect below can restore focus
  const onBlurCapture = (e: FocusEvent<R>) => {
    const to = e.relatedTarget;
    if (to instanceof Node && !e.currentTarget.contains(to)) within.current = false;
  };
  useLayoutEffect(() => {
    if (!within.current) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.isConnected) return;
    const region = ref.current;
    const next = region?.querySelector<HTMLElement>(ENABLED);
    if (next) {
      next.focus();
      return;
    }
    // a busy control (a pressed ask on its way) comes back or goes away: wait for it
    if (region?.querySelector("[aria-busy='true'], :disabled")) return;
    within.current = false;
    fallback()?.focus();
  });
  return { region: { ref, onFocusCapture, onBlurCapture } };
}
