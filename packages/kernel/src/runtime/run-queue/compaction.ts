import { randomUUID } from "node:crypto";
import type { IdleMode, KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { RunFinish } from "../run-finish.js";
import { ACTIVE_RUN_STATUSES } from "../run-jobs.js";
import { isLive, orgIsLive } from "../run-liveness.js";
import { authorCanSend, inputPendingIn, jobIdFor, oweRunJob } from "./queries.js";
import type { ActiveRunRow, CompactionDeps, EnsureState } from "./types.js";

/** `startCompaction`'s transaction body: the active-run check, the run row and its owed job. */
// org-filter: the only caller (ConversationsService.compact) checked writable(orgId, ...) first;
// the conversation's own org is read under its row lock
export async function startManualCompactionIn(
  db: KernelSchemaDb,
  deps: CompactionDeps,
  conversationId: string,
  accountId: string,
): Promise<string> {
  const conv = await db
    .selectFrom("conversations")
    .select(["org_id", "agent_id", "kind", "consumed_seq", "deleted_at"])
    .where("id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  // a deleted conversation, or a sub-agent's / eval one, has no manual compaction
  if (!conv || !isLive(conv.deleted_at) || conv.kind !== "chat") {
    throw new ApiError("conversation.not_found", "Conversation not found");
  }
  if (!(await orgIsLive(db, conv.org_id))) {
    throw new ApiError("conversation.not_found", "Conversation not found");
  }
  const active = await db
    .selectFrom("runs")
    .select(["id", "compact"])
    .where("conversation_id", "=", conversationId)
    .where("status", "in", ACTIVE_RUN_STATUSES)
    .orderBy("created_at", "desc")
    .execute();
  // a compact run already queued or running: the same request again
  const compact = active.find((r) => r.compact);
  if (compact) return compact.id;
  if (active.length > 0) {
    throw new ApiError("conversation.busy", "A run is active in this conversation");
  }
  const agent = await db
    .selectFrom("agents")
    .select(["current_version", "deleted_at"])
    .where("id", "=", conv.agent_id)
    .where("org_id", "=", conv.org_id)
    .executeTakeFirst();
  if (!agent || agent.deleted_at !== null) {
    throw new ApiError("conversation.not_found", "Conversation not found");
  }
  // the compact run's own job id: a later run of the same trigger has `<runJobId>-<n>` (R34), so
  // it never collides with the ordinary run of that seq nor with an earlier compact run
  const jobId = await jobIdFor(db, conversationId, Number(conv.consumed_seq));
  const runId = randomUUID();
  if (
    !(await oweRunJob(deps.jobs, deps.log, conversationId, runId, jobId.id, "chat", conv.org_id))
  ) {
    throw new ApiError("conversation.busy", "A run is already queued for this conversation");
  }
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: conversationId,
      status: "queued",
      agent_version: agent.current_version,
      trigger_account_id: accountId,
      trigger_seq: Number(conv.consumed_seq),
      job_id: jobId.recorded,
      compact: true,
      compact_origin: "manual",
    })
    .execute();
  return runId;
}

/** `startIdleCompaction`'s transaction body: the re-checks, the run row and its owed job. */
// org-filter: the idle-compaction job's kernel-written conversation id (owed by the run finish
// that armed it), run in runJob under the job's org; the conversation's own org is read under its
// row lock
export async function startIdleCompactionTxIn(
  db: KernelSchemaDb,
  deps: CompactionDeps & { config: KernelConfigService },
  conversationId: string,
  armedSeq: number,
  mode: IdleMode,
): Promise<string | null> {
  const conv = await db
    .selectFrom("conversations")
    .select(["org_id", "agent_id", "account_id", "kind", "consumed_seq", "deleted_at"])
    .where("id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (!conv || !isLive(conv.deleted_at) || conv.kind !== "chat") return null;
  if (!(await orgIsLive(db, conv.org_id))) return null;
  if (await isIdleCompactionBlocked(db, conversationId, armedSeq, conv.consumed_seq)) return null;
  const agent = await db
    .selectFrom("agents")
    .select(["current_version", "deleted_at", "is_direct"])
    .where("id", "=", conv.agent_id)
    .where("org_id", "=", conv.org_id)
    .executeTakeFirst();
  if (!agent || agent.deleted_at !== null || (agent.is_direct && !deps.config.get().directChat))
    return null;
  // the run runs as the owner: only while they can still use the conversation (ensureRunIn's rule)
  if (!(await authorCanSend(db, conversationId, conv.account_id))) return null;
  const jobId = await jobIdFor(db, conversationId, Number(conv.consumed_seq));
  const runId = randomUUID();
  if (
    !(await oweRunJob(deps.jobs, deps.log, conversationId, runId, jobId.id, "chat", conv.org_id))
  ) {
    return null;
  }
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: conversationId,
      status: "queued",
      agent_version: agent.current_version,
      trigger_account_id: conv.account_id,
      trigger_seq: Number(conv.consumed_seq),
      job_id: jobId.recorded,
      compact: true,
      compact_origin: "idle",
      idle_mode: mode,
    })
    .execute();
  return runId;
}

