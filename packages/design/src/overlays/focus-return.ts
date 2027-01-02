import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import { overlayKeys } from "../controls/activation";
import { isTouchPointer } from "../shell/pointer";
import { clickedOpener, isPageFocus } from "./quiet-focus";

// Menu items disappear when their action opens an overlay. Follow the labelled-by
// links across portalled submenus while the original trigger is still identifiable.
function focusOrigin() {
  let active = document.activeElement;
  if (isPageFocus(active)) active = clickedOpener() ?? active;
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  let menu = active.closest('[data-cap-part="menu"]');
  const seen = new Set<Element>();
  while (menu && !seen.has(menu)) {
    seen.add(menu);
    const id = menu.getAttribute("aria-labelledby");
    const trigger = id && document.getElementById(id);
    if (!trigger) break;
    // ConvMenu uses a labelled popup button without the generic Menu styling marker.
    menu = trigger.closest('[data-cap-part="menu"]');
    if (
      trigger.dataset.cbTrigger === "menu" ||
      (!menu && trigger.matches('button[aria-haspopup="menu"]'))
    ) {
      return trigger;
    }
  }
  return active;
}

// A live range follows the position even when the entire row is removed.
// Only scan for a neighbour on the exceptional path, after the portal unmounts.
function focusNear(position: Range) {
  const parent = position.startContainer;
  // The whole view may have gone away during navigation.
  if (!(parent instanceof HTMLElement) || parent === document.body) return;
  const scope =
    parent.closest('main, [role="dialog"], [role="region"]') ?? parent.parentElement ?? parent;
  const controls = scope.querySelectorAll<HTMLElement>(
    'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]',
  );
  const touch = isTouchPointer();
  const previous: HTMLElement[] = [];
  for (const control of controls) {
    if (control.tabIndex < 0 || control.closest("[hidden], [inert], :disabled, [aria-hidden=true]"))
      continue;
    if (
      touch &&
      control.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
    )
      continue;
    if (position.comparePoint(control, 0) < 0) previous.push(control);
    else if (tryFocus(control)) return;
  }
  if (previous.reverse().some(tryFocus) || !touch) return;
  // All neighbours would summon the keyboard. Keep a reading position outside the tab order.
  const region = parent.closest<HTMLElement>('main, [role="dialog"], [role="region"]') ?? parent;
  if (region.closest('[contenteditable="true"], [inert], [hidden]')) return;
  if (region.hasAttribute("tabindex")) {
    tryFocus(region);
    return;
  }
  // Removing tabindex immediately drops focus back to body in both WebKit and Chromium.
  region.tabIndex = -1;
  const release = () => {
    if (region.getAttribute("tabindex") === "-1") region.removeAttribute("tabindex");
  };
  if (tryFocus(region)) region.addEventListener("blur", release, { once: true });
  else release();
}

function tryFocus(el: HTMLElement) {
  el.focus({ preventScroll: true });
  return document.activeElement === el;
}

/** Controlled overlays can open outside their trigger's component tree. */
export function useFocusReturn(findNeighbour = true) {
  const returnTo = useRef<
    { el: HTMLElement; position: Range; findNeighbour: boolean } | "page" | null
  >(null);
  return {
    capture() {
      const el = focusOrigin();
      if (!el) {
        // The shell can supply its own search fallback. Capture that choice before it closes.
        returnTo.current = findNeighbour ? "page" : null;
        return;
      }
      const position = document.createRange();
      position.selectNode(el);
      returnTo.current = { el, position, findNeighbour };
    },
    restore(e: Event, dismissedFrom?: Element | null) {
      const origin = returnTo.current;
      returnTo.current = null;
      if (!origin) return;
      if (origin === "page") {
        if (document.activeElement !== document.body) return;
        const main = document.querySelector<HTMLElement>('main[tabindex="-1"]');
        if (main && tryFocus(main)) e.preventDefault();
        return;
      }
      e.preventDefault();
      // A nonmodal sheet may receive Escape from outside. Respect any later focus move.
      if (document.activeElement !== document.body && document.activeElement !== dismissedFrom)
        return;
      if (origin.el.isConnected && tryFocus(origin.el)) return;
      if (origin.findNeighbour) focusNear(origin.position);
    },
  };
}

// Escape can reach a nonmodal sheet while a sibling control has focus.
// Leave a text caret in place, but return from other controls to the opener.
export function useSheetFocus(
  panel: RefObject<HTMLElement | null>,
  veto?: (event: KeyboardEvent) => void,
  dirty = false,
) {
  const focus = useFocusReturn();
  const escapeFrom = useRef<Element | null>(null);
  return {
    onOpenAutoFocus: focus.capture,
    // Keyboard focus can leave a nonmodal sheet without an outside click.
    onFocusOutside(event: Event) {
      event.preventDefault();
    },
    onEscapeKeyDown(event: KeyboardEvent) {
      escapeFrom.current = null;
      overlayKeys.onEscapeKeyDown(event, veto);
      if (event.defaultPrevented || dirty) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable)
      )
        return;
      if (
        active instanceof HTMLInputElement &&
        ["text", "email", "password", "search", "tel", "url", "number"].includes(active.type)
      )
        return;
      escapeFrom.current = active;
      // A controlled owner can decline the close. Keep the origin only through an actual exit,
      // including the animation before Radix dispatches onCloseAutoFocus.
      setTimeout(() => {
        if (panel.current?.dataset.state === "open" && escapeFrom.current === active)
          escapeFrom.current = null;
      }, 0);
    },
    onCloseAutoFocus(event: Event) {
      const from = escapeFrom.current;
      escapeFrom.current = null;
      focus.restore(event, from);
    },
  };
}

// Tab and outside presses can choose a new destination. For a normal return,
// override Radix's scrolling focus even when the trigger is still mounted.
export function useTriggerFallback(ref: RefObject<HTMLElement | null>, open?: boolean) {
  const position = useRef<Range | null>(null);
  const outside = useRef(false);
  const capture = useCallback(() => {
    if (!ref.current) return;
    outside.current = false;
    const range = document.createRange();
    range.selectNode(ref.current);
    position.current = range;
  }, [ref]);
  useLayoutEffect(() => {
    if (open) capture();
  }, [open, capture]);
  return {
    capture,
    onInteractOutside(event: Event) {
      if (!event.defaultPrevented) outside.current = true;
    },
    restore(e: Event) {
      const range = position.current;
      position.current = null;
      if (!range || e.defaultPrevented || outside.current) return;
      // Radix restores asynchronously. A subsequent action may already own focus.
      e.preventDefault();
      if (document.activeElement !== document.body) return;
      if (ref.current?.isConnected && tryFocus(ref.current)) return;
      focusNear(range);
    },
  };
}
