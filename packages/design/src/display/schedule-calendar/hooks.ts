import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useDesignT } from "../../provider";
import type { ScheduleCalendarProps, Stop } from "./types";
import { fill, parseDay } from "./utils";

/** Weekday names and the full day label from the design i18n (never `toLocaleString`). */
export function useDayWords() {
  const t = useDesignT();
  const weekdays = t("scheduleCalendar.weekdays").split(",");
  const narrow = t("scheduleCalendar.weekdaysNarrow").split(",");
  const months = t("scheduleCalendar.months").split(",");
  const label = (day: string) => {
    const p = parseDay(day);
    return fill(t("scheduleCalendar.dayLabel"), {
      m: p.m,
      d: p.d,
      w: weekdays[p.wd] ?? "",
      mon: months[p.m - 1] ?? "",
    });
  };
  return { weekdays, narrow, label };
}

/** Roving focus over the grid's stops (spec §6.40 keys), shared by the week and month grids. */
export function useRoving(
  stops: Stop[],
  props: ScheduleCalendarProps,
  move: (from: Stop, key: string) => Stop | undefined,
) {
  const { days, today, selectedId, onNavigate } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<string | null>(null);
  // the weekday (or today) PageUp / PageDown / t asked for, and the range it was asked from
  const pending = useRef<{ want: number | "today"; from: string } | null>(null);
  const todayIndex = days.indexOf(today);
  const fallback =
    stops.find((s) => s.key === `i:${selectedId}` || s.key === `c:${selectedId}`)?.key ??
    stops.find((s) => s.dayIndex === todayIndex)?.key ??
    stops[0]?.key;
  const current = active !== null && stops.some((s) => s.key === active) ? active : fallback;

  const focusKey = (key: string) => {
    setActive(key);
    ref.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus();
  };

  // After PageUp / PageDown / t, focus lands on the same weekday (or today) of the new range. The
  // days change first and the items later (the page keeps the previous answer while it reads), so
  // the request waits until the new range has stops; meanwhile focus rests on the grid itself.
  const daysKey = days.join(",");
  const stopsKey = stops.map((s) => s.key).join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the range or its stops change
  useEffect(() => {
    const p = pending.current;
    if (p === null || p.from === daysKey) return;
    const grid = ref.current;
    const at = document.activeElement;
    const ours = at === null || at === document.body || (grid?.contains(at) ?? false);
    if (!ours) {
      pending.current = null;
      return;
    }
    if (stops.length === 0) {
      if (at !== grid) grid?.focus();
      return;
    }
    pending.current = null;
    const target =
      p.want === "today"
        ? stops.find((s) => s.dayIndex === days.indexOf(today))
        : stops.find((s) => s.dayIndex % 7 === p.want);
    const key = target?.key ?? stops[0]?.key;
    if (key) focusKey(key);
  }, [daysKey, stopsKey]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-key]");
    const from = stops.find((s) => s.key === el?.dataset.key);
    if (!from) return;
    let to: Stop | undefined;
    switch (e.key) {
      case "Home":
        to = stops[0];
        break;
      case "End":
        to = stops[stops.length - 1];
        break;
      case "PageUp":
      case "PageDown":
        e.preventDefault();
        pending.current = { want: from.dayIndex % 7, from: daysKey };
        onNavigate(e.key === "PageUp" ? "prev" : "next");
        return;
      case "t":
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        pending.current = { want: "today", from: daysKey };
        onNavigate("today");
        return;
      case "ArrowUp":
      case "ArrowDown":
      case "ArrowLeft":
      case "ArrowRight":
        to = move(from, e.key);
        break;
      default:
        return;
    }
    e.preventDefault();
    if (to) focusKey(to.key);
  };

  const stop = (key: string) => ({
    "data-key": key,
    tabIndex: key === current ? 0 : -1,
    onFocus: () => setActive(key),
  });
  return { ref, onKeyDown, stop };
}
