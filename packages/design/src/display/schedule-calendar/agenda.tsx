import type { ReactNode } from "react";
import { useDesignT } from "../../provider";
import { SkeletonGroup, SkeletonText } from "../skeleton";
import { useDayWords } from "./hooks";
import { ChipLine, EmptyOver, ItemLine } from "./parts";
import type { ScheduleCalendarProps } from "./types";
import { fill, itemTitle, parseDay, pickAgendaDay } from "./utils";

/** The phone's day list (design §7): seven day buttons over the chosen day's rows. */
export function Agenda(props: ScheduleCalendarProps) {
  const { days, today, items, collapsed, selectedId, onSelect, onDay, loading, empty } = props;
  const { notLoadedFrom } = props;
  const t = useDesignT();
  const words = useDayWords();
  const loaded = (day: string) => notLoadedFrom === undefined || day < notLoadedFrom;
  const chosen = pickAgendaDay(days, today, props.day);
  // a month's agenda pages by week: the seven days around the chosen one
  const start = Math.floor(Math.max(0, days.indexOf(chosen)) / 7) * 7;
  const week = days.slice(start, start + 7);
  const failedOn = (day: string) =>
    loaded(day) &&
    (items.some((it) => it.day === day && it.state === "failed") ||
      collapsed.some((c) => c.day === day && (c.state === "failed" || c.failed)));
  const chips = loaded(chosen) ? collapsed.filter((c) => c.day === chosen) : [];
  const rows = loaded(chosen)
    ? items
        .filter((it) => it.day === chosen)
        .sort((a, b) => a.minute - b.minute || a.id.localeCompare(b.id))
    : [];
  const chosenLabel = words.label(chosen);

  let body: ReactNode;
  if (loading) {
    body = (
      <SkeletonGroup label={t("scheduleCalendar.loading")}>
        {[0, 1, 2].map((i) => (
          <span key={i} className="cb-scal-row cb-scal-row-skeleton">
            <SkeletonText width={i === 1 ? "55%" : "70%"} />
          </span>
        ))}
      </SkeletonGroup>
    );
  } else if (empty) {
    body = <EmptyOver empty={empty} inline />;
  } else if (chips.length === 0 && rows.length === 0) {
    body = (
      <p className="cb-scal-day-empty" data-part="schedule-calendar-day-empty">
        {t(loaded(chosen) ? "scheduleCalendar.dayEmpty" : "scheduleCalendar.notLoaded")}
      </p>
    );
  } else {
    body = (
      <>
        {chips.map((c) => (
          <button
            key={c.id}
            type="button"
            className="cb-scal-row"
            data-part="schedule-calendar-row"
            data-state={c.state}
            data-selected={c.id === selectedId ? "true" : undefined}
            aria-current={c.id === selectedId ? "true" : undefined}
            aria-label={c.label}
            onClick={() => onSelect(c.id)}
          >
            <ChipLine chip={c} />
          </button>
        ))}
        {rows.map((it) => (
          <button
            key={it.id}
            type="button"
            className="cb-scal-row"
            data-part="schedule-calendar-row"
            data-state={it.state}
            data-selected={it.id === selectedId ? "true" : undefined}
            aria-current={it.id === selectedId ? "true" : undefined}
            aria-label={it.label}
            {...(it.person ? { title: itemTitle(it) } : {})}
            onClick={() => onSelect(it.id)}
          >
            <ItemLine item={it} />
            {it.meta ? (
              <span className="cb-scal-meta" data-part="schedule-calendar-meta">
                {it.meta}
              </span>
            ) : null}
          </button>
        ))}
      </>
    );
  }

  return (
    <div className="cb-scal-agenda" data-part="schedule-calendar-agenda">
      {/* biome-ignore lint/a11y/useSemanticElements: a row of day buttons */}
      <div className="cb-scal-agenda-days" role="group" aria-label={t("scheduleCalendar.days")}>
        {week.map((day) => {
          const p = parseDay(day);
          const label = words.label(day);
          const failed = failedOn(day);
          return (
            <button
              key={day}
              type="button"
              className="cb-scal-agenda-day"
              data-part="schedule-calendar-agenda-day"
              data-today={day === today ? "true" : undefined}
              aria-pressed={day === chosen}
              aria-current={day === today ? "date" : undefined}
              aria-label={failed ? fill(t("scheduleCalendar.dayFailed"), { day: label }) : label}
              onClick={() => onDay?.(day)}
            >
              <span className="cb-scal-agenda-wd">{words.narrow[p.wd]}</span>
              <span className="cb-scal-agenda-num">{p.d}</span>
              {failed ? (
                <span
                  className="cb-scal-dot"
                  data-part="schedule-calendar-dot"
                  aria-hidden="true"
                />
              ) : null}
            </button>
          );
        })}
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: the chosen day's runs, named by the day */}
      <div
        className="cb-scal-agenda-list"
        data-part="schedule-calendar-agenda-list"
        role="group"
        aria-label={chosenLabel}
        aria-busy={loading ? true : undefined}
      >
        {body}
      </div>
    </div>
  );
}
