import { type MouseEvent, useEffect, useLayoutEffect, useRef } from "react";
import { useFocusReturn } from "../../overlays/focus-return";

// The overflow's modal focus scope and the shell Back button can outlive a panel change
// until the next frame. Hand off focus once they release it, without interrupting a new focus.
function focusArea(target: HTMLElement, from: Element | null) {
  target.focus({ preventScroll: true });
  if (target === document.activeElement) return;
  const frame = requestAnimationFrame(() => {
    if (
      target.isConnected &&
      (document.activeElement === document.body || document.activeElement === from)
    ) {
      target.focus({ preventScroll: true });
    }
  });
  return () => cancelAnimationFrame(frame);
}

const pressedIcon = '[data-part="title-bar-button"][aria-pressed="true"]:not([aria-haspopup])';

function usable(el: Element | null): el is HTMLElement {
  return (
    el instanceof HTMLElement &&
    el.isConnected &&
    !el.closest("[hidden], [inert], :disabled") &&
    !el.matches("body, main")
  );
}

function titleTarget(page: HTMLElement | null, icon: HTMLElement | null) {
  if (!icon || usable(icon)) return icon;
  // A pressed icon can temporarily take the last visible slot, then move back into More.
  return (
    page?.querySelector<HTMLElement>(
      '[data-part="title-bar"] [data-part="title-bar-button"][aria-haspopup="menu"]',
    ) ?? null
  );
}

/** Keep Radix's menu origin unless the sheet opened without a usable control. */
function useSheetFocus(
  root: { readonly current: HTMLElement | null },
  fallback: { readonly current: HTMLElement | null },
  opener: { current: HTMLElement | null },
) {
  const origin = useFocusReturn();
  const useOrigin = useRef(false);
  return {
    capture() {
      origin.capture();
      useOrigin.current = usable(document.activeElement) && !opener.current?.matches(pressedIcon);
      opener.current = null;
    },
    restore(event: Event) {
      // The sheet can unmount for navigation, a layout change, or another overlay.
      event.preventDefault();
      if (root.current?.dataset.right !== "none" || document.activeElement !== document.body)
        return;
      if (useOrigin.current) origin.restore(event);
      const target = titleTarget(root.current, fallback.current);
      if (document.activeElement === document.body && usable(target)) {
        target.focus({ preventScroll: true });
      }
    },
  };
}

/** Remember the pressed icon before closing clears aria-pressed, including after a reload. */
export function useRightFocus(
  root: { readonly current: HTMLElement | null },
  shown: "none" | "sheet" | "properties" | "panel",
) {
  const opener = useRef<HTMLElement | null>(null);
  const last = useRef(shown);
  const fallback = useRef<HTMLElement | null>(null);
  const focusReturn = useSheetFocus(root, fallback, opener);
  useLayoutEffect(() => {
    const page = root.current;
    if (!page || shown === "none") return;
    // A pushed page may already be open on mount or come from resizing an inline panel.
    // Its portal item disappears and the regular title icons are hidden.
    if (page.dataset.right === "pushed") {
      const buttons = page.querySelectorAll<HTMLElement>('[data-part="title-more"]');
      fallback.current =
        Array.from(buttons).find((b) => b.getClientRects().length > 0) ?? buttons[0] ?? null;
      if (!page.contains(opener.current) || opener.current?.closest('[data-part="title-bar"]')) {
        opener.current = null;
      }
      return;
    }
    fallback.current = page.querySelector<HTMLElement>(`[data-part="title-bar"] ${pressedIcon}`);
    // Replacing one panel with another leaves shown unchanged. Follow the new icon
    // without replacing a separate opener such as a link in the thread.
    if (fallback.current && opener.current?.matches('[data-part="title-bar-button"]')) {
      opener.current = fallback.current;
    }
  });
  useEffect(() => {
    if (last.current === shown) return;
    const previous = last.current;
    last.current = shown;
    if (shown === "sheet") return;
    if (previous === "sheet" && shown === "none") {
      opener.current = null;
      return;
    }
    if (shown === "none") {
      const el = usable(opener.current)
        ? opener.current
        : titleTarget(root.current, fallback.current);
      fallback.current = null;
      opener.current = null;
      // only when focus was lost with the area (not when the person moved it elsewhere)
      const focus = document.activeElement;
      const lost = !focus || focus === document.body || focus.closest('[data-lead="back"]');
      if (usable(el) && lost) return focusArea(el, focus);
      return;
    }
    const active = document.activeElement;
    if (opener.current === null && usable(active) && root.current?.dataset.right !== "pushed") {
      opener.current = active;
    }
    const area = root.current?.querySelector<HTMLElement>(
      shown === "panel"
        ? '[data-part="panel-slot"] > aside, [data-part="panel-full"] > aside, [data-part="pushed-body"] > aside'
        : '[data-part="properties"]',
    );
    if (area && !area.contains(document.activeElement)) return focusArea(area, active);
  }, [root, shown]);
  // WebKit does not focus a tapped button. Capture the button before the conversation
  // becomes inert. A portal menu item will instead return to the surviving overflow button.
  const rememberOpener = (event: MouseEvent<HTMLDivElement>) => {
    if (shown !== "none") return;
    const button =
      event.target instanceof Element ? event.target.closest<HTMLElement>("button, a[href]") : null;
    opener.current = button && event.currentTarget.contains(button) ? button : null;
  };
  return { rememberOpener, focusReturn };
}

/** Measures the maximised panel placeholder onto the panel slot element. */
export function useFullSlotBounds(
  slotFull: boolean,
  slot: { readonly current: HTMLDivElement | null },
  fullArea: { readonly current: HTMLDivElement | null },
  root: { readonly current: HTMLDivElement | null },
) {
  useLayoutEffect(() => {
    const el = slot.current;
    const area = fullArea.current;
    const page = root.current;
    if (!slotFull || !el || !area || !page) return;
    const write = () => {
      const a = area.getBoundingClientRect();
      const p = page.getBoundingClientRect();
      el.style.setProperty("--cb-conv-full-top", `${a.top - p.top}px`);
      el.style.setProperty("--cb-conv-full-left", `${a.left - p.left}px`);
      el.style.setProperty("--cb-conv-full-w", `${a.width}px`);
      el.style.setProperty("--cb-conv-full-h", `${a.height}px`);
    };
    write();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(write);
    ro.observe(area);
    ro.observe(page);
    return () => ro.disconnect();
  }, [slotFull, slot, fullArea, root]);
}

/** Registers a document Escape listener while `active` is true. */
export function useEscapeKey(active: boolean, onEscape: (() => void) | undefined) {
  useEffect(() => {
    if (!active || !onEscape) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      // a menu or dialog inside the panel closes first (it handles and prevents its own Esc)
      if (e.key === "Escape" && !e.defaultPrevented) onEscape();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, onEscape]);
}
