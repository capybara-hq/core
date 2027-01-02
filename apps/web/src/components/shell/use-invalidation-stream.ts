"use client";

import { hashKey, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type {
  Conversation,
  ConversationGroupsPage,
  ConversationListPage,
} from "../../lib/conversations";
import { HINT_KINDS, type HintKind, openMeStream } from "../../lib/me-stream";
import { invalidateLive } from "../../lib/query/client";
import { inboxChangeKeys } from "../../lib/query/inbox";
import { isConversationKey, keys } from "../../lib/query/keys";
import { interruptReadRefresh, refreshReadPositions } from "../../lib/query/read-refresh";
import { enableAskKeys } from "../use-enable-ask";

/** Hints arriving within this window are applied together (a scope change can emit many). */
export const HINT_COALESCE_MS = 250;

/**
 * An inbox hint also refreshes pending actions across the viewer's conversation groups.
 * Conversation state reaches all of the account's streams. Each refreshes its org's groups
 * and active local details (selected separately by localDetailRefresh).
 */
export function hintKeys(orgId: string, kind: HintKind): (readonly unknown[])[] {
  const k = keys.org(orgId);
  const d = keys.deployment();
  switch (kind) {
    case "inbox":
      return [...inboxChangeKeys(orgId), k.conversationGroupsAll()];
    case "conversation-read":
    case "conversation-state":
      return [k.conversationGroupsAll()];
    case "requests":
      return [...enableAskKeys(orgId), k.agentTemplates()];
    case "capabilities":
      return [
        k.catalog(),
        k.componentsAll(),
        k.connectors(),
        k.models(),
        k.modelsCatalog(),
        k.agentTemplates(),
        k.orgExtensions(),
        k.capabilityProviders(),
        k.extensionPointDefaults(),
        k.extensionPointsAvailable(),
        k.directoryState(),
        k.automationEventSourceSettings(),
        k.automationEventSources(),
        d.capabilityProviders(),
      ];
    case "platform-inbox":
      return [d.adminInbox(), d.adminInboxCount(), d.catalogRequests()];
  }
}

/** The keys of several kinds, each once. */
function keysOf(orgId: string, kinds: Iterable<HintKind>): (readonly unknown[])[] {
  const out = new Map<string, readonly unknown[]>();
  for (const kind of kinds) for (const key of hintKeys(orgId, kind)) out.set(hashKey(key), key);
  return [...out.values()];
}

/** Invalidates `queryKeys`: only the active queries refetch (TanStack's default). */
function invalidate(qc: QueryClient, queryKeys: (readonly unknown[])[]): void {
  for (const queryKey of queryKeys) invalidateLive(qc, queryKey);
}

// Archived groups omit turn overrides by design. First pages use
// groupsViewKey, continuations carry [version, search] after the page kind.
function archivedGroups(key: readonly unknown[], offset: number) {
  const view = key[offset];
  if (view === "more") {
    const params = key[offset + 2];
    return typeof params === "string" && JSON.parse(params)[1]?.archived === true;
  }
  return typeof view === "string" && view.startsWith("[true,");
}

// A heartbeat may age out without a conversation event. Compare the shell's
// existing page refresh with mounted detail and reread only changed overrides.
// The page itself never replaces a detail or starts a per-conversation poll.
function refreshChangedTurns(qc: QueryClient, orgId: string, data: unknown) {
  const page = data as ConversationGroupsPage | ConversationListPage | undefined;
  if (!page) return;
  const items =
    "groups" in page ? page.groups.flatMap((group) => group.conversations) : page.conversations;
  if (!items?.length) return;
  const changed = new Map(
    items.filter((row) => row?.external?.extension === "local-agents").map((row) => [row.id, row]),
  );
  if (!changed.size) return;
  // query-exempt: only mounted detail rows, never prefetch or archived list data.
  const details = qc.getQueryCache().findAll({
    queryKey: keys.org(orgId).conversationsAll(),
    type: "active",
    predicate: (q) => isConversationKey(orgId, q.queryKey, (c) => c.row(), true),
  });
  for (const detail of details) {
    const current = detail.state.data as Conversation | undefined;
    if (current?.external?.extension !== "local-agents" || detail.state.fetchStatus !== "idle")
      continue;
    const next = changed.get(current.id);
    if (
      next &&
      (current.localTurn?.state !== next.localTurn?.state ||
        (!current.localReadOnly && next.localReadOnly))
    )
      invalidateLive(qc, detail.queryKey);
  }
}

/** Account hints carry no id. Only active local conversations need another
 * detail read. When the first request has no answer yet, defer that decision
 * until its kind is known and withdraw any overtaken evidence before paint. */
function localDetailRefresh(qc: QueryClient, orgId: string) {
  const pending = new WeakSet<object>();
  const refresh = (queryKey: readonly unknown[], data: unknown) => {
    const row = data as Conversation | undefined;
    if (row?.kind === "external" && row.external?.extension === "local-agents")
      invalidateLive(qc, queryKey);
  };
  const prefix = keys.org(orgId).conversationGroupsAll();
  const close = qc.getQueryCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.action.type === "success" &&
      !event.action.manual &&
      prefix.every((part, i) => event.query.queryKey[i] === part) &&
      !archivedGroups(event.query.queryKey, prefix.length)
    )
      refreshChangedTurns(qc, orgId, event.query.state.data);
    if (
      event.type !== "updated" ||
      event.query.state.fetchStatus !== "idle" ||
      !pending.delete(event.query)
    )
      return;
    if (event.action.type === "success" && event.query.isActive())
      refresh(event.query.queryKey, event.query.state.data);
  });
  return {
    close,
    refresh() {
      // query-exempt: filter mounted conversation detail reads.
      const rows = qc.getQueryCache().findAll({
        queryKey: keys.org(orgId).conversationsAll(),
        type: "active",
        predicate: (q) => isConversationKey(orgId, q.queryKey, (c) => c.row(), true),
      });
      for (const row of rows) {
        if (row.state.data === undefined && row.state.fetchStatus === "fetching") pending.add(row);
        else refresh(row.queryKey, row.state.data);
      }
    },
  };
}

