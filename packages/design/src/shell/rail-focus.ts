import { type FocusEvent, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { FIRST_FOCUSABLE } from "../overlays/quiet-focus";

const inline = ':scope > .cb-body-row > [data-rail-fit="inline"]';
const trigger = ':scope > .cb-body-tools > [data-rail-fit="button"]';

// The same rail is drawn in both places. Compact-only field filters precede it in the sheet.
function facets(root: Element) {
  return Array.from(root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).filter(
    (input) => !input.closest(".cb-body-filter-fields"),
  );
}

function focusChoice(rail: HTMLElement, index: number) {
  const choices = facets(rail);
  const target = choices[index] ?? choices.find((item) => !item.disabled);
  if (target && !target.disabled) target.focus();
  else rail.querySelector<HTMLElement>(FIRST_FOCUSABLE)?.focus();
}

function focusVisibleRail(body: HTMLElement, index: number) {
  // A tool and its parent can both be hidden. The tool's own computed display
  // alone cannot tell us which copy has a layout box in WebKit.
  const rail = body.querySelector<HTMLElement>(inline);
  if (rail?.getClientRects().length) focusChoice(rail, index);
  else body.querySelector<HTMLButtonElement>(`${trigger} button`)?.focus();
}

/** Follow the container query and the two portalled Filter forms without changing layout. */
export function useRailFocus(hasRail: boolean, open: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const index = useRef(-1);
  const panel = useRef<HTMLElement | null>(null);
  const inRail = useRef<HTMLElement | null>(null);
  const isOpen = useRef(open);

  useLayoutEffect(() => {
    isOpen.current = open;
    const body = ref.current;
    if (!hasRail || !body || typeof ResizeObserver === "undefined") return;
    // Hiding the focused form can move focus to body before the observer runs.
    const observer = new ResizeObserver(() => {
      const owner = inRail.current;
      if (!owner?.isConnected || owner.getClientRects().length) return;
      inRail.current = null;
      if (document.activeElement === document.body || owner.contains(document.activeElement)) {
        // The wide sheet is nonmodal. Its matching facet remains available
        // when the inline control the user moved to disappears.
        if (open && panel.current?.isConnected) focusChoice(panel.current, index.current);
        else focusVisibleRail(body, index.current);
      }
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, [hasRail, open]);

  const onBlurCapture = () => {
    const owner = inRail.current;
    if (owner?.getClientRects().length) inRail.current = null;
  };

  const onFocusCapture = ({ target, currentTarget }: FocusEvent<HTMLDivElement>) => {
    const tool = currentTarget.querySelector<HTMLElement>(trigger);
    if (tool?.contains(target)) {
      // A replaced sheet can return focus to its opener after the next sheet has mounted.
      const sheet = panel.current;
      if (open && sheet?.isConnected) {
        (
          facets(sheet)[index.current] ?? sheet.querySelector<HTMLElement>(FIRST_FOCUSABLE)
        )?.focus();
      } else {
        inRail.current = tool;
      }
      return;
    }
    const rail = currentTarget.querySelector<HTMLElement>(inline);
    if (rail?.contains(target)) {
      inRail.current = rail;
      index.current = target instanceof HTMLInputElement ? facets(rail).indexOf(target) : -1;
      return;
    }
    if (!open || currentTarget.contains(target)) return;
    const sheet = target.closest<HTMLElement>('.cb-sheet, [data-part="filter-sheet"]');
    if (!sheet || (panel.current?.isConnected && panel.current !== sheet)) return;
    const replaced = panel.current && panel.current !== sheet;
    panel.current = sheet;
    const choices = facets(sheet);
    if (replaced && choices[index.current]) {
      choices[index.current]?.focus();
    } else if (target instanceof HTMLInputElement && choices.includes(target)) {
      index.current = choices.indexOf(target);
    }
  };

  // Let the modal trap record the facet as its first focus. Redirecting from
  // the Close button during focusin would leave Close as the trap's last target.
  const initialFocus = (sheet: HTMLElement) =>
    panel.current ? facets(sheet)[index.current] : undefined;

  const onDismiss = useCallback(() => {
    const body = ref.current;
    if (!body || isOpen.current) return;
    panel.current = null;
    if (document.activeElement === document.body) focusVisibleRail(body, index.current);
  }, []);

  return { ref, onFocusCapture, onBlurCapture, onDismiss, initialFocus };
}

// The portal may outlive its open flag during the exit animation. Restore after actual removal.
export function RailSheetReturn({ onDismiss }: { onDismiss: () => void }) {
  useEffect(() => onDismiss, [onDismiss]);
  return null;
}
