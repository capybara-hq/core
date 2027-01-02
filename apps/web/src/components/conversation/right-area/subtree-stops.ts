"use client";

import { useToast } from "@capybara-hq/design";
import { hashKey, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { type AgentTreeNode, abortRun, type ConversationEvent } from "../../../lib/conversations";
import {
  agentTreeQuery,
  catchUpEvents,
  type EventWindow,
  eventsQuery,
} from "../../../lib/query/conversation";
import { keys } from "../../../lib/query/keys";
import { useAppMutation } from "../../../lib/query/mutation";
import { boundedStopRead, STOP_FALLBACK_MS } from "../../../lib/stop";
import { isActiveStatus } from "../../../lib/subagents";
import { useErrorMessage } from "../../../lib/use-error-message";
import { deliveryUnknown } from "../delivery";

function findTarget(node: AgentTreeNode, id: string): AgentTreeNode | undefined {
  if (node.id === id) return node;
  for (const child of node.children) {
    const target = findTarget(child, id);
    if (target) return target;
  }
}

function activeBranch(node: AgentTreeNode): boolean {
  return isActiveStatus(node.status) || node.children.some(activeBranch);
}

/** Only a successful post-click tree can account for descendants. A new end in the
 * target's own log still counts when its parent has already started it again. */
function subtreeStopped(tree: AgentTreeNode, id: string, ended: boolean) {
  const target = findTarget(tree, id);
  return (
    !!target && (ended || !isActiveStatus(target.status)) && !target.children.some(activeBranch)
  );
}

type Attempt = {
  id: string;
  seq: number | undefined;
  runId?: string | null;
  coldEnds?: (string | null)[];
  ended: boolean;
  parentSeq: number;
  readingTree?: boolean;
  checking?: { tree?: AgentTreeNode };
  timer: ReturnType<typeof setTimeout>;
};
export type SubtreeStops = ReturnType<typeof useSubtreeStops>;

function isEnd(e: ConversationEvent) {
  return e.type === "run_aborted" || e.type === "run_finished" || e.type === "run_failed";
}

function recordEnd(attempt: Attempt, log: readonly ConversationEvent[]) {
  if (attempt.ended || !log.length) return false;
  // A first page without a cached cursor can include old runs. Only the run identified
  // by the abort response can supply an end there. Later appends have a cursor.
  const after = attempt.seq;
  if (after === undefined) {
    attempt.seq = log.at(-1)?.seq;
    attempt.coldEnds = log.filter(isEnd).map((e) => e.runId);
    attempt.ended = !!attempt.runId && attempt.coldEnds.includes(attempt.runId);
  } else {
    attempt.ended = log.some((e) => e.seq > after && isEnd(e));
  }
  return attempt.ended;
}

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
  const [unconfirmed, setUnconfirmed] = useState<ReadonlySet<string>>(new Set());
  const release = useCallback((attempt: Attempt) => {
    if (pending.current.get(attempt.id) !== attempt) return;
    clearTimeout(attempt.timer);
    pending.current.delete(attempt.id);
    setIds(new Set(pending.current.keys()));
  }, []);
  useEffect(() => {
    const attempts = pending.current;
    const treeHash = hashKey(keys.org(orgId).conversation(rootId).agentTree());
    // Also see reads driven by the map's normal progress updates, including equal answers.
    // A cache write or a fetch already in flight at the click cannot confirm a stop.
    const unsubscribe = qc.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.query.queryHash !== treeHash) return;
      const action = event.action;
      if (action.type === "fetch") {
        for (const attempt of attempts.values()) attempt.readingTree = true;
      }
      if (action.type !== "success" || action.manual) return;
      const tree = action.data as AgentTreeNode;
      for (const attempt of attempts.values()) {
        if (!attempt.readingTree) continue;
        if (attempt.checking) attempt.checking.tree = tree;
        if (subtreeStopped(tree, attempt.id, attempt.ended)) release(attempt);
      }
      setUnconfirmed((old) => {
        const keep = [...old].filter((id) => !subtreeStopped(tree, id, false));
        return keep.length === old.size ? old : new Set(keep);
      });
    });
    return () => {
      unsubscribe();
      for (const attempt of attempts.values()) clearTimeout(attempt.timer);
      attempts.clear();
    };
  }, [qc, orgId, rootId, release]);

  const readTree = useCallback(
    async (attempt: Attempt) => {
      if (pending.current.get(attempt.id) !== attempt) return;
      const query = agentTreeQuery(orgId, rootId);
      if (!attempt.readingTree && qc.isFetching({ queryKey: query.queryKey })) {
        await qc.cancelQueries({ queryKey: query.queryKey });
      }
      await qc.fetchQuery({ ...query, staleTime: 0, retry: false }).catch(reportReadFailure);
    },
    [qc, orgId, rootId],
  );
  useEffect(() => {
    for (const attempt of pending.current.values()) {
      const finish = events.findLast(
        (e) =>
          e.seq > attempt.parentSeq &&
          e.type === "subagent_finished" &&
          e.payload.subagentId === attempt.id,
      );
      if (finish) {
        attempt.parentSeq = finish.seq;
        void readTree(attempt);
      }
    }
  }, [events, readTree]);
  const observe = useCallback(
    (id: string, log: readonly ConversationEvent[]) => {
      const attempt = pending.current.get(id);
      if (attempt && recordEnd(attempt, log) && !attempt.checking) void readTree(attempt);
    },
    [readTree],
  );
  const logOf = (id: string) =>
    qc.getQueryData<EventWindow>(keys.org(orgId).conversation(id).events())?.events;
  async function readAgain(attempt: Attempt, final: boolean) {
    const { id } = attempt;
    if (pending.current.get(id) !== attempt) return;
    if (final) attempt.readingTree = false;
    const check: { tree?: AgentTreeNode } = {};
    attempt.checking = check;
    void qc.invalidateQueries({ queryKey: root.subagents() });
    void qc.invalidateQueries({ queryKey: keys.org(orgId).conversation(id).row() });
    // Neither read may block the other. If the tree wins, pair its answer with the
    // end from this same check, never with a tree left over from an earlier check.
    const log = logOf(id)
      ? catchUpEvents(qc, orgId, id)
      : qc.fetchQuery({ ...eventsQuery(orgId, id), staleTime: 0, retry: false });
    await boundedStopRead(() =>
      Promise.all([
        readTree(attempt),
        log.then(() => recordEnd(attempt, logOf(id) ?? []), reportReadFailure),
      ]),
    );
    if (attempt.checking !== check || pending.current.get(id) !== attempt) return;
    delete attempt.checking;
    if (check.tree && subtreeStopped(check.tree, id, attempt.ended)) {
      release(attempt);
      return;
    }
    if (!final) return;
    release(attempt);
    setUnconfirmed((old) => new Set(old).add(id));
    toast.error(t("external.stopUnconfirmed"));
  }
  const { mutate } = useAppMutation({
    fn: async (attempt: Attempt) => {
      const { runId } = await abortRun(orgId, attempt.id);
      attempt.runId = runId;
      if (runId && attempt.coldEnds?.includes(runId)) attempt.ended = true;
      void readTree(attempt);
    },
    invalidates: ({ id }) => [keys.org(orgId).conversation(id).row()],
    onError: (e, attempt) => {
      if (pending.current.get(attempt.id) !== attempt) return;
      if (e.code === "run.not_active" || deliveryUnknown(e)) {
        if (deliveryUnknown(e)) console.warn("sub-agent: stop unconfirmed", e.code, e);
        void readAgain(attempt, false);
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
      ended: false,
      parentSeq: events.at(-1)?.seq ?? 0,
      timer: setTimeout(() => void readAgain(attempt, true), STOP_FALLBACK_MS),
    };
    pending.current.set(id, attempt);
    if (unconfirmed.has(id)) {
      setUnconfirmed((old) => {
        const next = new Set(old);
        next.delete(id);
        return next;
      });
    }
    setIds(new Set(pending.current.keys()));
    mutate(attempt);
  }
  return { ids, stop, observe, unconfirmed };
}

function reportReadFailure(e: unknown) {
  console.warn("sub-agent: stop re-read failed", e);
}
