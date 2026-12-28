import { useDesignT } from "../../provider";
import { SkeletonGroup, SkeletonText } from "../skeleton";
import { useDayWords, useRoving } from "./hooks";
import { ChipLine, EmptyOver, ItemLine, MorePopover } from "./parts";
import type { MonthLine, ScheduleCalendarProps, Stop } from "./types";
import { fill, itemTitle, MONTH_LINES, parseDay } from "./utils";

export function MonthGrid(props: ScheduleCalendarProps) {
  const { days, today, items, collapsed, selectedId, onSelect, onDay, rangeLabel } = props;
  const { loading, empty, notLoadedFrom } = props;
  const t = useDesignT();
  const words = useDayWords();
  const loaded = (day: string) => notLoadedFrom === undefined || day < notLoadedFrom;
  // the month the grid is about: its middle day is always inside it (6 × 7 from the Monday before the 1st)
  const shown = days[Math.floor(days.length / 2)]?.slice(0, 7) ?? "";
  const lines: MonthLine[][] = days.map((day) =>
    loaded(day) && !loading
      ? [
          ...collapsed
            .filter((c) => c.day === day)
            .map((chip) => ({ kind: "chip" as const, chip })),
          ...items
            .filter((it) => it.day === day)
            .sort((a, b) => a.minute - b.minute || a.id.localeCompare(b.id))
            .map((item) => ({ kind: "item" as const, item })),
        ]
      : [],
  );

  const stops: Stop[] = [];
  days.forEach((day, i) => {
    if (onDay) stops.push({ key: `d:${day}`, dayIndex: i, minute: -2 });
    const all = lines[i] ?? [];
    const visible = all.length > MONTH_LINES ? all.slice(0, MONTH_LINES - 1) : all;
    for (const l of visible)
      stops.push({
        key: l.kind === "chip" ? `c:${l.chip.id}` : `i:${l.item.id}`,
        dayIndex: i,
        minute: l.kind === "chip" ? -1 : l.item.minute,
      });
    if (all.length > MONTH_LINES) stops.push({ key: `m:${day}`, dayIndex: i, minute: 1440 });
  });
  const roving = useRoving(stops, props, (from, key) => {
    const at = stops.findIndex((s) => s.key === from.key);
    if (key === "ArrowLeft") return stops[at - 1];
    if (key === "ArrowRight") return stops[at + 1];
    // Up / Down: the same place in the week above / below (a day further when that one is empty)
    const inDay = stops.filter((s) => s.dayIndex === from.dayIndex);
    const pos = inDay.findIndex((s) => s.key === from.key);
    const step = key === "ArrowUp" ? -7 : 7;
    for (let d = from.dayIndex + step; d >= 0 && d < days.length; d += step) {
      const there = stops.filter((s) => s.dayIndex === d);
      if (there.length > 0) return there[Math.min(pos, there.length - 1)];
    }
    return undefined;
  });

  return (
    // biome-ignore lint/a11y/useSemanticElements: a grid of day groups, not a fieldset of form controls
    <div
      className="cb-scal-grid"
      data-part="schedule-calendar-grid"
      data-view="month"
      role="group"
      aria-label={rangeLabel}
      aria-busy={loading ? true : undefined}
      ref={roving.ref}
      tabIndex={-1}
      onKeyDown={roving.onKeyDown}
    >
      <div className="cb-scal-month-head" aria-hidden="true">
        {words.weekdays.map((w) => (
          <span key={w} className="cb-scal-weekday" data-part="schedule-calendar-weekday">
            {w}
          </span>
        ))}
      </div>
      <SkeletonGroup label={t("scheduleCalendar.loading")} active={Boolean(loading)}>
        <div className="cb-scal-month" data-part="schedule-calendar-month">
          {days.map((day, i) => {
            const p = parseDay(day);
            const label = words.label(day);
            const all = lines[i] ?? [];
            const over = all.length > MONTH_LINES;
            const visible = over ? all.slice(0, MONTH_LINES - 1) : all;
            const rest = over ? all.slice(MONTH_LINES - 1) : [];
            const isToday = day === today;
            const number = (
              <span
                className="cb-scal-number"
                data-part="schedule-calendar-number"
                data-today={isToday ? "true" : undefined}
              >
                {p.d}
              </span>
            );
            return (
              // biome-ignore lint/a11y/useSemanticElements: a day's runs, named by the day
              <div
                key={day}
                className="cb-scal-cell"
                data-part="schedule-calendar-cell"
                data-outside={day.slice(0, 7) === shown ? undefined : "true"}
                data-today={isToday ? "true" : undefined}
                role="group"
                aria-label={label}
              >
                <h3 className="cb-sr-only">{label}</h3>
                <div className="cb-scal-cell-head">
                  {onDay ? (
                    <button
                      type="button"
                      className="cb-scal-daynum"
                      data-part="schedule-calendar-day-number"
                      aria-label={fill(t("scheduleCalendar.openDay"), { day: label })}
                      onClick={() => onDay(day)}
                      {...roving.stop(`d:${day}`)}
                    >
                      {number}
                    </button>
                  ) : (
                    <span className="cb-scal-daynum" data-part="schedule-calendar-day-number">
                      {number}
                    </span>
                  )}
                  {loaded(day) ? null : (
                    <span className="cb-scal-not-loaded" data-part="schedule-calendar-not-loaded">
                      {t("scheduleCalendar.notLoaded")}
                    </span>
                  )}
                </div>
                {loading && i % 3 === 0 ? (
                  <span className="cb-scal-cell-skeleton">
                    <SkeletonText width="70%" size="small" />
                  </span>
                ) : null}
                {visible.map((l) => {
                  const id = l.kind === "chip" ? l.chip.id : l.item.id;
                  const state = l.kind === "chip" ? l.chip.state : l.item.state;
                  const lineLabel = l.kind === "chip" ? l.chip.label : l.item.label;
                  const lineTitle = l.kind === "chip" ? l.chip.label : itemTitle(l.item);
                  return (
                    <button
                      key={id}
                      type="button"
                      className="cb-scal-line"
                      data-part="schedule-calendar-line"
                      data-state={state}
                      data-selected={id === selectedId ? "true" : undefined}
                      aria-current={id === selectedId ? "true" : undefined}
                      aria-label={lineLabel}
                      title={lineTitle}
                      onClick={() => onSelect(id)}
                      {...roving.stop(`${l.kind === "chip" ? "c" : "i"}:${id}`)}
                    >
                      {l.kind === "chip" ? <ChipLine chip={l.chip} /> : <ItemLine item={l.item} />}
                    </button>
                  );
                })}
                {over ? (
                  <MorePopover
                    head={label}
                    items={all.flatMap((l) => (l.kind === "item" ? [l.item] : []))}
                    collapsed={all.flatMap((l) => (l.kind === "chip" ? [l.chip] : []))}
                    onSelect={onSelect}
                    selectedId={selectedId}
                    trigger={
                      <button
                        type="button"
                        className="cb-scal-line cb-scal-more-line"
                        data-part="schedule-calendar-more"
                        aria-label={fill(t("scheduleCalendar.moreLabel"), {
                          n: rest.length,
                          day: label,
                        })}
                        {...roving.stop(`m:${day}`)}
                      >
                        {fill(t("scheduleCalendar.moreItems"), { n: rest.length })}
                      </button>
                    }
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      </SkeletonGroup>
      {empty && !loading ? <EmptyOver empty={empty} /> : null}
    </div>
  );
}
