import { type KeyboardEvent, useId, useState } from "react";
import { commandScore } from "../../overlays/palette";
import type {
  ComposerMenuCaret,
  ComposerMenuCombobox,
  ComposerMenuController,
  ComposerMenuGroup,
  ComposerMenuItem,
  ComposerMenuKeyEvent,
  ComposerMenuProps,
  ComposerMenuShownGroup,
} from "./types";

function readCaret(e: KeyboardEvent<HTMLElement>): ComposerMenuCaret {
  const f = e.currentTarget as HTMLElement & {
    selectionStart?: number | null;
    selectionEnd?: number | null;
    value?: string;
  };
  // no selection to read (not a text field): assume nothing about the caret
  if (typeof f.selectionStart !== "number" || typeof f.selectionEnd !== "number")
    return { collapsed: false, atStart: false, atEnd: false };
  const start = f.selectionStart;
  const end = f.selectionEnd;
  return { collapsed: start === end, atStart: end === 0, atEnd: start === (f.value?.length ?? 0) };
}

/**
 * The rows a query keeps (spec §6.16.30): with `filter` each row is scored by `commandScore`
 * (label, `keywords` as its search text, description), non-matches are hidden and the rest of a
 * group is ordered by score (stable); the groups keep the caller's order, so commands, given last,
 * never take the first ↵ meant for a skill. Without `filter` (or with an empty query) everything
 * stays as given. Groups left without rows are dropped.
 */
