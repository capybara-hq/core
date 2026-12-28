import { hashKey, type QueryClient } from "@tanstack/react-query";
import { invalidateLive } from "./client";
import { keys } from "./keys";

// Tag only the first-page calls started synchronously by this receipt. A paused
// read, retry or unrelated fetch never inherits the tag. No page data is cached here.
const launching = new WeakSet<object>();
const refreshing = new WeakSet<object>();
const receipts = new WeakSet<object>();
export const isReceiptPage = (page: object) => receipts.has(page);

function activeGroups(qc: QueryClient, queryKey: readonly unknown[]) {
  // query-exempt: a cache filter for mounted groups, not a query definition
  return qc.getQueryCache().findAll({ queryKey, type: "active" });
}

export async function readGroupPage<T extends object>(
  client: QueryClient,
  key: readonly unknown[],
  signal: AbortSignal,
  load: (kind: "receipt" | "first") => Promise<T>,
): Promise<T> {
  const query = client.getQueryCache().get(hashKey(key));
  const receipt = !!query && launching.delete(query);
  if (query) {
    if (receipt) refreshing.add(query);
    else refreshing.delete(query);
  }
  const page = await load(receipt ? "receipt" : "first");
  if (receipt && !signal.aborted) receipts.add(page);
  return page;
}

/** Read the same authoritative lists after a 204 or an account read notification.
 * The visible, healthy first pages can refresh without invalidating expanded rows.
 * Strong invalidations always win, including one already in flight. */
export function refreshReadPositions(qc: QueryClient, orgId: string) {
  const queryKey = keys.org(orgId).conversationGroupsAll();
  const active = activeGroups(qc, queryKey);
  const eligible = active.filter(
    (q) =>
      q.queryKey.length === queryKey.length + 1 &&
      q.state.data !== undefined &&
      !q.state.isInvalidated &&
      !q.state.fetchFailureCount &&
      q.state.status === "success",
  );
  if (!eligible.length || document.visibilityState !== "visible" || !navigator.onLine) {
    invalidateLive(qc, queryKey);
    return;
  }
  // The history list, inactive filters and first reads without any data
  // still need the standard invalidation and cancellation behavior.
  const hashes = new Set(eligible.map((q) => q.queryHash));
  invalidateLive(qc, queryKey, hashes);
  for (const q of eligible) launching.add(q);
  try {
    void qc.refetchQueries({
      queryKey,
      type: "active",
      predicate: (q) => launching.has(q),
    });
  } finally {
    for (const q of eligible) launching.delete(q);
  }
}

/** A stream break ends receipt-only retention even before reconnect. */
export function interruptReadRefresh(qc: QueryClient, orgId: string) {
  const queryKey = keys.org(orgId).conversationGroupsAll();
  for (const q of activeGroups(qc, queryKey)) {
    if (!refreshing.delete(q) || q.state.isInvalidated) continue;
    void qc.cancelQueries({ queryKey: q.queryKey, exact: true });
    void qc.invalidateQueries({ queryKey: q.queryKey, exact: true, refetchType: "none" });
  }
}
