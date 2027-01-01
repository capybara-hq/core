"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import type { Conversation } from "../../lib/conversations";
import { invalidateLive } from "../../lib/query/client";
import { sendTimeLeft } from "../../lib/query/conversation";
import { keys } from "../../lib/query/keys";
import { onForeground } from "../../lib/sse";

// This controls the cancel affordance only. The server arbitrates and records
// each outcome. An elapsed browser timer never manufactures a failed message.
export function useLocalSendWaits(
  orgId: string,
  id: string,
  accountId: string,
  data: Conversation | undefined,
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
  useLayoutEffect(() => {
    if (!waits?.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      const ids: string[] = [];
      let next = Infinity;
      for (const wait of waits) {
        const left = sendTimeLeft(wait);
        if (left > 0) {
          next = Math.min(next, left);
          ids.push(wait.messageId);
        }
      }
      setVisible({ source: waits, ids });
      if (ids.length)
        timer = setTimeout(() => {
          update();
          invalidateLive(client, keys.org(orgId).conversation(id).row());
        }, Math.ceil(next));
    };
    update();
    const disconnect = onForeground(update);
    return () => {
      clearTimeout(timer);
      disconnect();
    };
  }, [waits, orgId, id, client]);
  return visible && visible.source === waits ? visible.ids : undefined;
}
