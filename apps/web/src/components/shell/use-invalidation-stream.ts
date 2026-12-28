"use client";

import { hashKey, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { HINT_KINDS, type HintKind, openMeStream } from "../../lib/me-stream";
import { invalidateLive } from "../../lib/query/client";
import { inboxChangeKeys } from "../../lib/query/inbox";
import { keys } from "../../lib/query/keys";
import { interruptReadRefresh, refreshReadPositions } from "../../lib/query/read-refresh";
import { enableAskKeys } from "../use-enable-ask";

/** Hints arriving within this window are applied together (a scope change can emit many). */
export const HINT_COALESCE_MS = 250;

/**
 * An inbox hint also refreshes pending actions across the viewer's conversation groups.
 * Conversation state reaches all of the account's streams. Each refreshes only its org's groups.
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
        if (opened) invalidate(qc, all);
        else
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
      if (timer !== undefined) clearTimeout(timer);
      close();
      setConnected(false);
    };
  }, [qc, orgId]);
  return { connected };
}
