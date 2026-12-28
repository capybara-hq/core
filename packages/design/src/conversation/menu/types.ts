import type { ReactElement, ReactNode } from "react";
import type { IconName } from "../../icons/paths";
import { SIZES } from "../../tokens";

// The menus of the conversation page (spec §6.7, §6.16.1, §6.16.3, §6.16.18): the title menu,
// More, the composer pickers and the right panel's switcher. Unlike the generic Menu they carry
// icons, group labels, tags and a closing note, and can be drawn open in place (the reference set).

/** A choosable row of a conversation menu (or a Select's option). */
export type ConvMenuItem = {
  kind: "item";
  id: string;
  label: string;
  /** An icon before the label, or a node (a type badge). */
  icon?: IconName | ReactNode;
  /** A tag after the label ("agent default"). */
  tag?: string;
  /** More text the filter matches besides the label (a model's provider name). */
  keywords?: string;
  /**
   * A sentence under the label and tag (a permission profile's explanation): the item grows
   * to two lines and takes it as its accessible description.
   */
  description?: string;
  /**
   * With a `description`: a button-styled label at the row's end naming what activating the row
   * does ("Ask to turn on", a picker's unavailable row, §6.16.3); drawn only, so give the item an
   * `accessibleName` that says it. The row stays the one control.
   */
  trail?: string;
  /**
   * The item's accessible name in place of its label and tag ("Ask to turn on · Northstar Vision":
   * an unavailable row named by what activating it does).
   */
  accessibleName?: string;
  /** An attention mark after the tag, as a `warn` Badge ("Open"). */
  badge?: string;
  /** The badge's tone: `fail` for a danger mark; default `warn`. */
  badgeTone?: "default" | "warn" | "fail";
  /** A choice of a set: a `menuitemradio` with `aria-checked` and a `check` at its end. */
  checked?: boolean;
  /** Draw the `check` at the end of the checked item (default true; the panel switcher omits it). */
  checkMark?: boolean;
  /** Draw a trailing chevron for an action that opens another screen. */
  chevron?: boolean;
  tone?: "fail";
  disabled?: boolean;
  onSelect(): void;
};

export type ConvMenuEntry =
  | ConvMenuItem
  | {
      kind: "label";
      label: string;
      /** Keycaps and accompanying text for a shortcut at the end of the label. */
      hint?: { keys: readonly string[]; text: string };
    }
  | {
      /**
       * A labelled row of choices drawn as segments (the model menu's effort, §6.16.3): each one a
       * `menuitemradio`; picking one keeps the menu open, ←/→ move between the segments.
       */
      kind: "segments";
      label: string;
      icon?: IconName;
      items: { id: string; label: string; checked?: boolean; disabled?: boolean }[];
      onSelect(id: string): void;
    }
  | {
      /**
       * A titled group of items (a Select's option group, spec §6.2): a `group` named by its
       * title, drawn as a group label over its items. The title is no item: the arrows and the
       * typeahead skip it; the filter keeps the whole group when its title matches.
       */
      kind: "group";
      label: string;
      items: ConvMenuItem[];
    }
  | { kind: "separator" }
  | { kind: "note"; text: string };

export type ConvMenuProps = {
  trigger: ReactElement<Record<string, unknown>>;
  entries: ConvMenuEntry[];
  /** Accessible name of the menu. */
  label?: string;
  /**
   * The side it opens on. An `anchored` menu picks its side itself ({@link menuPlacement}); there
   * `side` only places a menu drawn open in place (`inline`).
   */
  side?: "top" | "bottom";
  /** Gap between the trigger and the menu (default 4, `space.1`). */
  sideOffset?: number;
  align?: "start" | "end";
  /** `touch`: 40 high items, the compact floating row's overflow menu (design spec §6.16.1). */
  size?: "narrow" | "default" | "wide" | "touch";
  /**
   * A menu anchored to its trigger (§6.16.3), at least the trigger's width, with its height
   * capped at `layout.menu-max-height` and the room on its chosen side. The list scrolls
   * inside under the filter field (more than {@link MENU_FILTER_THRESHOLD} items) and over the
   * notes; the checked item scrolled into view on open.
   */
  anchored?: boolean;
  /** The first side to try for an anchored menu. Defaults to bottom. */
  prefer?: MenuPlacementInput["prefer"];
  /** A composer mode menu docks at the bottom of the viewport on compact and touch layouts. */
  compactSheet?: boolean;
  open?: boolean;
  onOpenChange?(open: boolean): void;
  /**
   * As the menu closes, before focus returns to the trigger; `preventDefault()` keeps it where
   * an item's action put it (a quick action focuses the composer).
   */
  onCloseAutoFocus?(e: Event): void;
  /**
   * Draw the menu open in place (no portal, not modal, never closes): the reference set and the
   * catalog only.
   */
  inline?: boolean;
  /**
   * A form `Select`'s list (spec §6.2): with `anchored`, the content is a `listbox` and the items
   * are `option`s (`aria-selected`, `data-value` = the item id); without a filter the focus
   * starts on the selected option.
   */
  listbox?: boolean;
  /** The id of the element that names the menu, in place of `label`. */
  labelledBy?: string;
  /**
   * An anchored menu's own filter (the model menu, §6.16.3): shown above `threshold` items (in
   * place of {@link MENU_FILTER_THRESHOLD}), with its own field label and empty line.
   */
  filter?: MenuFilter;
};

