import type { IconName } from "../../icons/paths";
import { SIZES } from "../../tokens";
import type { Placed, ScheduleCalendarItem, ScheduleCalendarState } from "./types";

export const STATE_ICON: Record<ScheduleCalendarState, IconName> = {
  upcoming: "clock",
  running: "spinner",
  completed: "check",
  failed: "circle-x",
  skipped: "ban",
};

/** One block is half an hour high; blocks whose half hours overlap share the column. */
export const SLOT = 30;
/**
 * At most two side by side (three in a 154 px day column left about 51 px each: an icon and a
 * clipped time); with more, the second place is "+N".
 */
export const MAX_LANES = 2;
/** The month cell lists three lines; with more, the third is "+N more". */
export const MONTH_LINES = 3;
/** Scroll to 07:00, or an hour before the earliest item when that is earlier. */
export const SCROLL_HOUR = 7;
export const HOUR_PX = SIZES.layout["calendar-hour"];

export function fill(template: string, args: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => String(args[k] ?? ""));
}

export function parseDay(day: string): { y: number; m: number; d: number; wd: number } {
  const [y = 1970, m = 1, d = 1] = day.split("-").map(Number);
  // Monday 0 … Sunday 6; the date is plain data (no clock, no zone)
  const wd = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  return { y, m, d, wd };
}

/** The viewer-local minute of `now` in `timeZone`, or null for a zone Intl does not know. */
export function minuteIn(now: number, timeZone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === "hour")?.value);
    const m = Number(parts.find((p) => p.type === "minute")?.value);
    return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
  } catch {
    return null;
  }
}

export const top = (minute: number): string =>
  `calc(var(--cb-layout-calendar-hour) * ${minute / 60})`;

export const minuteOf = (p: Placed) => (p.kind === "item" ? p.item.minute : p.minute);

/**
 * A day's blocks side by side: clusters of overlapping half hours, lanes assigned in time order;
 * a cluster that needs more than two lanes keeps the first and puts the rest in "+N" (the second).
 */
export function placeDay(items: ScheduleCalendarItem[]): Placed[] {
  const sorted = [...items].sort((a, b) => a.minute - b.minute || a.id.localeCompare(b.id));
  const out: Placed[] = [];
  let cluster: ScheduleCalendarItem[] = [];
  let end = -1;
  const flush = () => {
    if (cluster.length === 0) return;
    const laneEnd: number[] = [];
    const lane = new Map<string, number>();
    for (const it of cluster) {
      let l = laneEnd.findIndex((e) => e <= it.minute);
      if (l < 0) {
        l = laneEnd.length;
        laneEnd.push(0);
      }
      laneEnd[l] = it.minute + SLOT;
      lane.set(it.id, l);
    }
    const lanes = laneEnd.length;
    if (lanes <= MAX_LANES) {
      for (const it of cluster)
        out.push({ kind: "item", item: it, lane: lane.get(it.id) ?? 0, lanes });
    } else {
      const rest: ScheduleCalendarItem[] = [];
      for (const it of cluster) {
        const l = lane.get(it.id) ?? 0;
        if (l < MAX_LANES - 1) out.push({ kind: "item", item: it, lane: l, lanes: MAX_LANES });
        else rest.push(it);
      }
      const first = rest[0]?.minute ?? 0;
      out.push({ kind: "more", items: rest, minute: first, lane: MAX_LANES - 1, lanes: MAX_LANES });
    }
    cluster = [];
    end = -1;
  };
  for (const it of sorted) {
    if (cluster.length > 0 && it.minute >= end) flush();
    cluster.push(it);
    end = Math.max(end, it.minute + SLOT);
  }
  flush();
  return out.sort((a, b) => minuteOf(a) - minuteOf(b) || a.lane - b.lane);
}

/** The tooltip of an item's block: its label, then the creator's name when it has a person. */
export const itemTitle = (it: ScheduleCalendarItem) =>
  it.person ? `${it.label} · ${it.person.name}` : it.label;

/** Pick the active agenda day: explicit `day` when in range, else `today` when in range, else first. */
export function pickAgendaDay(days: string[], today: string, day?: string): string {
  if (day && days.includes(day)) return day;
  if (days.includes(today)) return today;
  return days[0] ?? "";
}
