"use client";

import { hashKey, type UseQueryResult, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { Conversation, ConversationEvent } from "../../lib/conversations";
import { activityOf, ObservationClock, reviewing } from "../../lib/observation-clock";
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
  events?: readonly ConversationEvent[] | undefined,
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
  const eligible = owner && row.isEnabled && row.isSuccess && !row.failureCount && !row.isPaused;
  const refresh = row.refetch;
  const first = events?.[0];
  const discover =
    eligible &&
    !data.localReadOnly &&
    data.external?.state === "idle" &&
    data.external.unconfirmedMode === undefined &&
    data.external.archivedMode === undefined &&
    (data.external.modeRevision === undefined || data.external.modeRevision === 1) &&
    first?.type === "external_user_message" &&
    first.seq === 1 &&
    first.payload.deliverySeq === 1 &&
    events?.every(
      (event) => event.type === "external_user_message" || event.type === "external_notice",
    );
  useDiscovery(clock, !!discover, !!data?.localStartReview, refresh);
  useLayoutEffect(() => {
    clock.watch(
      eligible && (data.localTurn?.state === "running" || data.localSendWaits?.length)
        ? [data]
        : [],
      () => refresh({ cancelRefetch: false }),
    );
    clock.watchReviews(eligible && data.localStartReview ? [data] : []);
  });
  useEffect(() => {
    if (!local || !accountId || !row.isEnabled) return;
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
  }, [clock, local, client, id, orgId, accountId, row.isEnabled]);
  const visible = useSyncExternalStore(clock.subscribe, clock.snapshot, () => undefined);
  const localStartReview = eligible && !data.localReadOnly && reviewing(visible, data);
  let localTurn = data?.localTurn?.state;
  if (localTurn === "running" && !(eligible && visible && activityOf(visible, data)))
    localTurn = "unknown";
  const localSendWaits = useMemo(() => {
    if (!eligible || data.localReadOnly || !visible) return;
    return data.localSendWaits?.filter((wait) => visible.has(wait)).map((wait) => wait.messageId);
  }, [eligible, data, visible]);
  return { localStartReview, localTurn, localSendWaits };
}

// The worker can commit after both streams open, and a missed account hint
// leaves no log event to catch up. Ask only for the platform detail. An
// observed review has its own expiry timer and never restarts discovery.
function useDiscovery(
  clock: ObservationClock,
  enabled: boolean,
  observed: boolean,
  refresh: UseQueryResult<Conversation>["refetch"],
) {
  const attempt = useRef<{ clock: ObservationClock; until: number; remaining: number } | undefined>(
    undefined,
  );
  useEffect(() => {
    if (observed) {
      attempt.current = { clock, until: 0, remaining: 0 };
      return;
    }
    if (!enabled) return;
    if (attempt.current?.clock !== clock)
      attempt.current = { clock, until: Date.now() + 600_000, remaining: 20 };
    const budget = attempt.current;
    if (!budget.remaining) return;
    let timer: number;
    const check = () => {
      if (Date.now() >= budget.until || !budget.remaining) return;
      budget.remaining--;
      if (clock.active()) void refresh({ cancelRefetch: false });
      if (budget.remaining) timer = window.setTimeout(check, 30_000);
    };
    timer = window.setTimeout(check, 5_000);
    return () => window.clearTimeout(timer);
  }, [clock, enabled, observed, refresh]);
}
