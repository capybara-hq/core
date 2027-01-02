"use client";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { Conversation, ConversationEvent } from "../../lib/conversations";
import { invalidateLive } from "../../lib/query/client";
import { catchUpEvents, type EventWindow } from "../../lib/query/conversation";
import { keys } from "../../lib/query/keys";

export function useDirectReadOnlySync(
  orgId: string,
  conversationId: string,
  row: Conversation | undefined,
) {
  const qc = useQueryClient();
  // Reconnect and refused writes can both replace the cached row before onOpen.
  const directReadOnly = row?.entry === "direct" ? !!row.directReadOnly : undefined;
  const previousRow = useRef({ orgId, conversationId, directReadOnly });
  useEffect(() => {
    const last = previousRow.current;
    previousRow.current = { orgId, conversationId, directReadOnly };
    if (last.orgId !== orgId || last.conversationId !== conversationId) return;
    if (directReadOnly === undefined || last.directReadOnly === undefined) return;
    if (directReadOnly !== last.directReadOnly)
      invalidateLive(qc, keys.org(orgId).conversationGroupsAll());
  }, [orgId, conversationId, directReadOnly, qc]);
}

export async function reconcileMessage(
  qc: QueryClient,
  orgId: string,
  conversationId: string,
  clientMessageId: string,
  onAdded: (event: ConversationEvent) => void,
) {
  const logged = () =>
    qc
      .getQueryData<EventWindow>(keys.org(orgId).conversation(conversationId).events())
      ?.events.findLast(
        (entry) =>
          (entry.type === "user_message" || entry.type === "external_user_message") &&
          entry.payload.clientMessageId === clientMessageId,
      );
  const receipt = logged();
  if (receipt) return receipt;
  // Preserve the send error if the connection is still down. The stream may
  // confirm acceptance even when the read fails.
  await catchUpEvents(qc, orgId, conversationId, onAdded).catch(() => undefined);
  return logged();
}
