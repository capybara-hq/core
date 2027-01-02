"use client";

import { useToast } from "@capybara-hq/design";
import { hashKey, isCancelledError, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useReducer } from "react";
import { type AgentTreeNode, abortRun, type ConversationEvent } from "../../../lib/conversations";
import {
  agentTreeQuery,
  catchUpEvents,
  type EventWindow,
  eventsQuery,
} from "../../../lib/query/conversation";
import { keys } from "../../../lib/query/keys";
import { useAppMutation } from "../../../lib/query/mutation";
import { onForeground } from "../../../lib/sse";
import { boundedStopRead, STOP_FALLBACK_MS } from "../../../lib/stop";
import { isActiveStatus } from "../../../lib/subagents";
import { useErrorMessage } from "../../../lib/use-error-message";
import { deliveryUnknown } from "../send-failure";

type Attempt = {
  id: string;
  runId?: string | null;
  log: readonly ConversationEvent[];
  parentEnd: ConversationEvent | undefined;
  // undefined before the first post-click fetch, null until a read succeeds.
  tree?: AgentTreeNode | null;
  timer: ReturnType<typeof setTimeout> | undefined;
};
export type SubtreeStops = ReturnType<typeof useSubtreeStops>;

const isEnd = (e: ConversationEvent) =>
  e.type === "run_aborted" || e.type === "run_finished" || e.type === "run_failed";
const parentEnd = (events: readonly ConversationEvent[], id: string) =>
  events.findLast((e) => e.type === "subagent_finished" && e.payload.subagentId === id);

function activeBranch(node: AgentTreeNode): boolean {
  return isActiveStatus(node.status) || node.children.some(activeBranch);
}

/** Only the receipt identifies the stopped run. Only a fresh tree accounts for descendants. */
function subtreeStopped(a: Attempt, node = a.tree): boolean {
  if (!node) return false;
  if (node.id !== a.id) return node.children.some((child) => subtreeStopped(a, child));
  const ended = a.runId && a.log.some((e) => e.runId === a.runId && isEnd(e));
  return (!isActiveStatus(node.status) || !!ended) && !node.children.some(activeBranch);
}

function reportReadFailure(e: unknown) {
  if (!isCancelledError(e)) console.warn("sub-agent: stop re-read failed", e);
}

/** One queue for tree reads per root, shared by the list, record and map. */
function trackStops(qc: QueryClient, orgId: string, rootId: string, changed: () => void) {
  const attempts = new Map<string, Attempt>();
  const query = agentTreeQuery(orgId, rootId);
  const hash = hashKey(query.queryKey);
  let again = false;
  function release(a: Attempt) {
    clearTimeout(a.timer);
    attempts.delete(a.id);
    changed();
  }
  function readTree(force = false) {
    if (qc.isFetching({ queryKey: query.queryKey, exact: true })) {
      if (!force) {
        again = true;
        return;
      }
      // The deadline must not just join a stalled request.
      void qc.cancelQueries({ queryKey: query.queryKey, exact: true });
    }
    again = false;
    return qc.fetchQuery({ ...query, staleTime: 0, retry: false }).catch(reportReadFailure);
  }
  function listen() {
    const unsubscribe = qc.getQueryCache().subscribe((event) => {
      if (!attempts.size || event.type !== "updated" || event.query.queryHash !== hash) return;
      const action = event.action;
      if (action.type === "fetch") {
        for (const a of attempts.values()) a.tree = null;
        return;
      }
      if (action.type !== "error" && (action.type !== "success" || action.manual)) return;
      if (again) {
        void readTree();
      } else if (action.type === "success") {
        for (const a of attempts.values()) {
          if (a.tree === undefined) continue;
          a.tree = action.data as AgentTreeNode;
          if (subtreeStopped(a)) release(a);
        }
      }
    });
    return () => {
      unsubscribe();
      for (const a of attempts.values()) clearTimeout(a.timer);
      attempts.clear();
    };
  }
  function recover() {
    if ([...attempts.values()].some((a) => !a.timer)) void readTree();
  }
  function observe(id: string, log: readonly ConversationEvent[]) {
    const a = attempts.get(id);
    if (!a) return;
    const end = log.findLast(isEnd);
    const previous = a.log.findLast(isEnd);
    a.log = log;
    if (end && end.runId !== previous?.runId) void readTree();
  }
  return { attempts, release, readTree, listen, recover, observe };
}

export function useSubtreeStops(
  orgId: string,
  rootId: string,
  events: readonly ConversationEvent[],
  streamOpens = 0,
) {
  const qc = useQueryClient();
  const t = useTranslations("chat");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [, changed] = useReducer((n) => n + 1, 0);
  const { attempts, release, readTree, listen, recover, observe } = useMemo(
    () => trackStops(qc, orgId, rootId, changed),
    [qc, orgId, rootId],
  );
  useEffect(listen, [listen]);
  useEffect(() => onForeground(recover), [recover]);
  useEffect(() => {
    if (streamOpens) recover();
  }, [streamOpens, recover]);
  useEffect(() => {
    for (const a of attempts.values()) {
      const end = parentEnd(events, a.id);
      if (end && end !== a.parentEnd) {
        a.parentEnd = end;
        void readTree();
      }
    }
  }, [attempts, events, readTree]);
  const child = (id: string) => keys.org(orgId).conversation(id);
  const logOf = (id: string) => qc.getQueryData<EventWindow>(child(id).events())?.events;
  async function check(a: Attempt, final: boolean) {
    const { id } = a;
    void qc.invalidateQueries({ queryKey: child(rootId).subagents() });
    void qc.invalidateQueries({ queryKey: child(id).row() });
    const log = logOf(id)
      ? catchUpEvents(qc, orgId, id)
      : qc.fetchQuery({ ...eventsQuery(orgId, id), staleTime: 0, retry: false });
    await boundedStopRead(() =>
      Promise.all([
        readTree(final),
        log.then(() => {
          a.log = logOf(id) ?? a.log;
        }, reportReadFailure),
      ]),
    );
    if (attempts.get(id) !== a) return;
    if (subtreeStopped(a)) return release(a);
    if (final) {
      a.timer = undefined;
      changed();
      toast.error(t("external.stopUnconfirmed"));
    }
  }
  const { mutate } = useAppMutation({
    fn: (a: Attempt) => abortRun(orgId, a.id),
    invalidates: () => [],
    onSuccess: ({ runId }, a) => {
      if (attempts.get(a.id) !== a) return;
      a.runId = runId;
      void qc.invalidateQueries({ queryKey: child(a.id).row() });
      void readTree();
    },
    onError: (e, a) => {
      if (attempts.get(a.id) !== a) return;
      if (e.code === "run.not_active" || deliveryUnknown(e)) {
        if (deliveryUnknown(e)) console.warn("sub-agent: stop unconfirmed", e.code, e);
        void check(a, false);
        return;
      }
      release(a);
      console.warn("sub-agent: stop failed", e.code, e);
      toast.error(t("stopFailed", { reason: errorMessage(e) }));
    },
  });
  function stop(id: string) {
    if (id === rootId || attempts.get(id)?.timer) return;
    const a: Attempt = {
      id,
      log: logOf(id) ?? [],
      parentEnd: parentEnd(events, id),
      timer: setTimeout(() => void check(a, true), STOP_FALLBACK_MS),
    };
    attempts.set(id, a);
    changed();
    mutate(a);
  }
  const ids = new Set<string>();
  const unconfirmed = new Set<string>();
  for (const a of attempts.values()) (a.timer ? ids : unconfirmed).add(a.id);
  return { ids, stop, observe, unconfirmed };
}