export function rankComposerMenu(
  groups: ComposerMenuGroup[],
  query: string,
  filter: boolean,
): ComposerMenuGroup[] {
  if (!filter || query.trim() === "") return groups.filter((g) => g.items.length > 0);
  return groups
    .map((g) => ({
      ...g,
      items: g.items
        .map((item, i) => ({
          item,
          i,
          score: commandScore(
            {
              label: item.label,
              ...(item.keywords ? { search: item.keywords.join(" ") } : {}),
              ...(item.description ? { description: item.description } : {}),
            },
            query,
          ),
        }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.i - b.i)
        .map((x) => x.item),
    }))
    .filter((g) => g.items.length > 0);
}

const noModifier = (e: ComposerMenuKeyEvent) =>
  !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;

function isComposingKey(e: ComposerMenuKeyEvent): boolean {
  const composing = "nativeEvent" in e ? e.nativeEvent.isComposing : e.isComposing;
  return composing || e.keyCode === 229;
}

function handleBackOrDrillKey(
  e: ComposerMenuKeyEvent,
  p: ComposerMenuProps,
  activeItem: ComposerMenuItem | undefined,
  caretFacts: () => ComposerMenuCaret,
): boolean {
  // the second level: ← and Backspace on an empty query go back (Backspace then never reaches
  // the composer, so it does not delete the "@")
  const page = p.level ?? p.panel;
  if (page && noModifier(e) && p.query === "") {
    if (e.key === "ArrowLeft" || (e.key === "Backspace" && caretFacts().collapsed)) {
      e.preventDefault();
      page.onBack();
      return true;
    }
  }
  // → on the active row opens its second level, with the caret collapsed at the end of the text
  // (elsewhere it moves the caret)
  if (e.key === "ArrowRight" && noModifier(e) && activeItem?.drill && !activeItem.disabled) {
    const c = caretFacts();
    if (c.collapsed && c.atEnd) {
      e.preventDefault();
      activeItem.drill.onDrill();
      return true;
    }
  }
  return false;
}

function checkComposerDismissKey(
  e: ComposerMenuKeyEvent,
  p: ComposerMenuProps,
  flatLength: number,
  caretFacts: () => ComposerMenuCaret,
): void {
  if (p.kind === "plus") return;
  const collapsed = caretFacts().collapsed;
  // the caret right after the trigger: Backspace deletes it, and the menu goes with it (a
  // selection's Backspace deletes the selection instead)
  if (e.key === "Backspace" && p.query === "" && collapsed) {
    p.onClose();
    return;
  }
  // a space right after "@", or after "@…" with nothing found: the person is writing an
  // address or plain text, not picking
  if (e.key === " " && p.kind === "at" && (p.query === "" || (flatLength === 0 && !p.loading))) {
    p.onClose();
  }
}

type KeyContext = {
  p: ComposerMenuProps;
  active: { item: ComposerMenuItem; key: string } | undefined;
  flatLength: number;
  move(dir: 1 | -1): void;
  pick(item: ComposerMenuItem): void;
};

function handleMenuKey(
  ctx: KeyContext,
  e: ComposerMenuKeyEvent,
  from: "composer" | "field",
  given?: ComposerMenuCaret,
): boolean {
  const { p, active, flatLength, move, pick } = ctx;
  // an IME composition owns its keys (Enter confirms the text, it never picks)
  if (isComposingKey(e)) return false;
  if ((e.key === "ArrowDown" || e.key === "ArrowUp") && noModifier(e)) {
    e.preventDefault();
    move(e.key === "ArrowDown" ? 1 : -1);
    return true;
  }
  if (e.key === "Enter" && noModifier(e)) {
    e.preventDefault();
    if (active) {
      pick(active.item);
    } else if (!p.loading) {
      // results on their way: the ↵ waits for them; nothing to choose: it closes the menu (the
      // next ↵ sends). It never sends the draft while the menu is open.
      p.onClose();
    }
    return true;
  }
  if (e.key === "Escape") {
    // in the sheet's field the sheet's own Esc closes it (once)
    if (from === "field") return false;
    e.preventDefault();
    p.onClose();
    return true;
  }
  const caretFacts = () => given ?? readCaret(e as KeyboardEvent<HTMLElement>);
  if (handleBackOrDrillKey(e, p, active?.item, caretFacts)) return true;
  if (from === "composer") checkComposerDismissKey(e, p, flatLength, caretFacts);
  return false;
}

/**
 * The menu's state for one composer (spec §6.16.30): pass the props while a menu is open, `null`
 * while none is. Call it unconditionally; give `combobox` and `onKeyDown` to `ComposerBox menu`
 * (open or not) and the controller to `ComposerMenu`. The active row starts on the first
 * choosable row and starts over when the menu or the query changes.
 */
export function useComposerMenu(p: ComposerMenuProps | null): ComposerMenuController {
  const listboxId = useId();
  const [chosen, setChosen] = useState<{ key: string; kind: string; query: string } | null>(null);
  // a level starts its own active row, as a new menu kind does
  const levelKey = (q: ComposerMenuProps) =>
    `${q.kind}|${q.level?.title ?? q.panel?.activeId ?? ""}`;
  const open = p !== null;
  const ranked = p ? rankComposerMenu(p.groups, p.query, p.filter !== false) : [];
  const flat = ranked.flatMap((g) => g.items.map((item) => ({ item, key: `${g.id}/${item.id}` })));
  const enabled = flat.filter((r) => r.item.disabled !== true);
  const activeKey =
    p &&
    chosen &&
    chosen.kind === levelKey(p) &&
    chosen.query === p.query &&
    enabled.some((r) => r.key === chosen.key)
      ? chosen.key
      : enabled[0]?.key;
  const domId = (i: number) => `${listboxId}-${i}`;
  const activeIndex = flat.findIndex((r) => r.key === activeKey);
  const active = activeIndex >= 0 ? flat[activeIndex] : undefined;
  let n = 0;
  const shown: ComposerMenuShownGroup[] = ranked.map((g) => ({
    id: g.id,
    ...(g.label ? { label: g.label } : {}),
    items: g.items.map((item) => {
      const key = `${g.id}/${item.id}`;
      return { item, key, domId: domId(n++), active: key === activeKey };
    }),
  }));

  const choose = (key: string) => {
    if (p) setChosen({ key, kind: levelKey(p), query: p.query });
  };
  const move = (dir: 1 | -1) => {
    if (enabled.length === 0) return;
    const at = enabled.findIndex((r) => r.key === activeKey);
    const next = enabled[(at + dir + enabled.length) % enabled.length];
    if (!next) return;
    choose(next.key);
    // a key move keeps the new row in view (the pointer's never scrolls the list)
    const el = document.getElementById(domId(flat.findIndex((r) => r.key === next.key)));
    if (typeof el?.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  };
  const pick = (item: ComposerMenuItem) => {
    if (item.disabled) return;
    item.onSelect();
  };
  const handle = (
    e: ComposerMenuKeyEvent,
    from: "composer" | "field",
    given?: ComposerMenuCaret,
  ): boolean => {
    if (!p) return false;
    return handleMenuKey({ p, active, flatLength: flat.length, move, pick }, e, from, given);
  };

  const combobox: ComposerMenuCombobox = {
    role: "combobox",
    "aria-expanded": open,
    "aria-autocomplete": "list",
    ...(open ? { "aria-controls": listboxId } : {}),
    ...(open && active ? { "aria-activedescendant": domId(activeIndex) } : {}),
  };
  return {
    listboxId,
    activeId: open ? active?.item.id : undefined,
    combobox,
    onKeyDown: (e, caret) => handle(e, "composer", caret),
    shown,
    hover: choose,
    pick,
    onFieldKeyDown: (e) => handle(e, "field"),
  };
}
