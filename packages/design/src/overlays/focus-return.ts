import { useRef } from "react";

// Menu items disappear when their action opens an overlay. Follow the labelled-by
// links across portalled submenus while the original trigger is still identifiable.
function focusOrigin() {
  const active = document.activeElement;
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
