import type { ReactNode } from "react";

/** One column of a {@link Board} (spec §6.69). */
export interface BoardColumn {
  id: string;
  title: string;
  count?: number;
  /** A gate: still takes a drop (the plugin turns it into a request); the held card shows `hint`. */
  locked?: boolean;
  hint?: string;
}

/** The least a card carries: its id and its column. */
export interface BoardCard {
  id: string;
  columnId: string;
}

export interface BoardProps<C extends BoardCard> {
  columns: BoardColumn[];
  /** A column's cards in the order of this array. */
  cards: C[];
  /** The card's content: no buttons or links of its own (the card is the button). */
  renderCard(card: C): ReactNode;
  /** `index` in the target column without the moved card. A rejected promise snaps the card back. */
  onMove(cardId: string, toColumnId: string, index: number): void | Promise<void>;
  /** False refuses that drop. */
  canMove?(card: C, toColumnId: string): boolean;
  onOpen?(cardId: string): void;
  /** Drawn in place of the columns when there are no cards and the board is not loading. */
  empty?: ReactNode;
  loading?: boolean;
}

/** A card placed in a column at an index (the index counted without the card itself). */
export interface BoardPlace {
  cardId: string;
  columnId: string;
  index: number;
}

export type Form = "wide" | "compact";
export type Lanes<C> = Map<string, C[]>;
/** The column under the held card when it left its own: a drop target or a refused one. */
export type Over = "true" | "refused" | undefined;

export interface FormProps<C extends BoardCard> {
  columns: BoardColumn[];
  cards: C[];
  renderCard(card: C): ReactNode;
  canMove: ((card: C, toColumnId: string) => boolean) | undefined;
  onOpen: ((cardId: string) => void) | undefined;
  committed: BoardPlace | null;
  commit(move: BoardPlace): void;
  say(text: string): void;
}

export type Held = BoardPlace & {
  via: "keyboard" | "pointer";
  origin: { columnId: string; index: number };
};

export const COLUMN_DROP = "cb-board-column:";
/**
 * When a press becomes a drag (spec §6.69): a mouse after 6 px, so a click still opens the card;
 * a finger only after a 250 ms press that stays within 5 px, so a swipe still scrolls the columns
 * (a touch screen at medium or expanded width scrolls the board sideways).
 */
export const BOARD_ACTIVATION = {
  mouse: { distance: 6 },
  touch: { delay: 250, tolerance: 5 },
} as const;

/** The library's own announcements stay silent: the board speaks through its one live region. */
export const SILENT = {
  onDragStart: () => undefined,
  onDragMove: () => undefined,
  onDragOver: () => undefined,
  onDragEnd: () => undefined,
  onDragCancel: () => undefined,
};

export const fill = (text: string, vars: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ""));

/** The columns' cards in order, with `moves` applied one after another (original card objects). */
export function arrange<C extends BoardCard>(
  columns: BoardColumn[],
  cards: C[],
  moves: (BoardPlace | null | undefined)[],
): Lanes<C> {
  const lanes: Lanes<C> = new Map(columns.map((c) => [c.id, [] as C[]]));
  for (const card of cards) lanes.get(card.columnId)?.push(card);
  for (const move of moves) {
    if (!move || !lanes.has(move.columnId)) continue;
    let moved: C | undefined;
    for (const lane of lanes.values()) {
      const i = lane.findIndex((c) => c.id === move.cardId);
      if (i >= 0) {
        moved = lane.splice(i, 1)[0];
        break;
      }
    }
    if (!moved) continue;
    const target = lanes.get(move.columnId) as C[];
    target.splice(Math.max(0, Math.min(move.index, target.length)), 0, moved);
  }
  return lanes;
}

export function where<C extends BoardCard>(lanes: Lanes<C>, id: string) {
  for (const [columnId, lane] of lanes) {
    const index = lane.findIndex((c) => c.id === id);
    if (index >= 0) return { columnId, index };
  }
  return null;
}

export function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function isPromise(v: unknown): v is Promise<void> {
  return typeof (v as { then?: unknown } | undefined)?.then === "function";
}
