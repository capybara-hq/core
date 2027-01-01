import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import { clickedOpener } from "./quiet-focus";

// Menu items disappear when their action opens an overlay. Follow the labelled-by
// links across portalled submenus while the original trigger is still identifiable.
function focusOrigin() {
  const active = document.activeElement;
  if (active === document.body) return clickedOpener();
  if (!(active instanceof HTMLElement)) return null;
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
  const previous: HTMLElement[] = [];
  for (const control of controls) {
    if (control.tabIndex < 0 || control.closest("[hidden], [inert], :disabled, [aria-hidden=true]"))
      continue;
    if (position.comparePoint(control, 0) < 0) previous.push(control);
    else if (tryFocus(control)) return;
  }
  previous.reverse().some(tryFocus);
}

function tryFocus(el: HTMLElement) {
  el.focus({ preventScroll: true });
  return document.activeElement === el;
}

/** Controlled overlays can open outside their trigger's component tree. */
export function useFocusReturn(findNeighbour = true) {
  const returnTo = useRef<{ el: HTMLElement; position: Range; findNeighbour: boolean } | null>(
    null,
  );
  return {
    capture() {
      const el = focusOrigin();
      returnTo.current = null;
      if (!el) return;
      const position = document.createRange();
      position.selectNode(el);
      returnTo.current = { el, position, findNeighbour };
    },
    restore(e: Event) {
      const origin = returnTo.current;
      returnTo.current = null;
      if (!origin) return;
      e.preventDefault();
      if (document.activeElement !== document.body) return;
      if (origin.el.isConnected && tryFocus(origin.el)) return;
      if (origin.findNeighbour) focusNear(origin.position);
    },
  };
}

// Radix owns normal menu restoration, including Tab and outside presses.
// Keep a position only for the case where the trigger itself is removed.
export function useTriggerFallback(ref: RefObject<HTMLElement | null>, open?: boolean) {
  const position = useRef<Range | null>(null);
  const capture = useCallback(() => {
    if (!ref.current) return;
    const range = document.createRange();
    range.selectNode(ref.current);
    position.current = range;
  }, [ref]);
  useLayoutEffect(() => {
    if (open) capture();
  }, [open, capture]);
  return {
    capture,
    restore(e: Event) {
      const range = position.current;
      position.current = null;
      if (!range || e.defaultPrevented) return;
      // Radix restores asynchronously. A subsequent action may already own focus.
      if (document.activeElement !== document.body) {
        e.preventDefault();
        return;
      }
      if (ref.current?.isConnected && !ref.current.matches(":disabled")) return;
      e.preventDefault();
      focusNear(range);
    },
  };
}
