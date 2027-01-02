"use client";

import { useToast } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type BackgroundTaskView,
  type ConversationEvent,
  type SubagentView,
  stopBackgroundTask,
} from "../../../lib/conversations";
import type { FileOutput } from "../../../lib/files";
import { retryOnMountOf } from "../../../lib/query/client";
import { backgroundTasksQuery, hasBackgroundTasks } from "../../../lib/query/conversation";
import { useAppMutation } from "../../../lib/query/mutation";
import type { RightTarget } from "../../../lib/right-area";
import { useErrorMessage } from "../../../lib/use-error-message";

export const NO_FILES: FileOutput[] = [];
export const NO_TASKS: BackgroundTaskView[] = [];
export const NO_SUBAGENTS: SubagentView[] = [];
const NONE_STOPPING: ReadonlySet<string> = new Set();

/**
 * A plugin tool's input request may name a panel of its extension (`InputRequired.open`, e.g. the
 * browser panel for a handoff): the page opens it once, when the question arrives while the page
 * is open and is still unanswered. Questions already in the log when the page loaded open nothing
 * (a reload never takes the right area over), nor does a panel the page does not offer.
 */
export function useAskedPanels(p: {
  conversationId: string;
  events: readonly ConversationEvent[];
  eventsLoaded: boolean;
  panels: readonly { plugin: string; id: string }[];
  panelsPending: boolean;
  shown: RightTarget | null;
  open(t: RightTarget): void;
}): void {
  /** The questions this page has handled, per conversation (null until the log first loaded). */
  const seen = useRef<{ conversationId: string; ids: Set<string> } | null>(null);
  const { conversationId, events, eventsLoaded, panels, panelsPending, shown, open } = p;
  useEffect(() => {
    if (!eventsLoaded) return;
    const asked = events.filter(
      (e): e is Extract<ConversationEvent, { type: "question_asked" }> =>
        e.type === "question_asked",
    );
    if (seen.current?.conversationId !== conversationId) {
      seen.current = { conversationId, ids: new Set(asked.map((e) => e.payload.questionId)) };
      return;
    }
    // a new question waits until the panels are known (it is handled once they are)
    if (panelsPending) return;
    const ids = seen.current.ids;
    const fresh = asked.filter((e) => !ids.has(e.payload.questionId));
    if (fresh.length === 0) return;
    const answered = new Set(
      events.flatMap((e) => (e.type === "question_answered" ? [e.payload.questionId] : [])),
    );
    let target: RightTarget | null = null;
    for (const e of fresh) {
      ids.add(e.payload.questionId);
      const o = e.payload.open;
      if (o === undefined || answered.has(e.payload.questionId)) continue;
      if (!panels.some((c) => c.plugin === o.plugin && c.id === o.contribution)) continue;
      target = {
        kind: "panel",
        plugin: o.plugin,
        contribution: o.contribution,
        ...(o.item !== undefined ? { item: o.item } : {}),
      };
    }
    if (target === null) return;
    const already =
      shown?.kind === "panel" &&
      target.kind === "panel" &&
      shown.plugin === target.plugin &&
      shown.contribution === target.contribution &&
      shown.item === target.item;
    if (!already) open(target);
  }, [conversationId, events, eventsLoaded, panels, panelsPending, shown, open]);
}

/**
 * The conversation's background tasks (background Bash spec §5), read once the log names one
 * ({@link hasBackgroundTasks}) and again on `changed: background`; and a person's stop, whose
 * answer replaces the task in the list (its final status follows with the `changed` frame).
 * `stopping` holds the tasks whose stop is on its way.
 */
export function useBackgroundTasks(
  orgId: string,
  conversationId: string,
  events: readonly ConversationEvent[],
): {
  tasks: BackgroundTaskView[] | undefined;
  pending: boolean;
  stopping: ReadonlySet<string>;
  stop(taskId: string): void;
} {
  const qc = useQueryClient();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const enabled = useMemo(() => hasBackgroundTasks(events), [events]);
  const query = backgroundTasksQuery(orgId, conversationId);
  const r = useQuery({ ...query, enabled, retryOnMount: retryOnMountOf(query.queryKey) });
  const listKey = query.queryKey;
  /** The tasks whose stop this page sent and the kernel has not answered yet (each its own). */
  const busy = useRef(new Set<string>());
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(NONE_STOPPING);
  const { mutateAsync } = useAppMutation({
    fn: (taskId: string) => stopBackgroundTask(orgId, conversationId, taskId),
    // the answer is the task now; the kernel's `changed: background` reads the list when it ends
    invalidates: () => [],
    onSuccess: ({ task }) =>
      qc.setQueryData<BackgroundTaskView[]>(listKey, (l) =>
        l?.map((x) => (x.id === task.id && x.status === "running" ? task : x)),
      ),
  });
  const stop = useCallback(
    (taskId: string) => {
      if (busy.current.has(taskId)) return;
      busy.current.add(taskId);
      setInFlight(new Set(busy.current));
      // `mutateAsync` settles each call (mutate's own callbacks follow only the latest one)
      mutateAsync(taskId)
        .catch((e: unknown) => toast.error(errorMessage(e)))
        .finally(() => {
          busy.current.delete(taskId);
          setInFlight(new Set(busy.current));
        });
    },
    [mutateAsync, toast, errorMessage],
  );
  return {
    tasks: enabled ? r.data : undefined,
    pending: enabled && r.data === undefined && r.error === null,
    stopping: inFlight,
    stop,
  };
}
