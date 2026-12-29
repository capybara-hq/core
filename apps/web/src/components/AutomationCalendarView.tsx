"use client";

import {
  formatDateTime,
  ListPage,
  ScheduleCalendar,
  type ScheduleCalendarCollapsed,
  type ScheduleCalendarItem,
  SIZE_CLASS_QUERIES,
  useNow,
  useTimeZone,
} from "@capybara-hq/design";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ComponentProps, useRef } from "react";
import type { ApiClientError } from "../lib/api";
import {
  type AutomationsUrl,
  type CalendarRange,
  calendarRangeLabels,
  collapsedState,
  dayIn,
  itemInstant,
  itemRef,
  itemState,
  parseRunPanelRef,
  placeIn,
  rangeBounds,
  rangeDays,
  refId,
  shiftDate,
} from "../lib/automation-calendar";
import type { AutomationNextRun, CalendarAnswer, CalendarTask } from "../lib/automations";
import { browserTimeZone } from "../lib/automations";
import { useRunPanelHash } from "../lib/automations-url";
import type { PersonRef } from "../lib/people";
import { agentsQuery } from "../lib/query/agents";
import { automationCalendarQuery, automationsQuery } from "../lib/query/automations";
import { retryOnMountOf } from "../lib/query/client";
import { useMemberNames } from "../lib/query/member-names";
import { AutomationRunSheet } from "./AutomationRunSheet";
import { useCalendarDayLabel, useCalendarWords } from "./automation-calendar-words";
import { ErrorFrame } from "./ErrorFrame";

type Header = ComponentProps<typeof ListPage>["header"];

/** Polling while the range holds now: runs start and finish (calendar spec §9). */
const LIVE_MS = 60_000;

type CalendarTranslator = ReturnType<typeof useTranslations<"automations.calendar">>;
type AutomationsTranslator = ReturnType<typeof useTranslations<"automations">>;
type CalendarWords = ReturnType<typeof useCalendarWords>;
type CalendarDayLabel = ReturnType<typeof useCalendarDayLabel>;
type DrawnRangeState = { range: CalendarRange; date: string; answer: CalendarAnswer };

function resolveDrawnRange(
  isPlaceholderData: boolean,
  shown: DrawnRangeState | null,
  data: CalendarAnswer | undefined,
  range: CalendarRange,
  date: string,
): DrawnRangeState | null {
  if (isPlaceholderData) return shown;
  if (data !== undefined) return { range, date, answer: data };
  return null;
}

function calendarItemMark(
  it: CalendarAnswer["items"][number],
  tc: CalendarTranslator,
): string | undefined {
  if (it.kind !== "run") return undefined;
  if (it.trial) return tc("trial");
  if (it.manual) return tc("manual");
  return undefined;
}

function buildCalendarItems(args: {
  answer: CalendarAnswer | null;
  taskOf: Map<string, CalendarTask>;
  timeZone: string;
  all: boolean;
  meta(task: CalendarTask | undefined): string | undefined;
  personOf(id: string): PersonRef | null;
  departed: string;
  dayLabel: CalendarDayLabel;
  words: CalendarWords;
  tc: CalendarTranslator;
}): ScheduleCalendarItem[] {
  return (args.answer?.items ?? []).map((it) => {
    const ms = itemInstant(it);
    const task = args.taskOf.get(it.taskId);
    const state = itemState(it);
    const { day, minute, time } = placeIn(ms, args.timeZone);
    const title = task?.name ?? it.taskId;
    const m = args.meta(task);
    const mark = calendarItemMark(it, args.tc);
    const parts = { title, day: args.dayLabel(day), time, state: args.words.state(state) };
    const label =
      m !== undefined
        ? args.tc("itemLabel", { ...parts, meta: m })
        : args.tc("itemNoMetaLabel", parts);
    return {
      id: refId(itemRef(it)),
      day,
      minute,
      time,
      title,
      ...(m !== undefined ? { meta: m } : {}),
      ...(args.all && task !== undefined
        ? { person: args.personOf(task.accountId) ?? { name: args.departed, avatarUrl: null } }
        : {}),
      state,
      ...(mark !== undefined ? { mark } : {}),
      label: mark !== undefined ? args.tc("itemMarkLabel", { label, mark }) : label,
    };
  });
}

