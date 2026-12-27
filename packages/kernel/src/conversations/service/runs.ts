import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import type { ConversationsHost } from "./types.js";

/**
 * Stops a root conversation's own active run (queued / running / waiting) and returns its id;
 * null when none is active. Its sub-agents are the caller's. The tree's hold
 * (`tree_stopped_at`) is written by the stopped run's terminal transaction (`RunFinish.finishIn`
 * for a run a person stopped), in the lock order every stop and decision takes (conversation,
 * decided row, run); a run a worker holds is marked before its stop is asked for as well.
 */
async function abortRootRun(
  host: ConversationsHost,
  conversationId: string,
  accountId: string,
): Promise<string | null> {
  const run = await host.db
    .selectFrom("runs")
    .select(["id", "status"])
    .where("conversation_id", "=", conversationId)
    .where("status", "in", ["queued", "running", "waiting"])
    .orderBy("created_at", "desc")
    .executeTakeFirst();
  if (!run) return null;
  const runs = host.runs;
  // Waiting: end it directly; if that failed (just resumed back to queued), fall through to the
  // regular abort path below. The stop's terminal transaction owed the ensure-run backstop; the
  // direct call starts what waited for the stopped run now.
  if (run.status === "waiting" && (await runs.abortWaiting(conversationId, run.id, accountId))) {
    await runs.ensureRunAfterCommit(conversationId);
    return run.id;
  }
  // a queued run no worker has started yet is ended in PG (ruling R27), never left to the stop
  // marker's TTL: the marker first, so a worker that takes it meanwhile stops too
  if (run.status === "queued") {
    await runs.requestAbort(run.id, accountId);
    if (await runs.abortQueued(conversationId, run.id, accountId)) {
      await runs.ensureRunAfterCommit(conversationId);
    }
    return run.id;
  }
  // An orphaned run has no worker listening for abort broadcasts: mark it aborted directly, then
  // check whether pending messages need a new run.
  if (await runs.abortIfOrphaned(conversationId, run.id, accountId)) {
    await runs.ensureRunAfterCommit(conversationId);
    return run.id;
  }
  // a run a worker holds ends later: the hold is written now, before the stop is asked for,
  // while the run is still active (no wake can start the root before it), and again by its
  // terminal transaction
  await host.holdTree(conversationId);
  await runs.requestAbort(run.id, accountId);
  // the suspend handshake (`WaitsService.suspend`): a run that became `waiting` after the read
  // above may have checked the marker before it was set and ended its job, so nobody hears the
  // broadcast; check `waiting` again after setting the marker and end it as a waiting run
  const now = await host.db
    .selectFrom("runs")
    .select("status")
    .where("id", "=", run.id)
    .executeTakeFirst();
  if (now?.status === "waiting" && (await runs.abortWaiting(conversationId, run.id, accountId))) {
    await runs.ensureRunAfterCommit(conversationId);
  }
  return run.id;
}

export async function abortConversation(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
): Promise<string> {
  const conv = await host.get(orgId, conversationId, accountId);
  const latest = () =>
    host.db
      .selectFrom("runs")
      .select("id")
      .where("conversation_id", "=", conversationId)
      .orderBy("created_at", "desc")
      .executeTakeFirst();
  if (conv.parentConversationId !== null) {
    const last = await latest();
    const n = await host.runs.stopTree(conversationId, accountId);
    if (n === 0 || !last) throw new ApiError("run.not_active", "No active run to abort");
    return last.id;
  }
  const stopped = await abortRootRun(host, conversationId, accountId);
  // nothing of the root's ran: the hold is the stop's own write
  if (stopped === null) await host.holdTree(conversationId);
  const n = await host.runs.stopTree(conversationId, accountId, { includeSelf: false });
  if (stopped !== null) return stopped;
  const last = await latest();
  if (n === 0 || !last) throw new ApiError("run.not_active", "No active run to abort");
  return last.id;
}

export async function compactConversation(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
): Promise<string> {
  await host.writable(orgId, conversationId, accountId);
  return host.runs.startCompaction(conversationId, accountId);
}

/**
 * Marks a person's stop of the root's tree (`tree_stopped_at`, see `abort`); committed before
 * any stop, so every wake decided after it (under the root's row lock) sees it.
 */
// org-filter: conversationId was checked by get(orgId, ...) in abort, the only entry point
export async function holdTreeTx(host: ConversationsHost, conversationId: string): Promise<void> {
  await host.db
    .updateTable("conversations")
    .set({ tree_stopped_at: sql<Date>`now()` })
    .where("id", "=", conversationId)
    .execute();
}
