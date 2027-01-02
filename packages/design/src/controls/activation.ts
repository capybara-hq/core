import { type KeyboardEvent as ReactKey, type SyntheticEvent, useEffect, useRef } from "react";
import { isTouchPointer } from "../shell/pointer";

// WebKit can end composition before dispatching its final key, with both IME
// flags cleared. Remember only the field involved and never cross a key release.
const ended = new WeakMap<EventTarget, number>();
// When keydown came first, the IME already consumed Enter. The next press is fresh.
const confirmed = new WeakSet<EventTarget>();
// A textarea can turn Enter into an action by preventing the first native newline.
const firstEnter = new WeakMap<EventTarget, KeyboardEvent>();
function clear(e: SyntheticEvent | Event) {
  if (!e.target) return;
  confirmed.delete(e.target);
  ended.delete(e.target);
  firstEnter.delete(e.target);
}

function finalKey(event: KeyboardEvent) {
  if (!event.target) return false;
  const end = ended.get(event.target);
  ended.delete(event.target);
  return (
    end !== undefined &&
    event.timeStamp >= end &&
    event.timeStamp - end <= 32 &&
    (event.key === "Enter" || event.key === "Escape")
  );
}

function composing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229;
}

/** Capture before native activation, Lexical, cmdk or a menu can handle the key. */
export function guardActivation(e: ReactKey) {
  const event = e.nativeEvent;
  confirmed.delete(e.target);
  if (composing(event)) {
    if (event.key === "Enter") confirmed.add(e.target);
    // Leave the browser default intact so it can commit the candidate.
    e.stopPropagation();
    return;
  }
  if (event.key === "Enter" && !event.repeat && e.target instanceof HTMLTextAreaElement) {
    firstEnter.set(e.target, event);
  }
  const held =
    event.repeat && (event.key === "Escape" || (event.key === "Enter" && !newline(event)));
  if (finalKey(event) || held) {
    e.preventDefault();
    e.stopPropagation();
  }
}

/** Rows activate on keydown for Space too. Nested controls own their keys. */
export function guardRowActivation(e: ReactKey) {
  if (e.target !== e.currentTarget) return;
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
  onCompositionStartCapture: clear,
  onCompositionEndCapture(e: SyntheticEvent) {
    if (e.nativeEvent.type !== "compositionend") return;
    if (confirmed.has(e.target)) ended.delete(e.target);
    else ended.set(e.target, e.timeStamp);
  },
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
    const end = (event: CompositionEvent) => {
      if (event.target) ended.set(event.target, event.timeStamp);
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !callback.current) return;
      if (event.key !== "Escape") {
        if (event.target) ended.delete(event.target);
        return;
      }
      if (composing(event) || event.repeat) return;
      event.preventDefault();
      if (!finalKey(event)) callback.current();
    };
    document.addEventListener("compositionend", end, true);
    document.addEventListener("keyup", clear, true);
    document.addEventListener("blur", clear, true);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("compositionend", end, true);
      document.removeEventListener("keyup", clear, true);
      document.removeEventListener("blur", clear, true);
      document.removeEventListener("keydown", key);
    };
  }, [active]);
}

// Radix handles Escape at document capture, before the field's own handlers.
// A veto from the drawer can leave the key for an inline rename or filter.
export function overlayEscape(event: KeyboardEvent, veto?: (event: KeyboardEvent) => void) {
  if (composing(event) || finalKey(event) || event.repeat) {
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
