"use client";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef } from "react";
import { type ConversationGroupsPage, postReadPosition } from "../../lib/conversations";
import type { ThreadEntry } from "../../lib/process";
import { useAppMutation } from "../../lib/query/mutation";
import { refreshReadPositions } from "../../lib/query/read-refresh";
import { conversationGroupsQuery } from "../../lib/query/shell";
import { useSession } from "../shell/session";
import type { ConversationState } from "./useConversation";
import { useReplyVisibility } from "./useReplyVisibility";

type Scope = { accountId: string; orgId: string; conversationId: string };

function latestReply(entries: ThreadEntry[]) {
  let latest = 0;
  for (const entry of entries) {
    if (entry.kind === "prose" && entry.responseSeq !== undefined && entry.responseSeq > latest)
      latest = entry.responseSeq;
  }
  return latest || undefined;
}

// The owner list and thread hydrate independently. A previous list can only
// rule out another receipt for replies already within its event range.
// lastSeq is a coverage bound, never the sequence submitted as a receipt.
function alreadyRead(qc: QueryClient, owner: Scope, seq: number) {
  const key = conversationGroupsQuery(owner.orgId).queryKey;
  const state = qc.getQueryState<ConversationGroupsPage>(key);
  if (state?.status !== "success" || state.fetchStatus !== "idle" || state.isInvalidated)
    return false;
  return state.data?.groups?.some((group) =>
    group.conversations.some(
      (row) =>
        row.id === owner.conversationId &&
        row.orgId === owner.orgId &&
        row.accountId === owner.accountId &&
        row.unread === false &&
        Number.isSafeInteger(row.lastSeq) &&
        row.lastSeq >= seq,
    ),
  );
}

/** The interactive owner view is the only reader. Child panels and previews never opt in. */
export function useReadPosition(
  orgId: string,
  conversationId: string,
  { conversation: row, loading }: Pick<ConversationState, "conversation" | "loading">,
  entries: ThreadEntry[],
) {
  const { me, switching } = useSession();
  const accountId = me.account.id;
  const active =
    !switching &&
    !loading &&
    me.currentOrgId === orgId &&
    row?.orgId === orgId &&
    row.id === conversationId &&
    row.accountId === accountId &&
    !row.parentConversationId &&
    (row.kind === "chat" || row.kind === "external");
  const scope = useMemo(
    () => (active ? { accountId, orgId, conversationId } : undefined),
    [active, accountId, orgId, conversationId],
  );
  // The query client survives navigation. A delayed mutation must still belong to this mount.
  const mounted = useRef<Scope | undefined>(undefined);
  useLayoutEffect(() => {
    mounted.current = scope;
    return () => {
      mounted.current = undefined;
    };
  }, [scope]);
  const current = (owner: Scope) =>
    mounted.current === owner &&
    location.pathname === `/chat/${encodeURIComponent(owner.conversationId)}`;
  const qc = useQueryClient();
  const write = useAppMutation<{ owner: Scope; seq: number }, void>({
    fn: ({ owner, seq }) => {
      if (!current(owner)) throw new Error("Read position no longer belongs to this view");
      return postReadPosition(owner.orgId, owner.conversationId, seq);
    },
    invalidates: () => [],
    onSuccess: (_, { owner }) => {
      // A stale receipt also returns 204. Recheck even a first page already in flight.
      if (current(owner)) refreshReadPositions(qc, owner.orgId);
    },
  });
  const seq = useMemo(() => latestReply(entries), [entries]);
  const ref = useReplyVisibility(scope, seq, async (n) => {
    if (!scope || !navigator.onLine) throw new Error("Read position unavailable");
    if (alreadyRead(qc, scope, n)) return;
    await write.mutateAsync({ owner: scope, seq: n });
  });
  return ref && seq ? { seq, ref } : undefined;
}
