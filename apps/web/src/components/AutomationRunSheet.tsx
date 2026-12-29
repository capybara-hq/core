"use client";

import {
  Button,
  DateTime,
  ErrorDetail,
  formatDateTime,
  ItemList,
  KeyValue,
  LinkButton,
  Sheet,
  Skeleton,
  Stack,
  Subsection,
  Text,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import {
  addDays,
  type CalendarItemState,
  itemRef,
  itemState,
  type RunPanelRef,
  startOfDay,
  timeIn,
} from "../lib/automation-calendar";
import {
  type CalendarAnswer,
  type CalendarItem,
  type CalendarTask,
  zoneOf,
} from "../lib/automations";
import type { PersonRef } from "../lib/people";
import { automationCalendarQuery } from "../lib/query/automations";
import { retryOnMountOf } from "../lib/query/client";
import { AutomationStateMark, useAutomationWords } from "./AutomationParts";
import { useCalendarDayLabel, useCalendarWords } from "./automation-calendar-words";
import { Person } from "./Person";

const STATE_ICON = {
  upcoming: "clock",
  running: "spinner",
  completed: "check",
  failed: "circle-x",
  skipped: "ban",
} as const;
const STATE_TONE = {
  upcoming: "muted",
  running: "accent",
  completed: "ink",
  failed: "fail",
  skipped: "muted",
} as const;

/** A calendar state as an icon and its word (the grid's encoding, calendar spec §6.2). */
function StateWord({ state }: { state: CalendarItemState }) {
  const words = useCalendarWords();
  return (
    <Text icon={STATE_ICON[state]} tone={STATE_TONE[state]}>
      {words.state(state)}
    </Text>
  );
}

const sameRef = (a: RunPanelRef, b: RunPanelRef) =>
  (a.kind === "run" && b.kind === "run" && a.id === b.id) ||
  (a.kind === "at" &&
    b.kind === "at" &&
    a.taskId === b.taskId &&
    Date.parse(a.at) === Date.parse(b.at));

const findItem = (items: CalendarItem[], ref: RunPanelRef) =>
  items.find((it) => sameRef(itemRef(it), ref));

function resolvePanelTaskId(panel: RunPanelRef, answer: CalendarAnswer): string | undefined {
  if (panel.kind === "day" || panel.kind === "at") return panel.taskId;
  return answer.items.find((it) => it.kind === "run" && it.id === panel.id)?.taskId;
}

function DayItemsList({
  panel,
  timeZone,
  dayItems,
  isError,
  loaded,
  onRetry,
  onOpen,
}: {
  panel: RunPanelRef;
  timeZone: string;
  dayItems: CalendarItem[];
  isError: boolean;
  loaded: boolean;
  onRetry(): void;
  onOpen(next: RunPanelRef | null): void;
}) {
  const t = useTranslations("automations.calendar.panel");
  const dayLabel = useCalendarDayLabel();
  if (isError) {
    return <DayLoadFailed onRetry={onRetry} />;
  }
  if (!loaded) {
    return <Skeleton rows={3} />;
  }
  return (
    <ItemList
      label={t("dayLabel", { day: dayLabel(panel.kind === "day" ? panel.day : "") })}
      empty={t("dayEmpty")}
      rows={dayItems.map((it) => {
        const state = itemState(it);
        return {
          id: it.kind === "run" ? it.id : it.scheduledFor,
          title: timeIn(Date.parse(it.scheduledFor), timeZone),
          actions: (
            <Stack direction="row" gap={8} align="center">
              <StateWord state={state} />
              <Button
                density="dense"
                onClick={() => panel.kind === "day" && onOpen({ ...panel, open: itemRef(it) })}
              >
                {t("view")}
              </Button>
            </Stack>
          ),
        };
      })}
    />
  );
}

function DayLoadFailed({ onRetry }: { onRetry(): void }) {
  const t = useTranslations("automations.calendar.panel");
  return (
    <Stack direction="row" gap={8} align="center">
      <Text tone="fail" icon="circle-x">
        {t("loadFailed")}
      </Text>
      <Button density="dense" onClick={onRetry}>
        {t("retry")}
      </Button>
    </Stack>
  );
}

function renderRunSheetBody(args: {
  open: RunPanelRef | null;
  item: CalendarItem | undefined;
  task: CalendarTask;
  accountId: string;
  timeZone: string;
  panel: RunPanelRef;
  dayRead: { isError: boolean; data: CalendarAnswer | undefined; refetch(): Promise<unknown> };
  onOpen(next: RunPanelRef | null): void;
}): ReactNode {
  if (args.open !== null && args.item !== undefined) {
    return (
      <ItemDetail
        item={args.item}
        task={args.task}
        own={args.task.accountId === args.accountId}
        timeZone={args.timeZone}
      />
    );
  }
  if (args.open !== null) {
    // An item of a collapsed day while the day is read.
    return args.dayRead.isError ? (
      <DayLoadFailed onRetry={() => void args.dayRead.refetch()} />
    ) : (
      <Skeleton rows={3} />
    );
  }
  const dayItems = (args.dayRead.data?.items ?? []).filter((it) => it.taskId === args.task.id);
  return (
    <DayItemsList
      panel={args.panel}
      timeZone={args.timeZone}
      dayItems={dayItems}
      isError={args.dayRead.isError}
      loaded={args.dayRead.data !== undefined}
      onRetry={() => void args.dayRead.refetch()}
      onOpen={args.onOpen}
    />
  );
}

/**
 * The run panel of the calendar (calendar spec §4.5): a 480 Sheet with no scrim, read-only, opened
 * from a block, a chip or a Popover item and named in the address hash. A run: its status line,
 * run details (status, why it was skipped, the error and the refused tools for my own task, trial /
 * manual, open conversation for the task's creator only) and task; an occurrence: planned run and
 * why it may still be skipped; a collapsed day: that task's items of the day (read with `taskId`),
 * each opening in the same Sheet with a way back. The footer opens the task page, the one place a
 * task is changed.
 */
export function AutomationRunSheet({
  orgId,
  accountId,
  all,
  timeZone,
  panel,
  answer,
  agentName,
  person,
  onOpen,
}: {
  orgId: string;
  accountId: string;
  all: boolean;
  timeZone: string;
  panel: RunPanelRef | null;
  /** The drawn range's answer (null while it loads). */
  answer: CalendarAnswer | null;
  agentName(id: string): string;
  person(id: string): PersonRef | null;
  onOpen(next: RunPanelRef | null): void;
}) {
  const t = useTranslations("automations.calendar.panel");
  const dayLabel = useCalendarDayLabel();
  // A collapsed day: that task's items of the day, never collapsed (the read the panel owns).
  const day = panel?.kind === "day" ? panel : null;
  const dayQ = automationCalendarQuery(orgId, {
    from: new Date(startOfDay(day?.day ?? "1970-01-01", timeZone)).toISOString(),
    to: new Date(startOfDay(addDays(day?.day ?? "1970-01-01", 1), timeZone)).toISOString(),
    timeZone,
    all,
    taskId: day?.taskId ?? "",
  });
  const dayRead = useQuery({
    ...dayQ,
    enabled: day !== null,
    retryOnMount: retryOnMountOf(dayQ.queryKey),
  });

  if (panel === null || answer === null) return null;
  const close = () => onOpen(null);
  const open = panel.kind === "day" ? (panel.open ?? null) : panel;
  const taskId = resolvePanelTaskId(panel, answer);
  const tasks = [...answer.tasks, ...(dayRead.data?.tasks ?? [])];
  const task = tasks.find((s) => s.id === taskId);
  // The item: in the range's answer, or (opened from a collapsed day) in the day's.
  const item =
    open === null
      ? undefined
      : (findItem(answer.items, open) ?? findItem(dayRead.data?.items ?? [], open));
  // Nothing to show for an item this range does not hold (a stale hash): no panel.
  if (task === undefined || (open !== null && item === undefined && panel.kind !== "day")) {
    return null;
  }

  const body = renderRunSheetBody({
    open,
    item,
    task,
    accountId,
    timeZone,
    panel,
    dayRead,
    onOpen,
  });

  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o) close();
      }}
      title={task.name}
      footer={
        <LinkButton href={`/automations/${encodeURIComponent(task.id)}`}>
          {t("openTask")}
        </LinkButton>
      }
    >
      <Stack gap={12}>
        {panel.kind === "day" && open !== null ? (
          <Stack direction="row">
            <Button
              density="dense"
              onClick={() => onOpen({ kind: "day", taskId: panel.taskId, day: panel.day })}
            >
              {t("back")}
            </Button>
          </Stack>
        ) : null}
        {panel.kind === "day" && open === null ? (
          <Text variant="h3">{t("day", { day: dayLabel(panel.day) })}</Text>
        ) : null}
        {body}
        <TaskRegion task={task} agentName={agentName} person={all ? person : null} />
      </Stack>
    </Sheet>
  );
}

