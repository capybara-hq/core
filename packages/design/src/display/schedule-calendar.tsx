import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, IconButton } from "../controls/button";
import { Icon } from "../icons/icon";
import { Menu, type MenuItem } from "../overlays/menus";
import { useDesignT } from "../provider";
import { Agenda } from "./schedule-calendar/agenda";
import { MonthGrid } from "./schedule-calendar/month-grid";
import type { ScheduleCalendarProps } from "./schedule-calendar/types";
import { WeekGrid } from "./schedule-calendar/week-grid";
import { Segmented } from "./tabs";

export type {
  ScheduleCalendarCollapsed,
  ScheduleCalendarItem,
  ScheduleCalendarProps,
  ScheduleCalendarState,
} from "./schedule-calendar/types";

function CalendarRange({
  rangeLabel,
  rangeLines,
}: Pick<ScheduleCalendarProps, "rangeLabel" | "rangeLines">) {
  const slot = useRef<HTMLSpanElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState(false);
  const canSplit = !!rangeLines;
  useLayoutEffect(() => {
    const available = slot.current;
    const full = label.current;
    if (!canSplit || !available || !full) return;
    // Keep the full text in flow to measure font and width changes in either layout.
    const measure = () =>
      setCompact(full.getBoundingClientRect().width > available.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(available);
    observer.observe(full);
    return () => observer.disconnect();
  }, [canSplit]);
  const lines = compact && rangeLines;
  return (
    <span className="cb-scal-range" data-part="schedule-calendar-range" ref={slot}>
      <span className="cb-scal-full" data-split={canSplit ? String(compact) : undefined}>
        <span ref={label}>{rangeLabel}</span>
      </span>
      {lines ? (
        <span className="cb-scal-lines" aria-hidden="true">
          <span>{lines[0]}</span>
          <span>{lines[1]}</span>
        </span>
      ) : null}
    </span>
  );
}

/**
 * The calendar of scheduled task runs (spec §6.40; scheduled tasks calendar design §4, §6, §7):
 * a week time grid (Monday first, 00–24, the now line, blocks of half an hour, two side by side
 * then "+N", the dense lane), a 6 × 7 month grid (three lines then "+N more") and the phone's
 * agenda (seven day buttons over the day's rows). The grid and the agenda are both drawn and CSS
 * shows the agenda in a frame below 580 (`range="agenda"` forces it). Plain props: the page places
 * every item in the viewer's zone; the component reads no clock and no zone of its own.
 */
export function ScheduleCalendar(props: ScheduleCalendarProps) {
  const { range, days, rangeLabel, scope, footnote, refreshing, error, onNavigate, onRange } =
    props;
  const t = useDesignT();
  const month = range === "month";
  const view: "week" | "month" =
    month || (range === "agenda" && days.length > 7) ? "month" : "week";
  const [announce, setAnnounce] = useState("");
  const prevLabel = useRef(rangeLabel);
  useEffect(() => {
    if (rangeLabel !== prevLabel.current) setAnnounce(rangeLabel);
    prevLabel.current = rangeLabel;
  }, [rangeLabel]);

  const viewOptions = [
    { value: "week", label: t("scheduleCalendar.week") },
    { value: "month", label: t("scheduleCalendar.month") },
  ];
  const options: MenuItem[] = [
    ...viewOptions.map((o) => ({
      label: o.label,
      checked: view === o.value,
      onSelect: () => onRange(o.value as "week" | "month"),
    })),
    ...(scope
      ? [
          "separator" as const,
          ...(["mine", "all"] as const).map((v) => ({
            label: scope.labels[v],
            checked: scope.value === v,
            onSelect: () => scope.onChange(v),
          })),
        ]
      : []),
  ];

  let grid: ReactNode = null;
  if (range !== "agenda") {
    grid = month ? <MonthGrid {...props} /> : <WeekGrid {...props} />;
  }

  return (
    <div className="cb-scal" data-part="schedule-calendar" data-range={range}>
      <div className="cb-scal-toolbar" data-part="schedule-calendar-toolbar">
        <Button onClick={() => onNavigate("today")}>{t("scheduleCalendar.today")}</Button>
        <IconButton
          label={t(
            view === "month" && range !== "agenda"
              ? "scheduleCalendar.prevMonth"
              : "scheduleCalendar.prevWeek",
          )}
          icon={<Icon name="chevron-left" />}
          onClick={() => onNavigate("prev")}
        />
        <CalendarRange {...props} />
        <IconButton
          label={t(
            view === "month" && range !== "agenda"
              ? "scheduleCalendar.nextMonth"
              : "scheduleCalendar.nextWeek",
          )}
          icon={<Icon name="chevron-right" />}
          onClick={() => onNavigate("next")}
        />
        {refreshing ? (
          <span
            className="cb-scal-spin"
            data-part="schedule-calendar-refreshing"
            aria-hidden="true"
          >
            <Icon name="spinner" size={12} />
          </span>
        ) : null}
        <span className="cb-scal-tools-end">
          <span className="cb-scal-wide">
            <Segmented
              label={t("scheduleCalendar.view")}
              options={viewOptions}
              value={view}
              onChange={(v) => onRange(v as "week" | "month")}
            />
            {scope ? (
              <Segmented
                label={t("scheduleCalendar.scope")}
                options={[
                  { value: "mine", label: scope.labels.mine },
                  { value: "all", label: scope.labels.all },
                ]}
                value={scope.value}
                onChange={(v) => scope.onChange(v as "mine" | "all")}
              />
            ) : null}
          </span>
          <span className="cb-scal-narrow">
            <Menu
              label={t("scheduleCalendar.options")}
              items={options}
              trigger={
                <IconButton label={t("scheduleCalendar.options")} icon={<Icon name="sliders" />} />
              }
            />
          </span>
        </span>
      </div>
      <div className="cb-sr-only" aria-live="polite" data-part="schedule-calendar-live">
        {announce}
      </div>
      <div className="cb-scal-box" data-part="schedule-calendar-box">
        {error ? (
          <div className="cb-scal-error" data-part="schedule-calendar-error" role="alert">
            <span className="cb-scal-error-text" data-part="schedule-calendar-error-text">
              <Icon name="circle-x" size={14} />
              {t("scheduleCalendar.failed")}
            </span>
            {error.code ? <span className="cb-scal-error-code">{error.code}</span> : null}
            <Button density="dense" onClick={error.retry}>
              {t("scheduleCalendar.retry")}
            </Button>
          </div>
        ) : null}
        {grid}
        <Agenda {...props} />
      </div>
      {footnote ? (
        <p className="cb-scal-footnote" data-part="schedule-calendar-footnote">
          {footnote}
        </p>
      ) : null}
    </div>
  );
}