function buildCollapsedDays(args: {
  answer: CalendarAnswer | null;
  taskOf: Map<string, CalendarTask>;
  dayLabel: CalendarDayLabel;
  words: CalendarWords;
  tc: CalendarTranslator;
}): ScheduleCalendarCollapsed[] {
  return (args.answer?.collapsed ?? []).map((c) => {
    const task = args.taskOf.get(c.taskId);
    const title = task?.name ?? c.taskId;
    const summary = args.words.collapsedSummary(task, c.count);
    const day = args.dayLabel(c.day);
    return {
      id: refId({ kind: "day", taskId: c.taskId, day: c.day }),
      day: c.day,
      title,
      summary,
      ...(c.failed > 0 ? { failed: args.tc("collapsedFailed", { n: c.failed }) } : {}),
      state: collapsedState(c),
      label:
        c.failed > 0
          ? args.tc("collapsedFailedLabel", { title, summary, day, n: c.failed })
          : args.tc("collapsedLabel", { title, summary, day }),
    };
  });
}

function buildCalendarEmpty(args: {
  answer: CalendarAnswer | null;
  isPlaceholderData: boolean;
  itemsCount: number;
  collapsedCount: number;
  scopeTasks: AutomationNextRun[] | undefined;
  drawnRange: CalendarRange;
  toMs: number;
  timeZone: string;
  tc: CalendarTranslator;
  go(next: Partial<AutomationsUrl>): void;
}): ComponentProps<typeof ScheduleCalendar>["empty"] {
  if (
    !args.answer ||
    args.answer.truncated ||
    args.isPlaceholderData ||
    args.itemsCount > 0 ||
    args.collapsedCount > 0
  ) {
    return undefined;
  }
  const active = (args.scopeTasks ?? []).filter((s) => s.status === "active");
  if (args.scopeTasks !== undefined && args.scopeTasks.length > 0 && active.length === 0) {
    return {
      text: args.tc("allPaused"),
      hint: args.tc("allPausedHint"),
      action: { label: args.tc("showList"), onSelect: () => args.go({ view: "list" }) },
    };
  }
  const next = active
    .map((s) => (s.nextRunAt === null ? Number.NaN : Date.parse(s.nextRunAt)))
    .filter((ms) => Number.isFinite(ms) && ms >= args.toMs)
    .sort((a, b) => a - b)[0];
  return {
    text: args.tc(args.drawnRange === "month" ? "emptyMonth" : "emptyWeek"),
    ...(next !== undefined
      ? {
          hint: args.tc("nextRun", { at: formatDateTime(new Date(next), "full", args.timeZone) }),
          action: {
            label: args.tc("jumpToNext"),
            onSelect: () => args.go({ date: dayIn(next, args.timeZone) }),
          },
        }
      : {}),
  };
}

function buildCalendarCallout(args: {
  off: boolean;
  answer: CalendarAnswer | null;
  horizonDay: string | null;
  drawnRange: CalendarRange;
  t: AutomationsTranslator;
  tc: CalendarTranslator;
}): ComponentProps<typeof ListPage>["callout"] {
  if (args.off) {
    return { tone: "warn" as const, children: args.t("turnedOff") };
  }
  if (args.answer?.truncated && args.horizonDay !== null) {
    return {
      tone: "warn" as const,
      children: args.tc(args.drawnRange === "month" ? "truncatedMonth" : "truncatedWeek", {
        day: args.horizonDay.slice(5),
      }),
    };
  }
  return undefined;
}

function buildCalendarFootnote(args: {
  answer: CalendarAnswer | null;
  horizonMs: number;
  horizonDay: string | null;
  toMs: number;
  timeZone: string;
  tc: CalendarTranslator;
}): string {
  const parts = [args.tc("zone", { zone: args.timeZone })];
  if (
    args.answer &&
    !args.answer.truncated &&
    args.horizonMs < args.toMs &&
    args.horizonDay !== null
  ) {
    parts.push(args.tc("horizon", { day: args.horizonDay.slice(5) }));
  }
  return parts.join(" ");
}

function selectedCalendarId(panel: ReturnType<typeof useRunPanelHash>[0]): string | undefined {
  if (panel === null) return undefined;
  return refId(
    panel.kind === "day" ? { kind: "day", taskId: panel.taskId, day: panel.day } : panel,
  );
}

function calendarErrorProp(
  failed: ApiClientError | null,
  onRetry: () => void,
): { error?: { retry(): void; code?: string } } {
  if (failed === null) return {};
  return {
    error: {
      retry: onRetry,
      ...(failed.code ? { code: failed.code } : {}),
    },
  };
}

