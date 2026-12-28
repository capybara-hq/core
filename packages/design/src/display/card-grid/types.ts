import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import type { IconName } from "../../icons/paths";
import type { MenuItem } from "../../overlays/index";
import type { AvatarValue } from "../avatar";
import type { AvatarStackItem } from "../avatar-stack";
import type { PersonLike } from "../person-name";

/** A card's one primary action (spec §6.34): a `dense` `default` button, or a link. */
export type ObjectCardAction = {
  label: string;
  href?: string;
  onSelect?(): void;
  /** The action is running: the Button's loading state, and the card's other buttons wait. */
  loading?: boolean;
  /** An admin's configuration action: absent in the native touch shell (§6.72). */
  desktopOnly?: boolean;
};

/** One loaded card (spec §6.34). */
export type ObjectCardLoaded = {
  /**
   * An agent's `Avatar` at 40 (`null`, or left out: the initial square of `title`), `{ icon }`
   * for an object without a picture (a 40 px tile on `selected` with the 16 px icon), or
   * `{ image }` for a thing a plugin brings (a channel connection): the plugin's declared icon at
   * 24 on that tile, the initial of `title` without one or when it fails to load (maintainer
   * decision 2026-11-08). `{ text }` is a short code drawn whole on that tile (a project's key,
   * "ACC"; mono, at most four characters shown).
   */
  avatar?: AvatarValue | { icon: IconName } | { image: string | null } | { text: string };
  title: string;
  /** The title in the mono face (package names and ids), as `ObjectRow.mono`. */
  mono?: boolean;
  /**
   * Scope / kind chips and attention chips after the title, the same contract and look as
   * `ObjectRow.chips`; they wrap in the title line. On a phone's grouped row only the `warn`
   * chips stay (attention facts); the neutral ones are left out.
   */
  chips?: { label: string; tone?: "neutral" | "warn" }[];
  /**
   * The object is being changed (an install, an update, an enable), as `ObjectRow.busy`: the
   * spinner sits on the primary action, else on the ⋯ menu (or its lone item); the card's buttons
   * wait and the card is `aria-busy`.
   */
  busy?: boolean;
  /**
   * The detail page: the whole card opens it (the name is the card's one link). Left out for a
   * viewer who may not open the detail (a read-only list): the name is plain text, the card has
   * no hover and opens nothing.
   */
  href?: string;
  /** Prose, clamped to two lines; the full text is the line's `title` when it is cut off. */
  description?: string;
  /**
   * One mono line; as a list, the parts are joined with " · " and a `{ label, tone: "warn" }` part
   * is drawn in `warn` (as ObjectRow's meta), a `tone: "fail"` one in `fail`; a `{ person }` part
   * is a `PersonName` 16 (an agent's owner, spec §6.34).
   */
  meta?: string | (string | { label: string; tone: "warn" | "fail" } | { person: PersonLike })[];
  /**
   * How far the object is (a project's done / total items): a thin bar with the mono `done/total`
   * label, the foot's first line. `total` 0 draws an empty bar.
   */
  progress?: { done: number; total: number };
  /** Who works on the object (people and agents), an `AvatarStack` 24 at the foot's start. */
  members?: AvatarStackItem[];
  /**
   * The object's state at the head's right (Running, Error, Disabled): a mono `small` label, `ok` /
   * `warn` / `fail` in their color, `muted` in `faint` (as ObjectRow's state, §6.17).
   */
  state?: { label: string; tone: "ok" | "warn" | "fail" | "muted" };
  /** The card's one primary action (Start chat, Create from this, View), beside the link, never inside it. */
  primary?: ObjectCardAction;
  /** The ⋯ menu (spec §6.7: no menu of one; a lone safe item is drawn as a second button). */
  menu?: MenuItem[];
  /**
   * At most one button beside the ⋯ (spec §6.34, maintainer decision 2026-11-09: the connector
   * cards): with a `primary`, a lone safe menu item stays in the ⋯ menu instead of becoming a
   * second button. Without a primary it is still drawn as the card's one button.
   */
  oneButton?: boolean;
  /**
   * An on / off switch in the card's action area, before its buttons (a marketplace source's
   * enable / disable). `label` names it for assistive technology; it waits while `loading` or `busy`.
   */
  toggle?: {
    label: string;
    checked: boolean;
    onChange(next: boolean): void;
    disabled?: boolean;
    loading?: boolean;
  };
  /** The `li`'s id: a page anchor (`#connector-<id>`) that scrolls to this card. */
  id?: string;
  loading?: false;
};

/** A loaded card, or `{ loading: true }`: a skeleton card in the same anatomy. */
export type ObjectCardProps = ObjectCardLoaded | { loading: true };

