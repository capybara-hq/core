"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import type { Conversation, ConversationEvent } from "../../lib/conversations";
import { invalidateLive } from "../../lib/query/client";
import { catchUpEvents, sendTimeLeft } from "../../lib/query/conversation";
import { keys } from "../../lib/query/keys";
import { onForeground } from "../../lib/sse";

// This controls the cancel affordance only. The server arbitrates and records
// each outcome. An elapsed browser timer never manufactures a failed message.
export function useLocalSendWaits(
  orgId: string,
  id: string,
  accountId: string,
  data: Conversation | undefined,
  events?: readonly ConversationEvent[],
) {
  const client = useQueryClient();
  const waits =
    data?.orgId === orgId &&
    data.id === id &&
    data.accountId === accountId &&
    data.external?.extension === "local-agents" &&
    !data.localReadOnly
      ? data.localSendWaits
      : undefined;
  const [visible, setVisible] = useState<{ source: NonNullable<typeof waits>; ids: string[] }>();
  const [expired, setExpired] = useState<{
    orgId: string;
    id: string;
    accountId: string;
    ids: string[];
  }>();
  // The browser can reach the deadline before the worker commits. Read once
  // more if needed, even when the new detail no longer carries the wait.
  useLayoutEffect(() => {
    if (!expired || expired.orgId !== orgId || expired.id !== id || expired.accountId !== accountId)
      return;
    invalidateLive(client, keys.org(orgId).conversation(id).row());
    const pending = new Set(expired.ids);
    void catchUpEvents(client, orgId, id, (event) => {
      if (event.type === "external_send_result") pending.delete(event.payload.messageId);
    }).catch(() => {});
    const retry = setTimeout(() => {
      if (pending.size) void catchUpEvents(client, orgId, id).catch(() => {});
    }, 2000);
    return () => clearTimeout(retry);
  }, [client, orgId, id, accountId, expired]);
  useLayoutEffect(() => {
    if (!waits?.length) return;
    // Use the persisted input time across detail refreshes, reconnects and
    // remounts. Missing or future timestamps must never hide a cancellable wait.
    const starts = new Map<string, number>();
    if (data?.localStop !== "offline" && waits.some((w) => w.remainingMs === null)) {
      for (const e of events ?? [])
        if (e.type === "external_user_message")
          starts.set(e.payload.messageId, Date.parse(e.createdAt));
    }
    let shown: string[] | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      const ids: string[] = [];
      let next = Infinity;
      for (const wait of waits) {
        if (wait.remainingMs === null) {
          const age = Date.now() - (starts.get(wait.messageId) ?? NaN);
          if (age >= 0 && age < 1500) next = Math.min(next, 1500 - age);
          else ids.push(wait.messageId);
          continue;
        }
        const left = sendTimeLeft(wait);
        if (left > 0) {
          next = Math.min(next, left);
          ids.push(wait.messageId);
        }
      }
      setVisible({ source: waits, ids });
      if (shown?.some((id) => !ids.includes(id)))
        setExpired({
          orgId,
          id,
          accountId,
          ids: shown.filter((messageId) => !ids.includes(messageId)),
        });
      shown = ids;
      if (Number.isFinite(next)) timer = setTimeout(update, Math.ceil(next));
    };
    update();
    const disconnect = onForeground(update);
    return () => {
      clearTimeout(timer);
      disconnect();
    };
  }, [waits, orgId, id, accountId, events, data?.localStop]);
  return visible && visible.source === waits ? visible.ids : undefined;
}