function useCalendarData(args: {
  orgId: string;
  range: CalendarRange;
  date: string;
  timeZone: string;
  all: boolean;
  holdsNow: boolean;
}) {
  const bounds = rangeBounds(args.range, args.date, args.timeZone);
  const calQ = automationCalendarQuery(args.orgId, {
    ...bounds,
    timeZone: args.timeZone,
    all: args.all,
  });
  const cal = useQuery({
    ...calQ,
    placeholderData: keepPreviousData,
    refetchInterval: args.holdsNow ? LIVE_MS : false,
    retryOnMount: retryOnMountOf(calQ.queryKey),
  });
  const shown = useRef<DrawnRangeState | null>(null);
  if (cal.data !== undefined && !cal.isPlaceholderData) {
    shown.current = { range: args.range, date: args.date, answer: cal.data };
  }
  const agentsQ = agentsQuery(args.orgId);
  const agents = useQuery({ ...agentsQ, retryOnMount: retryOnMountOf(agentsQ.queryKey) }).data;
  const allQ = automationsQuery(args.orgId, "all");
  const allTasks = useQuery({
    ...allQ,
    enabled: args.all,
    retryOnMount: retryOnMountOf(allQ.queryKey),
  }).data?.items;
  const names = useMemberNames(args.orgId, args.all);
  const readyNames = args.all && names.kind === "ready" ? names : null;
  return {
    cal,
    shown: shown.current,
    agents: agents?.agents ?? [],
    allTasks,
    people: readyNames?.people ?? {},
    refs: readyNames?.refs ?? {},
  };
}

function buildCalendarMeta(args: {
  task: CalendarTask | undefined;
  all: boolean;
  agentName(id: string): string;
  people: Record<string, string>;
  departed: string;
  tc: CalendarTranslator;
}): string | undefined {
  if (args.task === undefined) return undefined;
  const agent = args.agentName(args.task.agentId);
  return args.all
    ? args.tc("metaWithCreator", {
        agent,
        person: args.people[args.task.accountId] ?? args.departed,
      })
    : agent;
}

function buildCalendarScope(
  admin: boolean,
  value: "mine" | "all",
  go: (next: Partial<AutomationsUrl>) => void,
  tc: CalendarTranslator,
) {
  if (!admin) return undefined;
  return {
    value,
    onChange: (v: "mine" | "all") => go({ scope: v }),
    labels: { mine: tc("mine"), all: tc("all") },
  };
}

function calendarNavigatePatch(
  to: "prev" | "next" | "today",
  range: CalendarRange,
  date: string,
): Partial<AutomationsUrl> {
  if (to === "today") return { date: null };
  return { date: shiftDate(range, date, to === "prev" ? -1 : 1) };
}

function calendarDayClickPatch(day: string, range: CalendarRange): Partial<AutomationsUrl> {
  // A month's day number opens its week; a phone's agenda day button only picks the day
  // (read at the tap: the agenda is the CSS layout below 600).
  const phone = window.matchMedia(SIZE_CLASS_QUERIES.compact).matches;
  return phone || range === "week" ? { date: day } : { range: "week", date: day };
}

function buildScheduleOptionalProps(args: {
  selected: string | undefined;
  scope: ReturnType<typeof buildCalendarScope>;
  empty: ComponentProps<typeof ScheduleCalendar>["empty"];
  failed: ApiClientError | null;
  onRetry(): void;
  notLoadedFrom: string | undefined;
}) {
  return {
    ...(args.selected !== undefined ? { selectedId: args.selected } : {}),
    ...(args.scope ? { scope: args.scope } : {}),
    ...(args.empty ? { empty: args.empty } : {}),
    ...calendarErrorProp(args.failed, args.onRetry),
    ...(args.notLoadedFrom !== undefined ? { notLoadedFrom: args.notLoadedFrom } : {}),
  };
}

function NoTasksEmptyPage({ header, off }: { header: Header; off: boolean }) {
  const t = useTranslations("automations");
  return (
    <ListPage
      header={header}
      {...(off ? { callout: { tone: "warn" as const, children: t("turnedOff") } } : {})}
      empty={{
        text: t("empty"),
        hint: t("emptyHint"),
        action: { label: t("new"), variant: "primary" as const, href: "/automations/new" },
      }}
    />
  );
}

/**
 * The calendar view of `/automations` (calendar spec §4, §8, §9): ListPage with the page head's tabs
 * and `ScheduleCalendar` (week or month, the phone's agenda by CSS), the range read with the
 * previous range kept while the next one loads, a live poll while the range holds now, the admin
 * whole-organization scope and the run panel (`AutomationRunSheet`, its item in the address hash).
 */