/** Skeleton cards a loading grid shows: two rows of three at the content width. */
export const SKELETON_CARDS = 6;

/**
 * The roving tab stop of a CardGrid (spec §6.34): whether this card's controls are in the tab
 * order, and how the card tells the grid that focus entered it (also from its menu, a portal).
 */
export type Slot = {
  holder: boolean;
  onFocusCard(): void;
  /** The card is going away with focus inside it (its link, its buttons, its open menu). */
  onLeaveWithFocus(): void;
};
export const SlotContext = createContext<Slot | null>(null);

/** What the grid's one action sheet shows for the chosen card. */
export type SheetContent = { title: string; items: MenuItem[] };
/**
 * The grid's one action sheet (spec §6.34 "Phones"): a card chooses it with its content and keeps
 * it current while chosen; the grid draws one sheet for all its cards.
 */
export type SheetHost = {
  chosen: string | null;
  choose(key: string, content: SheetContent): void;
  /** The chosen card's content changed (a primary started or stopped running). */
  update(key: string, content: SheetContent): void;
  /** The card went away: a sheet it chose closes. */
  release(key: string): void;
};
export const SheetHostContext = createContext<SheetHost | null>(null);

/** What a sheet's content draws, to tell a real change from a re-render. */
export const sheetSignature = ({ title, items }: SheetContent) =>
  JSON.stringify([
    title,
    items.map((i) => (i === "separator" ? i : [i.label, i.href, i.disabled, i.danger])),
  ]);

/** The card's key in its grid, written on its `li` so the grid can find its link. */
export const CardKey = createContext<string | null>(null);

export const LINK = '[data-part="object-card-link"]';
export const CARD = '[data-part="object-card"]';
/** The cards the arrows move between: skeleton cards have no link and take no part. */
export const LOADED_CARD = `${CARD}:not([data-skeleton="true"])`;

/** One child of the grid with a key unique in the grid (fragments flattened). */
export type Entry = { key: string; node: ReactNode; holdable: boolean };

/**
 * The grid's children as a flat list: fragments are opened (their keys prefix their children's),
 * so a page may pass `<>{agents}{templates}</>`. A child holds the stop unless it is a skeleton
 * card (`ObjectCard loading`) or not an element.
 */
export function flatten(children: ReactNode, prefix = ""): Entry[] {
  const out: Entry[] = [];
  Children.toArray(children).forEach((child, i) => {
    if (isValidElement(child) && child.type === Fragment) {
      const el = child as ReactElement<{ children?: ReactNode }>;
      out.push(...flatten(el.props.children, `${prefix}${String(el.key ?? i)}/`));
      return;
    }
    const key = `${prefix}${isValidElement(child) && child.key !== null ? child.key : i}`;
    const holdable =
      isValidElement(child) && (child.props as { loading?: unknown }).loading !== true;
    out.push({ key, node: child, holdable });
  });
  return out;
}

/**
 * The card holding the tab stop: the stored card while it is there; when it has gone (deleted,
 * filtered out), its neighbour, the card now at its place (else the new last card); else the first.
 */
export function holderOf(
  keys: string[],
  stop: string | null,
  lastIndex: number,
): string | undefined {
  if (stop !== null && keys.includes(stop)) return stop;
  if (stop !== null && keys.length > 0) return keys[Math.min(lastIndex, keys.length - 1)];
  return keys[0];
}

/** Cards in the first visual row: the grid's column count (at least 1). */
export function columnsOf(cards: HTMLElement[]): number {
  const first = cards[0]?.getBoundingClientRect().top;
  if (first === undefined) return 1;
  let n = 0;
  for (const c of cards) {
    if (Math.abs(c.getBoundingClientRect().top - first) > 1) break;
    n += 1;
  }
  return Math.max(1, n);
}

/** The card the key moves to from `at`, or `at` when it stays (roving focus by row). */
export function moveTo(key: string, at: number, count: number, cols: number): number | null {
  const last = count - 1;
  switch (key) {
    case "ArrowRight":
      return Math.min(last, at + 1);
    case "ArrowLeft":
      return Math.max(0, at - 1);
    case "ArrowDown": {
      if (at + cols <= last) return at + cols;
      // a short last row: the last card, when it lies in a later row
      return Math.floor(last / cols) > Math.floor(at / cols) ? last : at;
    }
    case "ArrowUp":
      return at - cols >= 0 ? at - cols : at;
    case "Home":
      return 0;
    case "End":
      return last;
    default:
      return null;
  }
}

export function cardTabIndex(slot: Slot | null): number | undefined {
  if (slot === null) return undefined;
  return slot.holder ? 0 : -1;
}
