"use client";

import {
  BackgroundFinishedList,
  type BackgroundItem,
  type BackgroundTaskItem,
  type BackgroundTaskStatus,
  BackgroundTasks,
  formatDuration,
  PropertySection,
  RightPanel,
  type StopWaiting,
  type SubagentStatus,
  subagentWaitKind,
  TaskOutputPanel,
  type TaskOutputUnavailable,
  useNow,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import type {
  BackgroundTaskOutput,
  BackgroundTaskUnavailable,
  BackgroundTaskView,
  SubagentView,
} from "../../lib/conversations";
import { taskOutputPollMs, taskOutputQuery } from "../../lib/query/conversation";
import { useErrorMessage } from "../../lib/use-error-message";

import type { SubtreeStops } from "./right-area/subtree-stops";

const statusOf = (s: string): SubagentStatus =>
  s === "queued" || s === "running" || s === "waiting" || s === "failed" || s === "aborted"
    ? s
    : "completed";

/** A kernel task's outcome as shown by the design components. */
const taskStatusOf = (task: BackgroundTaskView): BackgroundTaskStatus =>
  task.status === "lost" && task.lostReason === "stop_unconfirmed" ? "end_unknown" : task.status;

const ms = (iso: string | null): number | undefined => {
  if (iso === null) return undefined;
  const n = Date.parse(iso);
  return Number.isNaN(n) ? undefined : n;
};

/** Why a recorded stop still waits, as the design says it. */
const stopWaitingOf = (t: BackgroundTaskView): StopWaiting => t.stopFailure ?? "recorded";

/** A kernel task as the design's row (also the agent map's background rows). */
export function taskItem(t: BackgroundTaskView, stopping: ReadonlySet<string>): BackgroundTaskItem {
  const finishedAt = ms(t.finishedAt);
  return {
    kind: "task",
    id: t.id,
    description: t.description,
    status: taskStatusOf(t),
    startedAt: ms(t.startedAt) ?? 0,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    exitCode: t.exitCode,
    ...(t.stopping || stopping.has(t.id) ? { stopping: true } : {}),
    ...(t.stopWaiting ? { stopWaiting: stopWaitingOf(t) } : {}),
  };
}

/**
 * The section's items, newest first: the conversation's own tasks and its sub-agents, each
 * sub-agent with its own tasks under it. A sub-agent's task whose sub-agent the list does not show
 * (yet) stands on its own.
 */
export function backgroundItems(
  views: readonly SubagentView[],
  tasks: readonly BackgroundTaskView[],
  stopping: ReadonlySet<string> = new Set(),
  subtree?: SubtreeStops,
): BackgroundItem[] {
  const shown = new Set(views.map((v) => v.id));
  const own = tasks.filter((t) => t.subagentId === null || !shown.has(t.subagentId));
  const items: { at: number; item: BackgroundItem }[] = [
    ...own.map((t) => ({ at: ms(t.startedAt) ?? 0, item: taskItem(t, stopping) })),
    ...views.map((v) => {
      const finishedAt = ms(v.finishedAt);
      const children = tasks
        .filter((t) => t.subagentId === v.id)
        .map((t) => ({ ...taskItem(t, stopping), nested: true }));
      const item: BackgroundItem = {
        kind: "subagent",
        ...(subtree?.ids.has(v.id) ? { stopping: true } : {}),
        ...(subtree?.unconfirmed.has(v.id) ? { stopUnconfirmed: true } : {}),
        id: v.id,
        name: v.description || v.agentType,
        status: statusOf(v.status),
        ...(v.status === "waiting" ? { waiting: subagentWaitKind(v) } : {}),
        startedAt: ms(v.startedAt) ?? 0,
        ...(finishedAt !== undefined ? { finishedAt } : {}),
        ...(children.length > 0 ? { tasks: children } : {}),
      };
      return { at: ms(v.startedAt) ?? 0, item };
    }),
  ];
  // stable: at the same time the conversation's tasks come first
  return items.sort((a, b) => b.at - a.at).map((x) => x.item);
}

/**
 * The "Background tasks" properties section (spec §5.3, §5.6; background Bash spec §5): the running
 * background tasks and sub-agents (a sub-agent's own tasks nested under it) with their time, each
 * stoppable and openable, then "N completed ›" opening the list of the finished ones (`#bg`,
 * {@link BackgroundListPanel}). Shown only once the conversation has a task or a sub-agent.
 */
export function BackgroundSection({
  views,
  tasks,
  stopping,
  subtree,
  onStop,
  onOpen,
  onOpenCompleted,
}: {
  /** `GET …/subagents`, newest first. */
  views: readonly SubagentView[];
  /** `GET …/background-tasks`, newest first. */
  tasks: readonly BackgroundTaskView[];
  /** Tasks whose stop this page sent and the kernel has not answered yet. */
  stopping?: ReadonlySet<string>;
  subtree?: SubtreeStops;
  onStop(item: { kind: "task" | "subagent"; id: string }): void;
  onOpen(item: { kind: "task" | "subagent"; id: string }): void;
  onOpenCompleted(): void;
}) {
  const t = useTranslations("subagents");
  const kindOf = (id: string) => (tasks.some((x) => x.id === id) ? "task" : "subagent");
  // Work under way keeps the grant it started with (permission profiles): the section's hint
  // whenever some runs (it speaks of running work), without naming a per-task profile the list
  // does not record.
  const running =
    tasks.some((x) => x.status === "running") ||
    views.some((v) => v.status === "running" || v.status === "waiting" || v.status === "queued");
  return (
    <PropertySection title={t("background")} {...(running ? { hint: t("startingGrant") } : {})}>
      <BackgroundTasks
        items={backgroundItems(views, tasks, stopping, subtree)}
        onStop={(id) => onStop({ kind: kindOf(id), id })}
        onOpen={(id) => onOpen({ kind: kindOf(id), id })}
        onOpenCompleted={onOpenCompleted}
      />
    </PropertySection>
  );
}

/**
 * The finished background tasks and sub-agents in the right panel (`#bg`, what "N completed ›"
 * opens), newest first; a row opens its task's output (whose Back returns here) or its sub-agent.
 */
export function BackgroundListPanel({
  views,
  tasks,
  loading,
  subtree,
  onOpen,
  onClose,
  onFullscreen,
}: {
  views: readonly SubagentView[];
  tasks: readonly BackgroundTaskView[];
  subtree?: SubtreeStops;
  /** The list is still on its way. */
  loading: boolean;
  onOpen(item: { kind: "task" | "subagent"; id: string }): void;
  onClose(): void;
  onFullscreen(): void;
}) {
  const t = useTranslations("background");
  const kindOf = (id: string) => (tasks.some((x) => x.id === id) ? "task" : "subagent");
  return (
    <RightPanel
      title={t("finishedTitle")}
      onClose={onClose}
      {...(loading ? { state: "loading" as const } : { onFullscreen })}
    >
      {loading ? null : (
        <BackgroundFinishedList
          items={backgroundItems(views, tasks, undefined, subtree)}
          onOpen={(id) => onOpen({ kind: kindOf(id), id })}
        />
      )}
    </RightPanel>
  );
}

/**
 * The kernel's reason as the design's environment: an offline device is the `device` (only a
 * dial-in device has a machine that can be offline); every other reason names the `sandbox`.
 */
function unavailableOf(
  u: BackgroundTaskUnavailable | null | undefined,
  task: BackgroundTaskView,
): TaskOutputUnavailable | undefined {
  if (!u) return undefined;
  return {
    reason: u.reason,
    environment: u.reason === "device_offline" ? "device" : "sandbox",
    ...(u.reason === "not_started" && task.lostReason ? { detail: task.lostReason } : {}),
  };
}

/**
 * A background task's output in the right panel (`#bg-<taskId>`, background Bash spec §5): its
 * description, command, status and elapsed time, and the output's end, read again every 2 s while
 * the task runs. When the output cannot be read live the panel says why (the kernel's reason,
 * naming the device or the sandbox) and shows the last lines the finish event kept, if any.
 */
export function BackgroundTaskPanel({
  orgId,
  conversationId,
  taskId,
  task,
  loading,
  lastLines,
  stopping,
  onStop,
  onBack,
  onClose,
  onFullscreen,
}: {
  orgId: string;
  conversationId: string;
  taskId: string;
  /** The task from the list; undefined while the list loads or when it does not name it. */
  task: BackgroundTaskView | undefined;
  /** The list is still on its way. */
  loading: boolean;
  /** The finish event's last lines, when the log has them. */
  lastLines: string | undefined;
  /** This page's stop of the task is on its way (the task view's `stopping` counts too). */
  stopping: boolean;
  onStop(): void;
  /** Back to what was open before it (the finished list); absent: no Back. */
  onBack?: () => void;
  onClose(): void;
  onFullscreen(): void;
}) {
  const t = useTranslations("background");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const errorMessage = useErrorMessage();
  const status = task === undefined ? undefined : taskStatusOf(task);
  const q = useQuery({
    ...taskOutputQuery(orgId, conversationId, taskId),
    enabled: task !== undefined,
    refetchInterval: taskOutputPollMs(status),
  });
  const now = useNow(status === "running" ? 1000 : 0);
  if (task === undefined || status === undefined) {
    return (
      <RightPanel
        title={t("panelTitle")}
        {...(onBack ? { onBack } : {})}
        onClose={onClose}
        state={loading ? "loading" : "failed"}
        {...(loading ? {} : { failure: { reason: t("notFound") } })}
      />
    );
  }
  const started = ms(task.startedAt) ?? now;
  const end = status === "running" ? now : (ms(task.finishedAt) ?? now);
  const out = q.data;
  let panelState: "ready" | "failed" | "loading" = "ready";
  if (out === undefined) {
    panelState = q.error !== null ? "failed" : "loading";
  }
  return (
    <RightPanel
      title={task.description}
      {...(onBack ? { onBack } : {})}
      onClose={onClose}
      onFullscreen={onFullscreen}
      state={panelState}
      {...(q.error !== null && out === undefined
        ? { failure: { reason: errorMessage(q.error) } }
        : {})}
      onRetry={() => void q.refetch()}
    >
      {out !== undefined ? (
        <TaskOutputPanel
          description={task.description}
          command={task.command}
          status={status}
          elapsed={formatDuration(end - started, locale, { live: status === "running" })}
          {...outputProps(out, lastLines, task)}
          stopping={task.stopping || stopping}
          {...(task.stopWaiting ? { stopWaiting: stopWaitingOf(task) } : {})}
          onStop={onStop}
        />
      ) : null}
    </RightPanel>
  );
}

/** The panel's text, source and reason from the output read (or its 409) and the finish event. */
function outputProps(
  out: BackgroundTaskOutput | { unreadable: BackgroundTaskUnavailable | null },
  lastLines: string | undefined,
  task: BackgroundTaskView,
): {
  text: string;
  source: "sandbox" | "event" | "none";
  unavailable?: TaskOutputUnavailable;
} {
  if ("unreadable" in out) {
    const u = unavailableOf(out.unreadable, task);
    return {
      text: lastLines ?? "",
      source: lastLines !== undefined ? "event" : "none",
      ...(u ? { unavailable: u } : {}),
    };
  }
  if (out.source === "live") return { text: out.text, source: "sandbox" };
  const u = unavailableOf(out.unavailable, task);
  return { text: out.text, source: "event", ...(u ? { unavailable: u } : {}) };
}
