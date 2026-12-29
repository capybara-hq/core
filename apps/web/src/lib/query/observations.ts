import { hashKey, type QueryClient } from "@tanstack/react-query";
import type { ObservationClock } from "../observation-clock";
export function mountedClock(client: QueryClient, key: readonly unknown[]) {
  return mounted.get(client)?.get(hashKey(key));
}

// A disabled observer (e.g. the native drawer) can supply the query function
// when a hint refetches this shared key. Resolve the mounted clock at read time.
// Server/prefetch reads without that view have no clock, even on cache reuse.
const mounted = new WeakMap<QueryClient, Map<string, ObservationClock>>();

export function observeQuery(client: QueryClient, hash: string, clock: ObservationClock) {
  const views = mounted.get(client) ?? new Map<string, ObservationClock>();
  mounted.set(client, views);
  views.set(hash, clock);
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.query.queryHash === hash &&
      (event.action.type === "invalidate" ||
        event.action.type === "failed" ||
        event.action.type === "error")
    )
      clock.invalidate();
  });
  return () => {
    unsubscribe();
    if (views.get(hash) === clock) views.delete(hash);
    if (!views.size) mounted.delete(client);
  };
}
