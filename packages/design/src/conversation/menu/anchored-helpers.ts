import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { focusOnOpen } from "../../overlays/quiet-focus";
import type { useDesignT } from "../../provider";
import { type ConvMenuEntry, itemsOf, MENU_COLLISION_PADDING } from "./types";

const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";

/** The element before or after `from` in the document's tab order (tabindex ≥ 0, enabled). */
export function tabbableFrom(from: HTMLElement, dir: 1 | -1): HTMLElement | null {
  const all = [...from.ownerDocument.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) =>
      el === from ||
      (el.tabIndex >= 0 &&
        !(el as HTMLButtonElement).disabled &&
        (el as HTMLInputElement).type !== "hidden" &&
        el.closest("[hidden], [inert]") === null),
  );
  return all[all.indexOf(from) + dir] ?? null;
}

/** The items of an anchored menu: menu items, or a Select's options. */
const ITEM_SELECTOR = '[role^="menuitem"], [role="option"]';
export const ENABLED_ITEM_SELECTOR =
  '[role^="menuitem"]:not([data-disabled]), [role="option"]:not([data-disabled])';
/** The chosen item: a checked menu item or a selected option. */
export const CHECKED_SELECTOR = '[aria-checked="true"], [aria-selected="true"]';

/** Radix defers arrow navigation to a timer. Move now so a quick Enter picks the new option. */
export function moveSelectFocus(
  e: KeyboardEvent,
  list: HTMLElement | null,
  focusFilter: () => void,
  cancelOpenFocus: () => void,
) {
  if (!list || !(e.target instanceof HTMLElement) || !e.target.matches('[role="option"]')) return;
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  e.stopPropagation();
  e.preventDefault();
  const options = [...list.querySelectorAll<HTMLElement>(ENABLED_ITEM_SELECTOR)];
  const index = options.indexOf(e.target);
  if (index < 0) return;
  cancelOpenFocus();
  if (index === 0 && e.key === "ArrowUp") focusFilter();
  else options[index + (e.key === "ArrowUp" ? -1 : 1)]?.focus();
}

/**
 * Printable keys and Backspace: typing that belongs in the filter field. Space on a focused item
 * is not typing: it activates the item, as Enter does.
 */
export const typesIntoFilter = (e: KeyboardEvent): boolean =>
  !e.ctrlKey &&
  !e.metaKey &&
  !e.altKey &&
  (e.key.length === 1 || e.key === "Backspace") &&
  !(e.key === " " && e.target instanceof Element && e.target.matches(ITEM_SELECTOR));

export function useMenuPadding(inline: boolean) {
  const [padding, setPadding] = useState<
    number | Record<"top" | "right" | "bottom" | "left", number>
  >(MENU_COLLISION_PADDING);
  useLayoutEffect(() => {
    if (inline) return;
    // Custom properties can contain max(env(...), ...). Measure their resolved lengths only
    // while the menu is open, including when the shell moves its strip without resizing.
    const probe = document.createElement("div");
    probe.className = "cb-cmenu-insets";
    document.body.append(probe);
    const measure = () => {
      const style = getComputedStyle(probe);
      const edge = (value: string) => MENU_COLLISION_PADDING + (Number.parseFloat(value) || 0);
      setPadding({
        top: edge(style.paddingTop),
        right: edge(style.paddingRight),
        bottom: edge(style.paddingBottom),
        left: edge(style.paddingLeft),
      });
    };
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(document.documentElement, { attributeFilter: ["style"] });
    // Safari can settle env(safe-area-inset-*) after the last rotation resize.
    // The probe stores the insets as padding, outside its empty content box.
    const insets = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    insets?.observe(probe, { box: "border-box" });
    // Swapping left/right or top/bottom preserves the total box size. Observe
    // the top-left corner separately so either pair can settle independently.
    if (insets) {
      const corner = document.createElement("div");
      corner.className = probe.className;
      corner.setAttribute("data-inset-corner", "");
      probe.append(corner);
      insets.observe(corner, { box: "border-box" });
    }
    window.addEventListener("resize", measure);
    return () => {
      insets?.disconnect();
      observer.disconnect();
      window.removeEventListener("resize", measure);
      probe.remove();
    };
  }, [inline]);
  return padding;
}

export function formatMatchCount(
  query: string,
  matchCount: number,
  noMatch: string,
  t: ReturnType<typeof useDesignT>,
): string {
  if (query.trim() === "") return "";
  if (matchCount === 0) return noMatch;
  return t("menu.count").replace("{n}", String(matchCount));
}

export function useAnchoredOpenFocus({
  inline,
  listbox,
  filterable,
  touchOpen,
  filterRef,
  listRef,
}: {
  inline: boolean;
  listbox: boolean;
  filterable: boolean;
  touchOpen: RefObject<boolean>;
  filterRef: RefObject<HTMLInputElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
}): () => void {
  const navigated = useRef(false);
  // After Radix moves focus, a tap starts on an option so the soft keyboard
  // stays out of the way. Keyboard users can immediately type into the filter.
  useEffect(() => {
    if (inline || (!listbox && !filterable)) return;
    const id = setTimeout(() => {
      // Radix may already have focused the first option and the user moved on.
      if (navigated.current) return;
      if (filterable && !(listbox && touchOpen.current)) {
        filterRef.current?.focus();
        return;
      }
      const list = listRef.current;
      const start =
        list?.querySelector<HTMLElement>('[aria-selected="true"]:not([data-disabled])') ??
        list?.querySelector<HTMLElement>(ENABLED_ITEM_SELECTOR);
      focusOnOpen(start, { preventScroll: true });
    }, 0);
    return () => clearTimeout(id);
  }, [listbox, filterable, inline, touchOpen, filterRef, listRef]);
  return () => {
    navigated.current = true;
  };
}

export function splitAnchoredEntries(entries: ConvMenuEntry[], shown: ConvMenuEntry[]) {
  // notes and segments (the model menu's effort) stay in view under the scrolling list; a note
  // before the first item (the mode menu's notice) leads the list instead
  const firstEntryItem = entries.findIndex((e) => e.kind === "item" || e.kind === "group");
  const leading = (e: ConvMenuEntry) =>
    e.kind === "note" && firstEntryItem >= 0 && entries.indexOf(e) < firstEntryItem;
  const body = shown.filter((e) => leading(e) || (e.kind !== "note" && e.kind !== "segments"));
  const footer = entries
    .map((e, i) => [e, i] as const)
    .filter(([e]) => (e.kind === "note" && !leading(e)) || e.kind === "segments");
  const matches = itemsOf(body);
  const segmentsOnly = firstEntryItem < 0 && footer.some(([e]) => e.kind === "segments");
  return { body, footer, matches, segmentsOnly };
}