/**
 * Refreshes the queries mapped by {@link hintKeys} from the account invalidation stream
 * (`lib/me-stream.ts`; one stream per browser per org), mounted once in the workspace frame. Hints
 * are coalesced in a {@link HINT_COALESCE_MS} window, then their keys are invalidated. When the
 * stream opens again after a drop every live key is invalidated once, so a hint missed while it
 * was down costs nothing; the first open refetches only the stale ones (the document's hydrated
 * reads are as new as the stream). `connected`: the stream is open now; the 30 s inbox polls
 * pause while it is and resume when it drops. The queries keep their `live` freshness as the
 * fallback.
 */
export function useInvalidationStream(orgId: string): { connected: boolean } {
  const qc = useQueryClient();
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    const details = localDetailRefresh(qc, orgId);
    let stopped = false;
    let pending = new Set<HintKind>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let open = false;
    let opened = false;
    const flush = () => {
      timer = undefined;
      const kinds = pending;
      pending = new Set();
      if (stopped) return;
      if (open && kinds.size === 1 && kinds.has("conversation-read"))
        refreshReadPositions(qc, orgId);
      else invalidate(qc, keysOf(orgId, kinds));
      if (kinds.has("conversation-state")) details.refresh();
    };
    const close = openMeStream(orgId, {
      onHint(kind) {
        if (stopped) return;
        pending.add(kind);
        timer ??= setTimeout(flush, HINT_COALESCE_MS);
      },
      onState(next) {
        if (stopped || next === open) return;
        open = next;
        setConnected(next);
        if (!next) {
          pending.delete("conversation-read");
          interruptReadRefresh(qc, orgId);
          return;
        }
        const all = keysOf(orgId, HINT_KINDS);
        if (opened) {
          // The rollout may have changed while disconnected. Home has no
          // conversation stream to signal a change to the active frame.
          const k = keys.org(orgId);
          for (const key of [k.readiness(), k.directChat()])
            if (qc.getQueryState(key)) all.push(key);
          invalidate(qc, all);
          details.refresh();
        } else
          for (const queryKey of all)
            void qc.refetchQueries(
              { queryKey, stale: true, type: "active" },
              { cancelRefetch: false },
            );
        opened = true;
      },
    });
    return () => {
      stopped = true;
      details.close();
      if (timer !== undefined) clearTimeout(timer);
      close();
      setConnected(false);
    };
  }, [qc, orgId]);
  return { connected };
}