/** A filter field of its own for an anchored menu: when it shows and what it says. */
export type MenuFilter = { threshold: number; label: string; empty: string };

/** An anchored menu with more items than this has a filter field at its top. */
export const MENU_FILTER_THRESHOLD = 10;

/** The space kept between an anchored menu and the viewport edge (px). */
export const MENU_COLLISION_PADDING = 8;

export type MenuPlacementInput = {
  /** The trigger's top and bottom edges in the viewport (px). */
  triggerTop: number;
  triggerBottom: number;
  viewportHeight: number;
  /** The menu's natural height: everything shown, nothing capped (px). */
  contentHeight: number;
  /** The first side to try, also preferred when neither fits and the room is equal. */
  prefer?: "top" | "bottom";
  /** The design cap (default `layout.menu-max-height`). */
  maxHeight?: number;
  /** Between the trigger and the menu (default 4). */
  gap?: number;
  /** Kept from the viewport edge (default {@link MENU_COLLISION_PADDING}). */
  padding?: number;
};

/**
 * Where an anchored menu opens and how tall it may be (spec §6.16.3): its height is the smaller of
 * the design cap and the room from the trigger to the viewport edge on its side, minus the gap and
 * the collision padding. It tries the preferred side first (top for the composer toolbar, bottom
 * by default), then the other side. If neither fits, it opens on the side with more room. The menu
 * takes `side` from it when it opens; its height is then CSS's (the same min, with Radix's live
 * room on that side), so `maxHeight` is what that CSS comes to at the moment of opening.
 */
export function menuPlacement(i: MenuPlacementInput): {
  side: "top" | "bottom";
  maxHeight: number;
} {
  const cap = i.maxHeight ?? SIZES.layout["menu-max-height"];
  const gap = i.gap ?? 4;
  const pad = i.padding ?? MENU_COLLISION_PADDING;
  const want = Math.min(i.contentHeight, cap);
  const room = {
    top: i.triggerTop - gap - pad,
    bottom: i.viewportHeight - i.triggerBottom - gap - pad,
  };
  const prefer = i.prefer ?? "bottom";
  const other = prefer === "top" ? "bottom" : "top";
  const side =
    room[prefer] >= want || (room[other] < want && room[prefer] >= room[other]) ? prefer : other;
  return { side, maxHeight: Math.max(0, Math.min(cap, room[side])) };
}

/**
 * The entries a filter query keeps (case-insensitive substring of the label or of the item's
 * `keywords`): the matching items, each group label that still heads a match, each `group` with
 * its matching items (all of them when its title matches), and the notes; separators drop while
 * filtering. An empty query keeps everything.
 */
export function filterMenuEntries(entries: ConvMenuEntry[], query: string): ConvMenuEntry[] {
  const q = query.trim().toLocaleLowerCase();
  if (q === "") return entries;
  const hit = (e: ConvMenuItem) =>
    e.label.toLocaleLowerCase().includes(q) ||
    (e.keywords?.toLocaleLowerCase().includes(q) ?? false);
  const out: ConvMenuEntry[] = [];
  let label: ConvMenuEntry | null = null;
  for (const e of entries) {
    if (e.kind === "label") label = e;
    else if (e.kind === "note") out.push(e);
    else if (e.kind === "group") {
      // a group whose title matches keeps all its items; otherwise its matching ones
      const items = e.label.toLocaleLowerCase().includes(q) ? e.items : e.items.filter(hit);
      if (items.length > 0) out.push({ ...e, items });
    } else if (e.kind === "item" && hit(e)) {
      if (label !== null) {
        out.push(label);
        label = null;
      }
      out.push(e);
    }
  }
  return out;
}

/**
 * Whether a conversation menu can open as the platform's action sheet: it has an item, every item
 * is a plain action (no choice of a set) and nothing else is in it but separators (a group label,
 * a note or segments would be lost there).
 */
export function isPlainConvMenu(entries: readonly ConvMenuEntry[]): boolean {
  return (
    entries.some((e) => e.kind === "item") &&
    entries.every((e) => e.kind === "separator" || (e.kind === "item" && e.checked === undefined))
  );
}

/** The items of the entries, those inside groups included. */
export function itemsOf(entries: ConvMenuEntry[]): ConvMenuItem[] {
  return entries.flatMap((e) => {
    if (e.kind === "item") return [e];
    if (e.kind === "group") return e.items;
    return [];
  });
}

export function itemCount(entries: ConvMenuEntry[]): number {
  return itemsOf(entries).length;
}

export function entryKey(e: ConvMenuEntry, i: number): string {
  if (e.kind === "item") return e.id;
  if (e.kind === "label" || e.kind === "segments" || e.kind === "group") {
    return `${e.kind[0]}${i}:${e.label}`;
  }
  return `${e.kind[0]}${i}`;
}
