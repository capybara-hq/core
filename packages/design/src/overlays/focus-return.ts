import { useRef } from "react";

function isPageFocus(element: Element | null) {
  return element === document.body || element?.matches('main[tabindex="-1"]');
}

// WebKit can dispatch a button click without focusing the button. Keep its origin
// only for overlays opened by this click, never for a later programmatic opening.
let clickedButton: HTMLButtonElement | null = null;
if (typeof document !== "undefined") {
  document.addEventListener(
    "click",
    (event) => {
      clickedButton = null;
      if (event.detail === 0 || !isPageFocus(document.activeElement)) return;
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest("button");
      if (!button || button.disabled) return;
      clickedButton = button;
      setTimeout(() => {
        if (clickedButton === button) clickedButton = null;
      }, 0);
    },
    true,
  );
}

// Menu items disappear when their action opens an overlay. Follow the labelled-by
// links across portalled submenus while the original trigger is still identifiable.
function focusOrigin() {
  let active = document.activeElement;
  if (isPageFocus(active) && clickedButton?.isConnected) active = clickedButton;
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

/** Controlled overlays can open outside their trigger's component tree. */
export function useFocusReturn() {
  const returnTo = useRef<HTMLElement | null>(null);
  return {
    capture() {
      returnTo.current = focusOrigin();
    },
    restore(e: Event) {
      const el = returnTo.current;
      returnTo.current = null;
      if (el?.isConnected) {
        e.preventDefault();
        el.focus();
      }
    },
  };
}
