import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { RunAbortDetail } from "../abort.js";
import type { RunFinish } from "../run-finish.js";
import { activeRun, isOrphanRun } from "./queries.js";
import type { AbortRunDeps } from "./types.js";

/** `abortIfOrphaned`'s transaction body. */
// org-filter: callers checked the conversation in the org (ConversationsService.abort via get),
// stop a tree's kernel-resolved descendants, or pass an org offboarding job's kernel-written id
export async function abortOrphanRunIn(
  db: KernelSchemaDb,
  deps: AbortRunDeps,
  conversationId: string,
  runId: string,
  byAccountId: string | null,
  detail: RunAbortDetail | undefined,
): Promise<number | null> {
  const conv = await db
    .selectFrom("conversations")
    .select("kind")
    .where("id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  const active = await activeRun(db, conversationId);
  if (!conv || !active || active.id !== runId) return null;
  if (!(await isOrphanRun(deps.jobs, conversationId, active, conv.kind))) return null;
  deps.log.warn("aborting orphaned run directly", { conversationId, runId });
  return deps.finisher.finishIn({
    conversationId,
    runId,
    status: "aborted",
    consumed: null,
    event: {
      type: "run_aborted",
      payload: { byAccountId, reason: "user", ...(detail !== undefined && { detail }) },
    },
  });
}

/** `abortQueued`'s transaction body. */
// org-filter: callers checked the conversation in the org (ConversationsService.abort via get) or
// pass the kernel-written id of an org offboarding job
export async function abortQueuedRunIn(
  db: KernelSchemaDb,
  finisher: Pick<RunFinish, "finishIn">,
  conversationId: string,
  runId: string,
  byAccountId: string | null,
): Promise<number | null> {
  const conv = await db
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  const active = await activeRun(db, conversationId);
  if (!conv || !active || active.id !== runId || active.status !== "queued") return null;
  // a worker is in the middle of the run's FIRST start (its `run_started` written, `started_at`
  // not set yet; it holds the conversation since): the stop marker ends it. A run resumed from
  // `waiting` back to `queued` has both from its first start and is ended here like a new one:
  // its worker skips `run_started` (it exists) and its conditional `running` update finds the run
  // finished
  const first = await db
    .selectFrom("runs")
    .select("started_at")
    .where("id", "=", runId)
    .executeTakeFirst();
  if (first?.started_at === null) {
    const started = await db
      .selectFrom("conversation_events")
      .select("seq")
      .where("conversation_id", "=", conversationId)
      .where("idem_key", "=", `run_started:${runId}`)
      .executeTakeFirst();
    if (started) return null;
  }
  return finisher.finishIn({
    conversationId,
    runId,
    status: "aborted",
    consumed: null,
    event: { type: "run_aborted", payload: { byAccountId, reason: "user" } },
  });
}
