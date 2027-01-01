import type { KeyboardEvent as ReactKey, SyntheticEvent } from "react";

// WebKit can end composition before dispatching its final key, with both IME
// flags cleared. Remember only the field involved and never cross a key release.
const ended = new WeakMap<EventTarget, number>();
function clear(e: SyntheticEvent) {
  ended.delete(e.target);
}

function finalKey(event: KeyboardEvent) {
  if (!event.target) return false;
  const end = ended.get(event.target);
  ended.delete(event.target);
  return (
    end !== undefined &&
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
  if (composing(event)) {
    // Leave the browser default intact so it can commit the candidate.
    e.stopPropagation();
    return;
  }
  const newline =
    event.shiftKey &&
    e.target instanceof Element &&
    e.target.matches('textarea, [contenteditable="true"]');
  if (finalKey(event) || (event.repeat && event.key === "Enter" && !newline)) {
    e.preventDefault();
    e.stopPropagation();
  }
}

export const activationKeys = {
  onCompositionEndCapture(e: SyntheticEvent) {
    if (e.nativeEvent.type === "compositionend") ended.set(e.target, e.timeStamp);
  },
  onKeyUpCapture: clear,
  onBlurCapture: clear,
  onKeyDownCapture: guardActivation,
};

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
