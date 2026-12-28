import { type MouseEvent, useEffect, useLayoutEffect, useRef } from "react";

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

/**
 * Focus for the inline right area (m11; the sheet has Radix's): when it opens or changes (Back
 * to the properties panel), the new area takes focus unless focus is already inside it, and when
 * it closes focus returns to what opened it, so × and Back never drop focus to the page.
 */
export function useInlineFocus(
  root: { readonly current: HTMLElement | null },
  shown: "none" | "sheet" | "properties" | "panel",
) {
  const opener = useRef<HTMLElement | null>(null);
  const last = useRef(shown);
  const fallback = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (last.current === shown) return;
    last.current = shown;
    if (shown === "sheet") {
      opener.current = null;
      fallback.current = null;
      return;
    }
    if (shown === "none") {
      const el = opener.current?.isConnected ? opener.current : fallback.current;
      fallback.current = null;
      opener.current = null;
      // only when focus was lost with the area (not when the person moved it elsewhere)
      const focus = document.activeElement;
      const lost = !focus || focus === document.body || focus.closest('[data-lead="back"]');
      if (el?.isConnected && lost) return focusArea(el, focus);
      return;
    }
    const active = document.activeElement;
    if (opener.current === null && active instanceof HTMLElement && active !== document.body) {
      opener.current = active;
    }
    // A compact overflow item lives in a portal and disappears on selection. Its trigger
    // survives underneath the detail view, even when the browser has already blurred the item.
    if (root.current?.dataset.right === "pushed") {
      const buttons = root.current.querySelectorAll<HTMLElement>('[data-part="title-more"]');
      fallback.current =
        Array.from(buttons).find((b) => b.getClientRects().length > 0) ?? buttons[0] ?? null;
      if (!root.current.contains(opener.current)) opener.current = null;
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
  return (event: MouseEvent<HTMLDivElement>) => {
    if (shown !== "none") return;
    const button =
      event.target instanceof Element ? event.target.closest<HTMLElement>("button, a[href]") : null;
    opener.current = button && event.currentTarget.contains(button) ? button : null;
  };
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
