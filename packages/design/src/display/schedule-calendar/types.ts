import type { PersonLike } from "../person-name";

/** A run's state on the calendar (spec §6.40, scheduled tasks calendar design §6.2). */
export type ScheduleCalendarState = "upcoming" | "running" | "completed" | "failed" | "skipped";

/** One run or planned occurrence, already placed in the viewer's zone by the page. */
export type ScheduleCalendarItem = {
  id: string;
  /** YYYY-MM-DD, viewer-local. */
  day: string;
  /** Minutes after the viewer-local midnight, 0..1439. */
  minute: number;
  /** The time drawn in the block (e.g. "09:00"). */
  time: string;
  /** The task name. */
  title: string;
  /** The agent's name (and the creator's in the org-wide view), where there is room. */
  meta?: string;
  state: ScheduleCalendarState;
  /** A mark after the name (e.g. dry run / manual). */
  mark?: string;
  /** The full accessible name (e.g. "Daily brief, Research assistant, Nov 12 Thu 09:00, Completed"). */
  label: string;
  /**
   * The task's creator (spec §6.40): a 16 circle avatar at the end of the block, the name only in
   * the block's tooltip.
   */
  person?: PersonLike;
};

/** A dense task's day, one chip instead of its blocks (scheduled tasks calendar design §5.4). */
export type ScheduleCalendarCollapsed = {
  id: string;
  day: string;
  /** The task name. */
  title: string;
  /** Summary text (e.g. "Hourly · 24 runs"). */
  summary: string;
  /** The failures of the day (e.g. "2 failed"), drawn in `fail` with `circle-x`. */
  failed?: string;
  state: ScheduleCalendarState;
  label: string;
};

export type ScheduleCalendarProps = {
  /** `agenda` forces the phone's day list at every width; below 600 CSS shows it anyway. */
  range: "week" | "month" | "agenda";
  /** The viewer-local days shown (YYYY-MM-DD): 7 for a week, 42 (6 × 7, Monday first) for a month. */
  days: string[];
  today: string;
  /** Epoch ms (the page's `useNow`): the now line. */
  now: number;
  /** The viewer's zone, used only to place the now line. */
  timeZone: string;
  items: ScheduleCalendarItem[];
  collapsed: ScheduleCalendarCollapsed[];
  selectedId?: string;
  onSelect(id: string): void;
  onNavigate(to: "prev" | "next" | "today"): void;
  onRange(range: "week" | "month"): void;
  /** Range label (e.g. "2026-11-09 – 11-15" / "2026-11"): toolbar label, grid name, and live text. */
  rangeLabel: string;
  /** Optional visual alternative when the full label does not fit between the arrows. */
  rangeLines?: readonly [string, string];
  /** Org admins only: mine / all scope switcher. */
  scope?: {
    value: "mine" | "all";
    onChange(value: "mine" | "all"): void;
    labels: { mine: string; all: string };
  };
  /** The zone and horizon line under the grid. */
  footnote?: string;
  /** Nothing to show yet: the grid frame with skeleton blocks. */
  loading?: boolean;
  /** A range change in flight while the previous range stays drawn: a spinner by the label. */
  refreshing?: boolean;
  /** Nothing in the range: a panel EmptyState over the grid body. */
  empty?: { text: string; hint?: string; action?: { label: string; onSelect(): void } };
  /** The range failed to load: the load-failed line with retry, the grid kept. */
  error?: { retry(): void; code?: string };
  /** Days at or after it are drawn as not loaded (the kernel cut the range, design §5.5). */
  notLoadedFrom?: string;
  /** A day was picked: a month day number (go to its week) or an agenda day button. */
  onDay?(day: string): void;
  /** The agenda's day (the page's `date=`); default today when shown, else the first day. */
  day?: string;
};

export type Placed =
  | { kind: "item"; item: ScheduleCalendarItem; lane: number; lanes: number }
  | { kind: "more"; items: ScheduleCalendarItem[]; minute: number; lane: number; lanes: number };

/** One stop of the grid's roving focus. */
export type Stop = { key: string; dayIndex: number; minute: number };

export type MonthLine =
  | { kind: "chip"; chip: ScheduleCalendarCollapsed }
  | { kind: "item"; item: ScheduleCalendarItem };