/** Whether later non-neutral events, active runs, unconsumed messages, or a queue head block idle compaction. */
// org-filter: called under the conversation row lock from startIdleCompactionTxIn
async function isIdleCompactionBlocked(
  db: KernelSchemaDb,
  conversationId: string,
  armedSeq: number,
  consumedSeq: string,
): Promise<boolean> {
  // stale: an event after the armed seq other than a run-less side-call usage (the predicate of
  // isIdleNeutralEvent, in SQL)
  const later = await db
    .selectFrom("conversation_events")
    .select("seq")
    .where("conversation_id", "=", conversationId)
    .where("seq", ">", String(armedSeq))
    .where((eb) => eb.not(eb.and([eb("type", "=", "usage"), eb("run_id", "is", null)])))
    .limit(1)
    .executeTakeFirst();
  if (later) return true;
  const active = await db
    .selectFrom("runs")
    .select("id")
    .where("conversation_id", "=", conversationId)
    .where("status", "in", ACTIVE_RUN_STATUSES)
    .limit(1)
    .executeTakeFirst();
  if (active) return true;
  const unconsumed = await db
    .selectFrom("conversation_events")
    .select("seq")
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "user_message")
    .where("seq", ">", consumedSeq)
    .limit(1)
    .executeTakeFirst();
  if (unconsumed) return true;
  const head = await db
    .selectFrom("conversation_queue")
    .select("id")
    .where("conversation_id", "=", conversationId)
    .limit(1)
    .executeTakeFirst();
  return head !== undefined;
}

/**
 * `ensureRun`'s check while a worker holds the conversation (idle compaction spec §5.2, S2):
 * the id of the active idle compact run when input is pending, else null. Reads only (no row
 * lock): a run that ends meanwhile gets a stop it never hears, and its finish's own `ensureRun`
 * starts the input's run. Any active status counts: a queued one is claimed by the lock holder,
 * whose watch reads the stored stop when it starts the compaction.
 */
// org-filter: ensure-run is keyed by a kernel-resolved conversation id (after a write that checked
// the org, or an owed outbox job); the conversation's own org is read from its row
export async function preemptIdleRunIn(
  db: KernelSchemaDb,
  config: KernelConfigService,
  conversationId: string,
): Promise<string | null> {
  const idle = await db
    .selectFrom("runs")
    .select("id")
    .where("conversation_id", "=", conversationId)
    .where("status", "in", ACTIVE_RUN_STATUSES)
    .where("compact_origin", "=", "idle")
    .executeTakeFirst();
  if (!idle) return null;
  const conv = await db
    .selectFrom("conversations")
    .select(["consumed_seq", "org_id", "queue_paused", "account_id", "kind", "deleted_at"])
    .where("id", "=", conversationId)
    .executeTakeFirst();
  if (conv?.kind !== "chat" || !isLive(conv.deleted_at)) return null;
  return (await inputPendingIn(db, config, conversationId, conv)) ? idle.id : null;
}

/**
 * Ends a `queued` idle compact run no worker started yet (no `run_started`), in
 * `ensureRunIn`'s transaction under the conversation row lock: `run_aborted { byAccountId:
 * null, reason: "superseded" }`, which pauses nothing (S3). True when it did; false when a worker
 * already started it (or it is past `queued`): the caller sends the stop after the commit. A
 * worker that read it as queued re-checks it under the row locks before its `run_started`
 * (`abortQueuedIn`'s rule).
 */
// org-filter: called under the conversation row lock from ensureRunIn
export async function endQueuedIdleIn(
  db: KernelSchemaDb,
  finisher: Pick<RunFinish, "finishIn">,
  conversationId: string,
  active: ActiveRunRow,
  st: EnsureState,
): Promise<boolean> {
  if (active.status !== "queued") return false;
  const started = await db
    .selectFrom("conversation_events")
    .select("seq")
    .where("conversation_id", "=", conversationId)
    .where("idem_key", "=", `run_started:${active.id}`)
    .executeTakeFirst();
  if (started) return false;
  const toSeq = await finisher.finishIn({
    conversationId,
    runId: active.id,
    status: "aborted",
    consumed: null,
    event: { type: "run_aborted", payload: { byAccountId: null, reason: "superseded" } },
  });
  if (toSeq !== null) st.superseded = { runId: active.id, toSeq };
  return true;
}
