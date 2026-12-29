"use client";

import { hashKey, type UseQueryResult, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { Conversation } from "../../lib/conversations";
import { ObservationClock, reviewing } from "../../lib/observation-clock";
import { invalidateLive } from "../../lib/query/client";
import { keys } from "../../lib/query/keys";
import { observeQuery } from "../../lib/query/observations";
import { onForeground } from "../../lib/sse";

/** Only an observed, owner-scoped network read can display a start review.
 * A hydrated, prefetched or remounted detail must first recheck the platform. */
export function useDetailReview(
  orgId: string,
  id: string,
  accountId: string | undefined,
  row: UseQueryResult<Conversation>,
) {
  const client = useQueryClient();
  const { clock, hash, viewer } = useMemo(
    () => ({
      clock: new ObservationClock(),
      hash: hashKey(keys.org(orgId).conversation(id).row()),
      viewer: accountId,
    }),
    [orgId, id, accountId],
  );
  useLayoutEffect(() => observeQuery(client, hash, clock), [client, hash, clock]);
  useLayoutEffect(() => clock.connect(), [clock]);
  const data = row.data;
  const local = data?.kind === "external" && data.external?.extension === "local-agents";
  const owner =
    local &&
    viewer !== undefined &&
    data.accountId === viewer &&
    data.id === id &&
    data.orgId === orgId &&
    !!data.deviceId;
  const eligible = owner && row.isSuccess && !row.failureCount && !row.isPaused;
  const refresh = row.refetch;
  useLayoutEffect(() => {
    clock.watch([], () => refresh({ cancelRefetch: false }));
    clock.watchReviews(eligible && data.localStartReview ? [data] : []);
  });
  useEffect(() => {
    if (!local || !accountId) return;
    const recheck = (event?: Event) => {
      if (
        document.visibilityState !== "visible" ||
        (event?.type === "pageshow" && !(event as PageTransitionEvent).persisted)
      )
        return;
      invalidateLive(client, keys.org(orgId).conversation(id).row());
    };
    if (!clock.started) recheck();
    const disconnect = onForeground(recheck);
    document.addEventListener("resume", recheck);
    window.addEventListener("focus", recheck);
    return () => {
      disconnect();
      document.removeEventListener("resume", recheck);
      window.removeEventListener("focus", recheck);
    };
  }, [clock, local, client, id, orgId, accountId]);
  const visible = useSyncExternalStore(clock.subscribe, clock.snapshot, () => undefined);
  return eligible && reviewing(visible, data);
}
