"use client";

import { useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { abortRun, type ConversationEvent, type SubagentView } from "../../../lib/conversations";
import { catchUpEvents, type EventWindow } from "../../../lib/query/conversation";
import { keys } from "../../../lib/query/keys";
import { useAppMutation } from "../../../lib/query/mutation";
import { runEnds, STOP_FALLBACK_MS } from "../../../lib/stop";
import { isActiveStatus } from "../../../lib/subagents";
import { useErrorMessage } from "../../../lib/use-error-message";

type Attempt = {
  id: string;
  seq: number | undefined;
  parentSeq: number;
  timer: ReturnType<typeof setTimeout>;
};
export type SubtreeStops = ReturnType<typeof useSubtreeStops>;

/** The list, record and map share a lock for each child, even across panel navigation. */
export function useSubtreeStops(
  orgId: string,
  rootId: string,
  events: readonly ConversationEvent[],
) {
  const qc = useQueryClient();
  const t = useTranslations("chat");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const root = keys.org(orgId).conversation(rootId);
  const pending = useRef(new Map<string, Attempt>());
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const release = useCallback((attempt: Attempt) => {
    if (pending.current.get(attempt.id) !== attempt) return;
    clearTimeout(attempt.timer);
    pending.current.delete(attempt.id);
    setIds(new Set(pending.current.keys()));
  }, []);
  useEffect(() => {
    const attempts = pending.current;
    return () => {
      for (const attempt of attempts.values()) clearTimeout(attempt.timer);
      attempts.clear();
    };
  }, []);
  useEffect(() => {
    for (const attempt of pending.current.values()) {
      if (
        events.some(
          (e) =>
            e.seq > attempt.parentSeq &&
            e.type === "subagent_finished" &&
            e.payload.subagentId === attempt.id,
        )
      )
        release(attempt);
    }
  }, [events, release]);
  const observe = useCallback(
    (id: string, log: readonly ConversationEvent[]) => {
      const attempt = pending.current.get(id);
      if (!attempt || !log.length) return;
      attempt.seq ??= log.at(-1)?.seq;
      if (attempt.seq !== undefined && runEnds(log) > attempt.seq) release(attempt);
    },
    [release],
  );
  const logOf = (id: string) =>
    qc.getQueryData<EventWindow>(keys.org(orgId).conversation(id).events())?.events;
  async function readAgain(attempt: Attempt) {
    if (pending.current.get(attempt.id) !== attempt) return;
    const { id } = attempt;
    try {
      await Promise.all([
        catchUpEvents(qc, orgId, id),
        qc.invalidateQueries({ queryKey: root.agentTree() }),
        qc.invalidateQueries({ queryKey: root.subagents() }),
        qc.invalidateQueries({ queryKey: keys.org(orgId).conversation(id).row() }),
      ]);
    } catch (e) {
      console.warn("sub-agent: stop re-read failed", e);
    }
    observe(id, logOf(id) ?? []);
    if (pending.current.get(id) !== attempt) return;
    release(attempt);
    const view = qc.getQueryData<SubagentView[]>(root.subagents())?.find((item) => item.id === id);
    if (!view || isActiveStatus(view.status)) toast.error(t("external.stopUnconfirmed"));
  }
  const { mutate } = useAppMutation({
    fn: ({ id }: Attempt) => abortRun(orgId, id),
    invalidates: ({ id }) => [root.agentTree(), keys.org(orgId).conversation(id).row()],
    onError: (e, attempt) => {
      if (pending.current.get(attempt.id) !== attempt) return;
      if (e.code === "run.not_active") {
        clearTimeout(attempt.timer);
        void readAgain(attempt);
        return;
      }
      release(attempt);
      console.warn("sub-agent: stop failed", e.code, e);
      toast.error(t("stopFailed", { reason: errorMessage(e) }));
    },
  });
  function stop(id: string) {
    if (id === rootId || pending.current.has(id)) return;
    const attempt: Attempt = {
      id,
      seq: logOf(id)?.at(-1)?.seq,
      parentSeq: events.at(-1)?.seq ?? 0,
      timer: setTimeout(() => void readAgain(attempt), STOP_FALLBACK_MS),
    };
    pending.current.set(id, attempt);
    setIds(new Set(pending.current.keys()));
    mutate(attempt);
  }
  return { ids, stop, observe };
}
