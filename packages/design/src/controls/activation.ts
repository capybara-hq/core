import { type KeyboardEvent as ReactKey, type SyntheticEvent, useEffect, useRef } from "react";
import { isTouchPointer } from "../shell/pointer";

// A textarea can turn Enter into an action by preventing the first native newline.
const firstEnter = new WeakMap<EventTarget, KeyboardEvent>();
function clear(e: SyntheticEvent) {
  firstEnter.delete(e.target);
}

// WebKit can deliver the confirmation after compositionend with only keyCode 229.
export function isCompositionKey(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229;
}

/** Capture before native activation, Lexical, cmdk or a menu can handle the key. */
export function guardActivation(e: ReactKey) {
  const event = e.nativeEvent;
  if (isCompositionKey(event)) {
    // Leave the browser default intact so it can commit the candidate.
    e.stopPropagation();
    return;
  }
  if (event.key === "Enter" && !event.repeat && e.target instanceof HTMLTextAreaElement) {
    firstEnter.set(e.target, event);
  }
  const held =
    event.repeat && (event.key === "Escape" || (event.key === "Enter" && !newline(event)));
  if (held) {
    e.preventDefault();
    e.stopPropagation();
  }
}

/** Rows activate on keydown for Space too. Nested controls own their keys. */
export function guardRowActivation(e: ReactKey) {
  if (e.target === e.currentTarget) guardItemActivation(e);
}

export function guardItemActivation(e: ReactKey) {
  guardActivation(e);
  if (e.key === " " && e.repeat && !e.isPropagationStopped()) {
    e.preventDefault();
    e.stopPropagation();
  }
}

function newline(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || !(event.target instanceof Element)) return false;
  const field = event.target.closest(
    'textarea, [contenteditable="true"], [contenteditable="plaintext-only"]',
  );
  if (!field) return false;
  if (firstEnter.get(field)?.defaultPrevented) return false;
  if (!field.matches('[data-part="composer-input"]')) return true;
  return event.shiftKey || (isTouchPointer() && field.getAttribute("aria-expanded") !== "true");
}

/** Spread on a field before its onKeyDown handler for Enter or Escape actions. */
export const activationKeys = {
  onKeyUpCapture: clear,
  onBlurCapture: clear,
  onKeyDownCapture: guardActivation,
};

/** Full panels and table selection listen outside React, including over ordinary text fields. */
export function useEscapeKey(active: boolean, onEscape: (() => void) | undefined) {
  const callback = useRef(onEscape);
  callback.current = onEscape;
  useEffect(() => {
    if (!active) return;
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !callback.current) return;
      if (isCompositionKey(event) || event.repeat) return;
      event.preventDefault();
      callback.current();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [active]);
}

// Radix handles Escape at document capture, before the field's own handlers.
// A veto from the drawer can leave the key for an inline rename or filter.
export function overlayEscape(event: KeyboardEvent, veto?: (event: KeyboardEvent) => void) {
  if (isCompositionKey(event) || event.repeat) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  // An inline composer menu has no Radix layer of its own.
  if (
    event.target instanceof Element &&
    event.target.closest(
      '[data-part="composer-input"][aria-expanded="true"], [data-part="composer-picker-panel"]',
    )
  ) {
    event.preventDefault();
    return;
  }
  veto?.(event);
  if (!event.defaultPrevented) event.stopPropagation();
}

export const overlayKeys = {
  ...activationKeys,
  onEscapeKeyDown: overlayEscape,
  onKeyDown(e: ReactKey) {
    // React portals still bubble up the component tree to the underlying page.
    if (e.key === "Enter" || e.key === "Escape") e.stopPropagation();
  },
};
