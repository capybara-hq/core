import type { ReactNode } from "react";
import type { UiView } from "../types.js";
import type { AvatarStackItem, AvatarValue, MenuItem } from "./primitives.js";
import type { EmptyStateProps, ListMoreProps } from "./templates.js";

// ---- data display ----

export interface DataTableColumn<T> {
  key: string;
  header: string;
  cell(row: T): ReactNode;
  align?: "left" | "right";
  tone?: "ink" | "muted";
  sortable?: boolean;
  width?: number;
  wrap?: boolean;
  fit?: boolean;
  interactive?: boolean;
  compact?: "title" | "subtitle" | "meta" | "trailing" | "hidden";
}
export interface DataTableProps<T> {
  columns: DataTableColumn<T>[];
  rows: T[];
  rowKey(row: T): string;
  /** The table's accessible name. */
  label: string;
  state?: "ready" | "loading" | "error";
  error?: { code: string; requestId?: string; onRetry(): void };
  empty?: { title: string; hint?: string; action?: ReactNode };
  noResults?: { description: string; onClear(): void };
  toolbar?: ReactNode;
  toolbarEnd?: ReactNode;
  activeKey?: string;
  onOpen?(row: T): void;
  rowMenu?(row: T): MenuItem[];
  isDisabled?(row: T): boolean;
  rowLabel?(row: T): string;
  sort?: { key: string; dir: "asc" | "desc"; onChange(key: string, dir: "asc" | "desc"): void };
  pagination?: {
    page: number;
    pageSize: number;
    total: number;
    pageSizes?: number[];
    onPage: (p: number) => void;
    onPageSize?: (s: number) => void;
  };
  rowHeight?: "dense" | "default" | "roomy";
  framed?: boolean;
}
export interface CellTitleProps {
  title: string;
  description?: string;
  trailing?: string;
  mono?: boolean;
  initial?: string;
}
export interface ItemListRow {
  id: string;
  tag?: { label: string; tone?: "default" | "accent" };
  title: string;
  meta?: string;
  status?: { label: string; tone?: "default" | "accent" };
  href?: string;
  actions?: ReactNode;
}
export interface ItemListProps extends ListMoreProps {
  label: string;
  rows?: ItemListRow[];
  children?: ReactNode;
  empty?: string | Omit<EmptyStateProps, "size">;
  inset?: "card" | "flush";
}
export interface ItemListItemProps {
  title: string;
  code?: string;
  marks?: ReactNode;
  tag?: { label: string; tone?: "default" | "accent" };
  href?: string;
  actions?: ReactNode;
  meta?: ReactNode;
  invalid?: boolean;
  children?: ReactNode;
}
export interface MarkdownProps {
  text: string;
}
export interface FilterChipProps {
  label: string;
  count?: number | string;
  selected: boolean;
  onSelect: () => void;
  density?: "dense" | "default" | "prominent";
}

// ---- cards, links, disclosure, status ----

export interface CardProps {
  /** A named primary button covering the card, independent of controls inside it. */
  action?: { label: string; onSelect: () => void } | undefined;
  title?: ReactNode;
  actions?: ReactNode;
  tone?: "default" | "danger" | "accent";
  children?: ReactNode;
}
export interface CardGridProps extends ListMoreProps {
  /** Use independent Card controls instead of roving ObjectCard links. */
  variant?: "content";
  /** The list's accessible name. */
  label: string;
  /** Skeleton cards: true for six, or a count. */
  loading?: boolean | number;
  empty?: EmptyStateProps;
  /** `ObjectCard`s or, in content grids, `Card`s with stable keys. */
  children?: ReactNode;
}
export interface ObjectCardAction {
  label: string;
  href?: string;
  onSelect?(): void;
  loading?: boolean;
}
export interface ObjectCardProps {
  /** An agent's avatar, a plugin-brought image (`{ image }`), or a short code (`{ text }`, "ACC"). */
  avatar?: AvatarValue | { image: string | null } | { text: string };
  title: string;
  mono?: boolean;
  /** Role or scope chips (neutral) and attention chips (`warn`) after the title. */
  chips?: { label: string; tone?: "neutral" | "warn" }[];
  busy?: boolean;
  /** The detail: the whole card opens it (the name is the card's one link). */
  href?: string;
  description?: string;
  /** A thin bar with the mono `done/total` label, the foot's first line. */
  progress?: { done: number; total: number };
  /** Who works on it: an AvatarStack 24 at the foot's start. */
  members?: AvatarStackItem[];
  /** One short mono line (counts, a version); a list is joined with " · ". */
  meta?: string | (string | { label: string; tone: "warn" | "fail" })[];
  state?: { label: string; tone: "ok" | "warn" | "fail" | "muted" };
  primary?: ObjectCardAction;
  menu?: MenuItem[];
  oneButton?: boolean;
  id?: string;
}
export interface DisclosureProps {
  /** The always-visible line; the whole line is the toggle. */
  summary: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?(open: boolean): void;
  children: ReactNode;
}
export interface StatusMarkProps {
  /** Icon, colour and the default word: running / success / failed / waiting / queued / cancelled / capped. */
  status: "running" | "success" | "failed" | "waiting" | "queued" | "cancelled" | "capped";
  /** The word instead of the default (e.g. "In progress" for a running item). */
  label?: string;
}

// ---- board and view blocks ----

export interface BoardColumn {
  id: string;
  title: string;
  count?: number;
  locked?: boolean;
  hint?: string;
}
export interface BoardCard {
  id: string;
  columnId: string;
}
export interface BoardProps<C extends BoardCard> {
  columns: BoardColumn[];
  cards: C[];
  /** The card's content: no buttons or links of its own (the card is the button). */
  renderCard(card: C): ReactNode;
  /** `index` in the target column without the moved card. A rejected promise snaps the card back. */
  onMove(cardId: string, toColumnId: string, index: number): void | Promise<void>;
  canMove?(card: C, toColumnId: string): boolean;
  onOpen?(cardId: string): void;
  empty?: ReactNode;
  loading?: boolean;
}
export interface ViewBlocksProps {
  view: UiView;
}