function runKindKey(
  item: Extract<CalendarItem, { kind: "run" }>,
): "trial" | "manual" | "scheduled" {
  if (item.trial) return "trial";
  if (item.manual) return "manual";
  return "scheduled";
}

function RunDetailBody({
  item,
  task,
  own,
  state,
}: {
  item: Extract<CalendarItem, { kind: "run" }>;
  task: CalendarTask;
  own: boolean;
  state: ReturnType<typeof itemState>;
}) {
  const t = useTranslations("automations.calendar.panel");
  const tr = useTranslations("automations.runs");
  const rows: { k: ReactNode; v: ReactNode }[] = [
    { k: t("status"), v: <StateWord state={state} /> },
    { k: t("kind"), v: t(runKindKey(item)) },
    ...(item.skipReason !== null ? [{ k: t("reason"), v: tr(`skip.${item.skipReason}`) }] : []),
  ];
  return (
    <Stack gap={12}>
      <KeyValue rows={rows} />
      {own && item.error !== null ? (
        <ErrorDetail summary={t("failed")} detail={item.error} />
      ) : null}
      {own && (item.missingGrants ?? 0) > 0 ? (
        <Stack direction="row">
          <LinkButton density="dense" href={`/automations/${encodeURIComponent(task.id)}`}>
            {t("missing", { n: item.missingGrants ?? 0 })}
          </LinkButton>
        </Stack>
      ) : null}
      {own && item.conversationId !== null ? (
        <Stack direction="row">
          <LinkButton density="dense" href={`/chat/${encodeURIComponent(item.conversationId)}`}>
            {t("openConversation")}
          </LinkButton>
        </Stack>
      ) : null}
    </Stack>
  );
}

