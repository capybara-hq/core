import { createContext, createRef, useContext, useEffect, useRef, useState } from "react";
import { FIRST_FOCUSABLE, focusOnOpen, lastInputWasKey } from "../overlays/quiet-focus";
import type { ClassForm } from "./class-forms";
import { isTouchPointer } from "./pointer";

// The compact search, filter button and wide row can live in three different parts
// of the page. Pair only the controls belonging to this template.
export function useFilterTargets() {
  const [targets] = useState(() => ({
    wide: createRef<HTMLDivElement>(),
    compactSearch: createRef<HTMLDivElement>(),
  }));
  return targets;
}
export const FilterRow = createContext<ReturnType<typeof useFilterTargets> | null>(null);

function canFocusText() {
  return lastInputWasKey() && !isTouchPointer();
}

// In ListFilterRow the view switch follows the optional search, before any
// field filters. It can be a segmented control, a chip group or a select.
function viewSwitch(row: HTMLElement) {
  if (row.dataset.part !== "list-scope") return null;
  return row.querySelector(":scope > :not(.cb-list-search)");
}

function firstField(row: HTMLElement) {
  const keyboard = canFocusText();
  const scope = viewSwitch(row);
  const selector = `${FIRST_FOCUSABLE}, input, textarea, select`;
  return [...row.querySelectorAll<HTMLElement>(selector)].find(
    (el) =>
      el.tabIndex >= 0 &&
      !scope?.contains(el) &&
      (keyboard || !(el.matches("input, textarea") || el.isContentEditable)) &&
      !el.closest(
        ".cb-list-search, [hidden], [inert], :disabled, [aria-disabled=true], input[type=hidden]",
      ) &&
      el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false,
  );
}

function followSearch(source: HTMLInputElement, target: HTMLInputElement | null) {
  if (!target || !canFocusText()) return;
  const { selectionStart, selectionEnd, selectionDirection } = source;
  target.focus();
  if (selectionStart !== null && selectionEnd !== null) {
    target.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? "none");
  }
}

export function useFilterFocus(form: ClassForm | null, open: boolean) {
  const targets = useContext(FilterRow);
  const trigger = useRef<HTMLButtonElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const previous = useRef(form);

  // The filter row can mount after the button in the same commit. Wait for both refs.
  useEffect(() => {
    const changed = previous.current !== form;
    previous.current = form;
    if (!targets || form === null) return;
    const region = form === "compact" ? trigger.current : targets.wide.current;
    if (!region) return;
    const search = form === "compact" ? targets.compactSearch.current : null;
    const source = focused.current;
    const scope = viewSwitch(region);
    const remember = (event: FocusEvent) => {
      const el = event.target;
      focused.current = el instanceof HTMLElement && !scope?.contains(el) ? el : null;
    };
    const forget = (event: FocusEvent) => {
      // A media query can hide a form just before React removes it.
      const wrapper = focused.current?.closest("[data-class-form]");
      if (!event.relatedTarget && wrapper && getComputedStyle(wrapper).display === "none") return;
      focused.current = null;
    };
    const regions: HTMLElement[] = search ? [region, search] : [region];
    for (const el of regions) {
      el.addEventListener("focusin", remember);
      el.addEventListener("focusout", forget);
    }
    if (
      changed &&
      (open || (source && !source.isConnected)) &&
      document.activeElement === document.body
    ) {
      focused.current = null;
      if (
        source instanceof HTMLInputElement &&
        source.closest(".cb-list-search, .cb-list-compact-search")
      ) {
        followSearch(
          source,
          (search ?? region).querySelector<HTMLInputElement>("input[type=search]"),
        );
      } else {
        focusOnOpen(form === "compact" ? region : firstField(region));
      }
    }
    return () => {
      for (const el of regions) {
        el.removeEventListener("focusin", remember);
        el.removeEventListener("focusout", forget);
      }
    };
  }, [form, targets, open]);
  return trigger;
}
