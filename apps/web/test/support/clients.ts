import type { QueryClient } from "@tanstack/react-query";

/**
 * The query clients the current test made (`testQueryClient`). A client outlives the rendered
 * tree: a read in flight or waiting for its retry would reach the next test's fetch stub. The
 * setup's `afterEach` disposes of them (`disposeTestQueryClients`).
 */
const live = new Set<QueryClient>();

export const trackTestQueryClient = (client: QueryClient): QueryClient => {
  live.add(client);
  return client;
};

/** Cancels every read of the test's clients (retries included) and empties their caches. */
export async function disposeTestQueryClients(): Promise<void> {
  const clients = [...live];
  live.clear();
  await Promise.all(
    clients.map(async (c) => {
      await c.cancelQueries();
      c.clear();
    }),
  );
}