export function AutomationCalendarView({
  orgId,
  accountId,
  admin,
  url,
  setUrl,
  header,
  tasks,
  off,
}: {
  orgId: string;
  accountId: string;
  admin: boolean;
  url: AutomationsUrl;
  setUrl(next: AutomationsUrl): void;
  header: Header;
  /** My tasks' status and next run (the empty state); null while they load. */
  tasks: AutomationNextRun[] | null;
  off: boolean;
}) {
  const t = useTranslations("automations");
  const tc = useTranslations("automations.calendar");
  const departed = useTranslations("people")("departed");
  const words = useCalendarWords();
  const dayLabel = useCalendarDayLabel();
  const timeZone = useTimeZone() ?? browserTimeZone() ?? "UTC";
  const now = useNow(LIVE_MS);
  const today = dayIn(now, timeZone);
  const date = url.date ?? today;
  const all = admin && url.scope === "all";
  const bounds = rangeBounds(url.range, date, timeZone);
  const holdsNow = Date.parse(bounds.from) <= now && now < Date.parse(bounds.to);
  const { cal, shown, agents, allTasks, people, refs } = useCalendarData({
    orgId,
    range: url.range,
    date,
    timeZone,
    all,
    holdsNow,
  });
  const agentName = (id: string) => agents.find((a) => a.id === id)?.definition.name || id;
  /** The creator as a person: the member, else null (drawn as "Former member"; never the id). */
  const personOf = (id: string): PersonRef | null => refs[id] ?? null;
  const [panel, setPanel] = useRunPanelHash();

  const go = (next: Partial<AutomationsUrl>) => setUrl({ ...url, ...next });
  const scope = buildCalendarScope(admin, url.scope, go, tc);

  // A failed first read is the page's error state; a failed range change keeps the grid.
  const failed = cal.isError ? (cal.error as ApiClientError | null) : null;
  if (failed !== null && shown === null) {
    return <ErrorFrame reset={() => void cal.refetch()} />;
  }
  // Nothing at all yet (no task of mine and no org-wide scope to switch to): the list's empty state.
  if (tasks !== null && tasks.length === 0 && !admin) {
    return <NoTasksEmptyPage header={header} off={off} />;
  }

  // What the grid draws: this range's answer (kept when a background refresh fails, with the
  // error line), the previous range's while this one loads, nothing when this range failed.
  const drawn = resolveDrawnRange(cal.isPlaceholderData, shown, cal.data, url.range, date);
  const loading = drawn === null && failed === null;
  const answer = drawn?.answer ?? null;
  const drawnRange = drawn?.range ?? url.range;
  const drawnDate = drawn?.date ?? date;
  const days = rangeDays(drawnRange, drawnDate);
  const taskOf = new Map((answer?.tasks ?? []).map((task) => [task.id, task]));
  const meta = (task: CalendarTask | undefined) =>
    buildCalendarMeta({ task, all, agentName, people, departed, tc });

  const items = buildCalendarItems({
    answer,
    taskOf,
    timeZone,
    all,
    meta,
    personOf,
    departed,
    dayLabel,
    words,
    tc,
  });
  const collapsed = buildCollapsedDays({ answer, taskOf, dayLabel, words, tc });

  const horizonMs = answer ? Date.parse(answer.horizon) : Number.POSITIVE_INFINITY;
  const horizonDay = answer ? dayIn(horizonMs, timeZone) : null;
  const toMs = Date.parse(rangeBounds(drawnRange, drawnDate, timeZone).to);
  const footnote = buildCalendarFootnote({ answer, horizonMs, horizonDay, toMs, timeZone, tc });

  // Empty range: the next planned run (of the scope's tasks) and a way to it, or "all paused".
  const scopeTasks = all ? allTasks : (tasks ?? undefined);
  const empty = buildCalendarEmpty({
    answer,
    isPlaceholderData: cal.isPlaceholderData,
    itemsCount: items.length,
    collapsedCount: collapsed.length,
    scopeTasks,
    drawnRange,
    toMs,
    timeZone,
    tc,
    go,
  });
  const callout = buildCalendarCallout({ off, answer, horizonDay, drawnRange, t, tc });
  const selected = selectedCalendarId(panel);
  const notLoadedFrom = answer?.truncated && horizonDay !== null ? horizonDay : undefined;
  const optionalProps = buildScheduleOptionalProps({
    selected,
    scope,
    empty,
    failed,
    onRetry: () => void cal.refetch(),
    notLoadedFrom,
  });

  return (
    <>
      <ListPage header={header} {...(callout ? { callout } : {})}>
        <ScheduleCalendar
          range={drawnRange}
          days={days}
          today={today}
          now={now}
          timeZone={timeZone}
          items={items}
          collapsed={collapsed}
          onSelect={(id) => setPanel(parseRunPanelRef(id))}
          onNavigate={(to) => go(calendarNavigatePatch(to, url.range, date))}
          onRange={(range) => go({ range })}
          {...calendarRangeLabels(url.range, date)}
          footnote={footnote}
          loading={loading}
          refreshing={cal.isPlaceholderData && cal.isFetching}
          onDay={(day) => go(calendarDayClickPatch(day, url.range))}
          day={date}
          {...optionalProps}
        />
      </ListPage>
      <AutomationRunSheet
        orgId={orgId}
        accountId={accountId}
        all={all}
        timeZone={timeZone}
        panel={panel}
        answer={answer}
        agentName={agentName}
        person={personOf}
        onOpen={setPanel}
      />
    </>
  );
}
