"use client";

import { useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type AgentTreeNode,
  abortRun,
  type ConversationEvent,
  type SubagentView,
} from "../../../lib/conversations";
import {
  agentTreeQuery,
  catchUpEvents,
  type EventWindow,
  eventsQuery,
} from "../../../lib/query/conversation";
import { keys } from "../../../lib/query/keys";
import { useAppMutation } from "../../../lib/query/mutation";
import { boundedStopRead, STOP_FALLBACK_MS, stopBoundary } from "../../../lib/stop";
import { isActiveStatus } from "../../../lib/subagents";
import { useErrorMessage } from "../../../lib/use-error-message";

import { deliveryUnknown } from "../delivery";

function treeStatus(
  node: AgentTreeNode | undefined,
  id: string,
): AgentTreeNode["status"] | undefined {
  if (!node) return;
  if (node.id === id) return node.status;
  for (const child of node.children) {
    const status = treeStatus(child, id);
    if (status) return status;
  }
}

function hasEnded(log: readonly ConversationEvent[]) {
  const last = log.findLast(
    (e) =>
      e.type === "run_started" ||
      e.type === "user_message" ||
      e.type === "background_task_finished" ||
      e.type === "run_aborted" ||
      e.type === "run_finished" ||
      e.type === "run_failed",
  );
  return (
    last?.type === "run_aborted" || last?.type === "run_finished" || last?.type === "run_failed"
  );
}

type Attempt = {
  checking?: boolean;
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
      const seq = stopBoundary(log)?.seq;
      if (hasEnded(log) || (attempt.seq !== undefined && seq !== undefined && seq > attempt.seq)) {
        release(attempt);
        return;
      }
      attempt.seq ??= seq;
    },
    [release],
  );
  const logOf = (id: string) =>
    qc.getQueryData<EventWindow>(keys.org(orgId).conversation(id).events())?.events;
  async function readAgain(attempt: Attempt) {
    if (pending.current.get(attempt.id) !== attempt || attempt.checking) return;
    attempt.checking = true;
    const { id } = attempt;
    await boundedStopRead(async () => {
      const results = await Promise.allSettled([
        logOf(id) ? catchUpEvents(qc, orgId, id) : qc.fetchQuery(eventsQuery(orgId, id)),
        qc.fetchQuery({ ...agentTreeQuery(orgId, rootId), staleTime: 0 }),
        qc.invalidateQueries({ queryKey: root.subagents() }),
        qc.invalidateQueries({ queryKey: keys.org(orgId).conversation(id).row() }),
      ]);
      for (const result of results) {
        if (result.status === "rejected")
          console.warn("sub-agent: stop re-read failed", result.reason);
      }
    });
    if (pending.current.get(id) !== attempt) return;
    observe(id, logOf(id) ?? []);
    if (pending.current.get(id) !== attempt) return;
    release(attempt);
    const view = qc.getQueryData<SubagentView[]>(root.subagents())?.find((item) => item.id === id);
    const status = treeStatus(qc.getQueryData<AgentTreeNode>(root.agentTree()), id) ?? view?.status;
    if (!status || isActiveStatus(status)) toast.error(t("external.stopUnconfirmed"));
  }
  const { mutate } = useAppMutation({
    fn: ({ id }: Attempt) => abortRun(orgId, id),
    invalidates: ({ id }) => [root.agentTree(), keys.org(orgId).conversation(id).row()],
    onError: (e, attempt) => {
      if (pending.current.get(attempt.id) !== attempt) return;
      if (e.code === "run.not_active" || deliveryUnknown(e)) {
        if (deliveryUnknown(e)) console.warn("sub-agent: stop unconfirmed", e.code, e);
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
      seq: stopBoundary(logOf(id) ?? [])?.seq,
      parentSeq: events.at(-1)?.seq ?? 0,
      timer: setTimeout(() => void readAgain(attempt), STOP_FALLBACK_MS),
    };
    pending.current.set(id, attempt);
    setIds(new Set(pending.current.keys()));
    mutate(attempt);
  }
  return { ids, stop, observe };
}
