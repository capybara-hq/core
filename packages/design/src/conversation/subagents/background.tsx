import type { JSX, ReactNode } from "react";
import { IconButton } from "../../controls/button";
import { DateTime } from "../../display/date-time";
import { formatDuration } from "../../display/duration";
import { EmptyState } from "../../display/empty-state";
import { Icon } from "../../icons/icon";
import { useDesignLocale, useDesignT } from "../../provider";
import { useClock } from "../clock";
import { Spinner } from "../prose";
import { fillCopy } from "../tool-copy";
import type { SubagentStatus, SubagentWaitKind } from "./types";

// ── Background tasks and finished list ──────────────────────────────────────

/** A background Bash task's status (the web maps the kernel's task views onto it). */
export type BackgroundTaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "timed_out"
  | "lost"
  | "end_unknown";

/**
 * Why a recorded stop still waits for the device: `recorded` (the device has not applied it yet),
 * `unreachable` (the device did not answer), `failed` (the device's stop failed; attempted again).
 */
export type StopWaiting = "recorded" | "unreachable" | "failed";

export type BackgroundTaskItem = {
  kind: "task";
  id: string;
  /** The command's description, the row's name. */
  description: string;
  status: BackgroundTaskStatus;
  /** Epoch ms. */
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  /** A stop is under way (the kernel view's `stopping`): the row stays running, with no stop. */
  stopping?: boolean;
  /** With `stopping`: the stop is recorded and waits for the device, and why ({@link StopWaiting}). */
  stopWaiting?: StopWaiting;
  /** Drawn indented, under the sub-agent that started it. */
  nested?: boolean;
};

export type BackgroundSubagentItem = {
  kind: "subagent";
  stopping?: boolean;
  stopUnconfirmed?: boolean;
  id: string;
  name: string;
  status: SubagentStatus;
  /** What a `waiting` sub-agent waits for: its row shows that word instead of the clock. */
  waiting?: SubagentWaitKind;
  startedAt: number;
  finishedAt?: number;
  /** Its own background tasks, drawn nested under it while they run. */
  tasks?: BackgroundItem[];
};

export type BackgroundItem = BackgroundTaskItem | BackgroundSubagentItem;

const itemActive = (i: BackgroundItem): boolean =>
  i.kind === "task"
    ? i.status === "running"
    : i.stopping === true ||
      i.stopUnconfirmed === true ||
      i.status === "queued" ||
      i.status === "running" ||
      i.status === "waiting";

const itemName = (i: BackgroundItem): string => (i.kind === "task" ? i.description : i.name);

/** The word a finished task ends with: success is never colored, failure is `fail`. */
function taskStatusWord(
  status: Exclude<BackgroundTaskStatus, "running">,
  t: ReturnType<typeof useDesignT>,
): JSX.Element {
  switch (status) {
    case "completed":
      return (
        <span className="cb-muted" data-part="task-status">
          {t("background.done")}
        </span>
      );
    case "stopped":
      return (
        <span className="cb-muted" data-part="task-status">
          {t("background.stopped")}
        </span>
      );
    case "lost":
    case "end_unknown":
      return (
        <span className="cb-muted" data-part="task-status">
          {t(status === "lost" ? "background.lost" : "background.endUnknown")}
        </span>
      );
    case "failed":
      return (
        <span className="cb-fail-word" data-part="fail-word">
          {t("background.failed")}
        </span>
      );
    case "timed_out":
      return (
        <span className="cb-fail-word" data-part="fail-word">
          {t("background.timedOut")}
        </span>
      );
  }
}

function itemStatusWord(
  item: BackgroundItem,
  t: ReturnType<typeof useDesignT>,
): JSX.Element | null {
  if (item.kind === "task") {
    return item.status !== "running" ? taskStatusWord(item.status, t) : null;
  }
  if (item.stopping || item.stopUnconfirmed) return null;
  if (item.status === "failed") {
    return (
      <span className="cb-fail-word" data-part="fail-word">
        {t("background.failed")}
      </span>
    );
  }
  if (item.status === "limit") {
    return (
      <span className="cb-warn-word" data-part="limit-word">
        {t("agentMap.status.limit")}
      </span>
    );
  }
  if (item.status === "aborted") {
    return (
      <span className="cb-muted" data-part="task-status">
        {t("background.stopped")}
      </span>
    );
  }
  return null;
}

export type BackgroundTaskRowProps = {
  item: BackgroundItem;
  /** The clock for running rows. */
  now: number;
  /** Indented under its sub-agent. */
  nested?: boolean;
  /** A finished row also shows when it finished (the finished list). */
  showTime?: boolean;
  onStop(id: string): void;
  onOpen(id: string): void;
};

/**
 * One row of the "Background tasks" section (§6.16.17): a running one has the `spinner`, the name,
 * the elapsed time and a dense stop button; a stopping one says "Stopping..." instead of the button;
 * a sub-agent waiting for a person has no spinner and says what it waits for instead of the time;
 * a finished one has its status word and no spinner.
 */