/** A run's or an occurrence's status line and 本次运行. */
function ItemDetail({
  item,
  task,
  own,
  timeZone,
}: {
  item: CalendarItem;
  task: CalendarTask;
  own: boolean;
  timeZone: string;
}) {
  const t = useTranslations("automations.calendar.panel");
  const state = itemState(item);
  const at = item.kind === "run" ? (item.firedAt ?? item.scheduledFor) : item.at;
  const when = formatDateTime(at, "full", timeZone);
  const shown =
    item.kind === "occurrence" && task.jitterSeconds > 0 ? t("about", { time: when }) : when;
  const taskZone = zoneOf(task.trigger);
  const elsewhere =
    taskZone !== null && taskZone !== timeZone
      ? t("taskZone", { zone: taskZone, time: formatDateTime(at, "compact", taskZone) })
      : null;
  return (
    <>
      <Stack direction="row" gap={12} align="center">
        <StateWord state={state} />
        <Text>{shown}</Text>
        {elsewhere !== null ? <Text tone="muted">{elsewhere}</Text> : null}
      </Stack>
      <Subsection variant="divided" title={t("run")}>
        {item.kind === "occurrence" ? (
          <Stack gap={8}>
            <Text>{t("planned")}</Text>
            <Text variant="prose" tone="muted">
              {t("plannedHint")}
            </Text>
          </Stack>
        ) : (
          <RunDetailBody item={item} task={task} own={own} state={state} />
        )}
      </Subsection>
    </>
  );
}

/** 任务: the schedule in words with its zone, the agent, where runs go, its status and next run. */
function TaskRegion({
  task,
  agentName,
  person,
}: {
  task: CalendarTask;
  agentName(id: string): string;
  person: ((id: string) => PersonRef | null) | null;
}) {
  const t = useTranslations("automations.calendar.panel");
  const tf = useTranslations("automations.form.mode");
  const when = useAutomationWords();
  const rows: { k: ReactNode; v: ReactNode }[] = [
    { k: t("schedule"), v: when(task.trigger, zoneOf(task.trigger) ?? undefined) },
    { k: t("agent"), v: agentName(task.agentId) },
    ...(person !== null
      ? [{ k: t("creator"), v: <Person person={person(task.accountId)} size={16} /> }]
      : []),
    { k: t("target"), v: tf(task.mode) },
    { k: t("taskStatus"), v: <AutomationStateMark task={task} /> },
    {
      k: t("nextRun"),
      v: task.nextRunAt !== null ? <DateTime value={task.nextRunAt} /> : t("none"),
    },
  ];
  return (
    <Subsection variant="divided" title={t("task")}>
      <KeyValue rows={rows} keyWidth="10ch" />
    </Subsection>
  );
}
