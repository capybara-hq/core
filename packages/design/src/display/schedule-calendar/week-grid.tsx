import { type CSSProperties, useLayoutEffect, useRef } from "react";
import { useDesignT } from "../../provider";
import { SkeletonGroup } from "../skeleton";
import { useDayWords, useRoving } from "./hooks";
import { ChipLine, EmptyOver, ItemLine, MorePopover, SkeletonBlocks } from "./parts";
import type { Placed, ScheduleCalendarProps, Stop } from "./types";
import {
  fill,
  HOUR_PX,
  itemTitle,
  minuteIn,
  minuteOf,
  parseDay,
  placeDay,
  SCROLL_HOUR,
  top,
} from "./utils";

export function WeekGrid(props: ScheduleCalendarProps) {
  const { days, today, now, timeZone, items, collapsed, selectedId, onSelect, rangeLabel } = props;
  const { loading, empty, notLoadedFrom } = props;
  const t = useDesignT();
  const words = useDayWords();
  const loaded = (day: string) => notLoadedFrom === undefined || day < notLoadedFrom;
  const perDay = days.map((day) =>
    loaded(day) && !loading ? placeDay(items.filter((it) => it.day === day)) : [],
  );
  const chips = days.map((day) =>
    loaded(day) && !loading ? collapsed.filter((c) => c.day === day) : [],
  );
  const hasLane = chips.some((c) => c.length > 0);

  const stops: Stop[] = [];
  days.forEach((_, i) => {
    for (const c of chips[i] ?? []) stops.push({ key: `c:${c.id}`, dayIndex: i, minute: -1 });
    for (const p of perDay[i] ?? [])
      stops.push({
        key: p.kind === "item" ? `i:${p.item.id}` : `m:${days[i]}:${p.minute}`,
        dayIndex: i,
        minute: minuteOf(p),
      });
  });
  const roving = useRoving(stops, props, (from, key) => {
    const inDay = stops.filter((s) => s.dayIndex === from.dayIndex);
    const at = inDay.findIndex((s) => s.key === from.key);
    if (key === "ArrowUp") return inDay[at - 1];
    if (key === "ArrowDown") return inDay[at + 1];
    const step = key === "ArrowLeft" ? -1 : 1;
    for (let d = from.dayIndex + step; d >= 0 && d < days.length; d += step) {
      const there = stops.filter((s) => s.dayIndex === d);
      if (there.length === 0) continue;
      return there.reduce((best, s) =>
        Math.abs(s.minute - from.minute) < Math.abs(best.minute - from.minute) ? s : best,
      );
    }
    return undefined;
  });

  // open at 07:00, or an hour before the week's earliest item when that is earlier (instant)
  const scrollRef = useRef<HTMLDivElement>(null);
  const earliest = Math.min(...perDay.flat().map(minuteOf), SCROLL_HOUR * 60 + 60);
  const scrollTo = Math.max(0, Math.min(SCROLL_HOUR * 60, Math.floor(earliest / 60) * 60 - 60));
  const daysKey = days.join(",");
  // the person scrolled this range: later answers (loading ending, items arriving) keep their place
  const scrolled = useRef<{ days: string; byUser: boolean; set: number | null }>({
    days: daysKey,
    byUser: false,
    set: null,
  });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const s = scrolled.current;
    if (s.days !== daysKey) {
      s.days = daysKey;
      s.byUser = false;
    }
    if (s.byUser) return;
    const want = (scrollTo / 60) * HOUR_PX;
    s.set = want;
    if (el.scrollTop !== want) el.scrollTop = want;
  }, [daysKey, scrollTo]);
  // a scroll event at the position we set is ours; anywhere else the person moved the grid
  const onScroll = () => {
    const s = scrolled.current;
    const el = scrollRef.current;
    if (el && (s.set === null || Math.abs(el.scrollTop - s.set) > 1)) s.byUser = true;
  };

  const nowMinute = days.includes(today) ? minuteIn(now, timeZone) : null;
  const hours = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`);

  const block = (p: Placed, day: string) => {
    const pos: CSSProperties = {
      top: top(minuteOf(p)),
      left: `${(p.lane * 100) / p.lanes}%`,
      width: `calc(${100 / p.lanes}% - 2px)`,
    };
    if (p.kind === "more") {
      const label = fill(t("scheduleCalendar.moreLabel"), {
        n: p.items.length,
        day: words.label(day),
      });
      return (
        <MorePopover
          key={`m:${p.minute}`}
          items={p.items}
          head={words.label(day)}
          onSelect={onSelect}
          selectedId={selectedId}
          trigger={
            <button
              type="button"
              className="cb-scal-more"
              data-part="schedule-calendar-more"
              aria-label={label}
              style={pos}
              {...roving.stop(`m:${day}:${p.minute}`)}
            >
              {fill(t("scheduleCalendar.more"), { n: p.items.length })}
            </button>
          }
        />
      );
    }
    const it = p.item;
    return (
      <button
        key={it.id}
        type="button"
        className="cb-scal-block"
        data-part="schedule-calendar-block"
        data-state={it.state}
        data-selected={it.id === selectedId ? "true" : undefined}
        aria-current={it.id === selectedId ? "true" : undefined}
        aria-label={it.label}
        title={itemTitle(it)}
        style={pos}
        onClick={() => onSelect(it.id)}
        {...roving.stop(`i:${it.id}`)}
      >
        <ItemLine item={it} />
      </button>
    );
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: a grid of day groups, not a fieldset of form controls
    <div
      className="cb-scal-grid"
      data-part="schedule-calendar-grid"
      data-view="week"
      role="group"
      aria-label={rangeLabel}
      aria-busy={loading ? true : undefined}
      ref={roving.ref}
      tabIndex={-1}
      onKeyDown={roving.onKeyDown}
    >
      <div
        className="cb-scal-scroll"
        data-part="schedule-calendar-scroll"
        ref={scrollRef}
        onScroll={onScroll}
      >
        <div className="cb-scal-pin">
          <div className="cb-scal-band" aria-hidden="true">
            <span className="cb-scal-corner" />
            {days.map((day) => {
              const p = parseDay(day);
              const isToday = day === today;
              return (
                <div
                  key={day}
                  className="cb-scal-dayhead"
                  data-part="schedule-calendar-day-head"
                  data-today={isToday ? "true" : undefined}
                >
                  <span className="cb-scal-weekday">{words.weekdays[p.wd]}</span>
                  <span
                    className="cb-scal-date"
                    data-part="schedule-calendar-date"
                    data-today={isToday ? "true" : undefined}
                  >
                    {day.slice(5)}
                  </span>
                  {loaded(day) ? null : (
                    <span className="cb-scal-not-loaded" data-part="schedule-calendar-not-loaded">
                      {t("scheduleCalendar.notLoaded")}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {hasLane ? (
            <div className="cb-scal-band cb-scal-lane" data-part="schedule-calendar-lane">
              <span className="cb-scal-corner" />
              {days.map((day, i) => (
                <div key={day} className="cb-scal-lane-day">
                  {(chips[i] ?? []).map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="cb-scal-chip"
                      data-part="schedule-calendar-chip"
                      data-state={c.state}
                      data-selected={c.id === selectedId ? "true" : undefined}
                      aria-current={c.id === selectedId ? "true" : undefined}
                      aria-label={c.label}
                      title={c.label}
                      onClick={() => onSelect(c.id)}
                      {...roving.stop(`c:${c.id}`)}
                    >
                      <ChipLine chip={c} />
                    </button>
                  ))}
                </div>
              ))}
            </div>
          ) : null}
        </div>
        <SkeletonGroup label={t("scheduleCalendar.loading")} active={Boolean(loading)}>
          <div className="cb-scal-band cb-scal-body" data-part="schedule-calendar-body">
            <div className="cb-scal-axis" data-part="schedule-calendar-axis" aria-hidden="true">
              {hours.map((h) => (
                <span key={h} className="cb-scal-hour" data-part="schedule-calendar-hour">
                  {h}
                </span>
              ))}
            </div>
            {days.map((day, i) => {
              const label = words.label(day);
              return (
                // biome-ignore lint/a11y/useSemanticElements: a day's runs, named by the day
                <div
                  key={day}
                  className="cb-scal-day"
                  data-part="schedule-calendar-day"
                  data-today={day === today ? "true" : undefined}
                  role="group"
                  aria-label={label}
                >
                  <h3 className="cb-sr-only">{label}</h3>
                  {loading ? <SkeletonBlocks index={i} /> : null}
                  {(perDay[i] ?? []).map((p) => block(p, day))}
                  {day === today && nowMinute !== null ? (
                    <span
                      className="cb-scal-now"
                      data-part="schedule-calendar-now"
                      aria-hidden="true"
                      style={{ top: top(nowMinute) }}
                    />
                  ) : null}
                </div>
              );
            })}
          </div>
        </SkeletonGroup>
      </div>
      {empty && !loading ? <EmptyOver empty={empty} /> : null}
    </div>
  );
}