export function BackgroundTaskRow({
  item,
  now,
  nested,
  showTime,
  onStop,
  onOpen,
}: BackgroundTaskRowProps): JSX.Element {
  const t = useDesignT();
  const locale = useDesignLocale();
  const name = itemName(item);
  const running = itemActive(item);
  const waiting = item.kind === "subagent" && item.status === "waiting";
  const end = running ? now : (item.finishedAt ?? now);
  const stopping = running && item.stopping === true;
  const scope = fillCopy(
    t(item.kind === "task" ? "background.stopTask" : "background.stopSubtree"),
    { name },
  );
  const waitingCopy = item.kind === "subagent" ? "background.requested" : "background.stopping";
  const isNested = nested === true || (item.kind === "task" && item.nested === true);
  return (
    <div
      className="cb-property-row cb-task-row"
      data-part="task-row"
      data-nested={isNested ? "true" : undefined}
    >
      {running && !waiting ? <Spinner /> : null}
      <button
        type="button"
        className="cb-property-link cb-property-name"
        onClick={() => onOpen(item.id)}
      >
        {name}
      </button>
      {itemStatusWord(item, t)}
      {waiting ? (
        <span className="cb-accent-word" data-part="waiting-word">
          {t(`subagent.waiting.${item.waiting ?? "approval"}`)}
        </span>
      ) : (
        <span className="cb-muted">
          {formatDuration(end - item.startedAt, locale, { live: running })}
        </span>
      )}
      {showTime === true && !running ? (
        <span className="cb-faint cb-task-time" data-part="task-time">
          <DateTime value={new Date(item.finishedAt ?? item.startedAt)} form="compact" />
        </span>
      ) : null}
      {stopping ? (
        <span className="cb-muted" role="status" aria-live="polite">
          {t(
            item.kind === "task" && item.stopWaiting
              ? `background.stopWaiting.${item.stopWaiting}`
              : waitingCopy,
          )}
        </span>
      ) : null}
      {running && !stopping ? (
        <IconButton
          density="dense"
          label={fillCopy(t("background.stop"), { name })}
          title={scope}
          aria-description={scope}
          icon={<Icon name="square" size={12} />}
          onClick={() => onStop(item.id)}
        />
      ) : null}
    </div>
  );
}

export type BackgroundTasksProps = {
  items: BackgroundItem[];
  /** The clock for running rows (default: the time now, ticking while a row runs). */
  now?: number;
  onStop(id: string): void;
  /** Opens a row's record on the right (without `onOpenCompleted`, also the newest finished one). */
  onOpen(id: string): void;
  /** "N completed ›" opens the list of finished items ({@link BackgroundFinishedList}). */
  onOpenCompleted?(): void;
  /** The "N completed ›" wording, given the count (default: the design copy). */
  completedLabel?: (n: number) => string;
};

function flatten(items: BackgroundItem[]): BackgroundItem[] {
  return items.flatMap((i) => [i, ...(i.kind === "subagent" ? flatten(i.tasks ?? []) : [])]);
}

/**
 * The "Background tasks" section body (§6.16.17): the running sub-agents and tasks (a sub-agent's
 * own tasks nested under it), then "N completed ›", counting finished tasks and sub-agents
 * together, which opens their list (`onOpenCompleted`), else the newest.
 */
export function BackgroundTasks({
  items,
  now,
  onStop,
  onOpen,
  onOpenCompleted,
  completedLabel,
}: BackgroundTasksProps): JSX.Element {
  const t = useDesignT();
  const all = flatten(items);
  const clock = useClock(
    all.some((i) => itemActive(i) && !(i.kind === "subagent" && i.status === "waiting")),
    now,
  );
  const finished = all.filter((i) => !itemActive(i));
  const newest = finished.reduce<BackgroundItem | undefined>(
    (best, i) =>
      best === undefined || (i.finishedAt ?? i.startedAt) > (best.finishedAt ?? best.startedAt)
        ? i
        : best,
    undefined,
  );
  // The rows are the section's own children, `space.1` apart (the reference's section gap).
  const rows = (list: BackgroundItem[], hasParent: boolean): ReactNode[] =>
    list.flatMap((i) => {
      const run = itemActive(i);
      return [
        ...(run
          ? [
              <BackgroundTaskRow
                key={i.id}
                item={i}
                now={clock}
                nested={hasParent}
                onStop={onStop}
                onOpen={onOpen}
              />,
            ]
          : []),
        ...(i.kind === "subagent" ? rows(i.tasks ?? [], true) : []),
      ];
    });
  return (
    <>
      {rows(items, false)}
      {finished.length > 0 || !all.some(itemActive) ? (
        <button
          type="button"
          className="cb-property-row cb-property-more"
          onClick={() => {
            if (onOpenCompleted) onOpenCompleted();
            else if (newest) onOpen(newest.id);
          }}
        >
          {completedLabel
            ? completedLabel(finished.length)
            : fillCopy(t("subagent.completed"), { n: finished.length })}
          <Icon name="chevron-right" size={12} />
        </button>
      ) : null}
    </>
  );
}

export type BackgroundFinishedListProps = {
  /** The section's items (as `BackgroundTasks` takes them); only the finished ones are listed. */
  items: BackgroundItem[];
  /** Opens a row's record (a task's output, a sub-agent's panel). */
  onOpen(id: string): void;
};

/**
 * The finished background tasks and sub-agents (§6.16.18, the body of the right panel "N
 * completed ›" opens), newest first: each row the name (opening it), the status word, the elapsed
 * time and when it finished. Sub-agents' own tasks are listed as rows of their own.
 */
export function BackgroundFinishedList({
  items,
  onOpen,
}: BackgroundFinishedListProps): JSX.Element {
  const t = useDesignT();
  const finished = flatten(items)
    .filter((i) => !itemActive(i))
    .map((i) => (i.kind === "task" && i.nested ? { ...i, nested: false } : i))
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
  if (finished.length === 0)
    return <EmptyState size="panel" text={t("background.finishedEmpty")} />;
  return (
    <div className="cb-task-list" data-part="background-finished-list">
      {finished.map((i) => (
        <BackgroundTaskRow key={i.id} item={i} now={0} showTime onStop={() => {}} onOpen={onOpen} />
      ))}
    </div>
  );
}
