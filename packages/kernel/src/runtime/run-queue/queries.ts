import type { Logger } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { conversationVisibleTo } from "../../agents/agent-lookup.js";
import { directChatSql } from "../../agents/direct.js";
import { wakeDecisionIn } from "../../background/wake-rules.js";
import { conversationTree } from "../../conversations/tree.js";
import type { ConversationKind, KernelSchemaDb } from "../../db/kernel-schema.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { ACTIVE_RUN_STATUSES, type RunJobs, runJobId, runQueueNameFor } from "../run-jobs.js";
import type { ActiveRunRow } from "./types.js";

/** The conversation's current active run (caller holds the conversation row lock). */
export function activeRun(
  db: KernelSchemaDb,
  conversationId: string,
): Promise<ActiveRunRow | undefined> {
  return db
    .selectFrom("runs")
    .select(["id", "status", "trigger_seq", "job_id", "compact_origin"])
    .where("conversation_id", "=", conversationId)
    .where("status", "in", ACTIVE_RUN_STATUSES)
    .executeTakeFirst();
}

/**
 * The job id of a new run for `seq` (in `ensureRunIn`'s transaction, read from PG only):
 * the trigger's `runJobId` for its first run; a later run of the same trigger (a run that hit its
 * deadline leaves the messages it did not absorb unconsumed, R34) gets `<runJobId>-<n>`,
 * recorded in `runs.job_id`, so its job is never taken for the earlier run's (BullMQ ignores an
 * add under the id of a job it still holds).
 */
export async function jobIdFor(
  db: KernelSchemaDb,
  conversationId: string,
  seq: number,
): Promise<{ id: string; recorded: string | null }> {
  const prior = await db
    .selectFrom("runs")
    .select(sql<string>`count(*)`.as("n"))
    .where("conversation_id", "=", conversationId)
    .where("trigger_seq", "=", String(seq))
    .executeTakeFirst();
  const n = Number(prior?.n ?? 0);
  if (n === 0) return { id: runJobId(conversationId, seq), recorded: null };
  const id = `${runJobId(conversationId, seq)}-${n + 1}`;
  return { id, recorded: id };
}

/**
 * Owes the new run's job in `ensureRunIn`'s transaction, before its run row is written.
 * False (logged): the same job id is still owed, so the caller writes no run. A later run of the
 * same trigger has its own `<runJobId>-<n>` ({@link jobIdFor}), so this is a should-not-happen
 * (the conversation has one active run at a time).
 */
export async function oweRunJob(
  jobs: RunJobs,
  log: Pick<Logger, "warn">,
  conversationId: string,
  runId: string,
  jobId: string,
  kind: ConversationKind,
  orgId: string,
): Promise<boolean> {
  if (await jobs.owe({ runId, conversationId }, jobId, kind, orgId)) return true;
  log.warn("run job for this trigger already owed; not starting a run", {
    conversationId,
    jobId,
  });
  return false;
}

/** The conversation's owner is active and can still see its agent (`isAccessible`'s rule). */
export async function authorCanSend(
  db: KernelSchemaDb,
  conversationId: string,
  accountId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom("conversations")
    .select("conversations.id")
    .where("conversations.id", "=", conversationId)
    .where((eb) =>
      eb.and([
        eb.exists(
          eb
            .selectFrom("accounts")
            .select(sql`1`.as("one"))
            .where("accounts.id", "=", accountId)
            .where("accounts.status", "=", "active"),
        ),
        eb.exists(
          eb
            .selectFrom("agents")
            .select(sql`1`.as("one"))
            .whereRef("agents.id", "=", "conversations.agent_id")
            .whereRef("agents.org_id", "=", "conversations.org_id")
            .where("agents.deleted_at", "is", null)
            .where(conversationVisibleTo(accountId)),
        ),
      ]),
    )
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Lock a disabled direct root before the child, in the same order as dispatch.
 * RunFinish takes this row before ending the run. Read active runs in a separate
 * statement so a finish we waited for is visible under READ COMMITTED.
 */
// org-filter: rootId is the trusted ancestor of the kernel-resolved sub-agent
export async function lockDirectTreeIn(
  db: KernelSchemaDb,
  rootId: string,
  config: Pick<KernelConfigService, "get">,
): Promise<"ordinary" | "finishing" | "stopped"> {
  if (config.get().directChat) return "ordinary";
  const root = await db
    .selectFrom("conversations")
    .select(["tree_stopped_at", "deleted_at"])
    .where("id", "=", rootId)
    .where(directChatSql)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!root) return "ordinary";
  if (root.deleted_at || root.tree_stopped_at || !(await activeRun(db, rootId))) return "stopped";
  return "finishing";
}

/**
 * Whether a person's stop of the root conversation holds its tree (`tree_stopped_at`, agent map
 * spec §6): set by the stop, cleared when the root next starts a run.
 */
// org-filter: rootId is rootConversationOf a conversation the caller holds the row lock of
export async function treeStopped(db: KernelSchemaDb, rootId: string): Promise<boolean> {
  const root = await db
    .selectFrom("conversations")
    .select("tree_stopped_at")
    .where("id", "=", rootId)
    .executeTakeFirst();
  return !root || root.tree_stopped_at !== null;
}

/**
 * The sub-agent conversations below `rootId` a paused root holds: not deleted, with an
 * unconsumed wake event (a finished background task, a delivery) or message, and no active run;
 * with their org and newest seq. Reads only (no row locks).
 */
// org-filter: the sub-agents below a root the caller checked; each row's own org is returned
export async function heldTree(db: KernelSchemaDb, rootId: string) {
  const ids = (await conversationTree(db, rootId)).filter((c) => c.level > 0).map((c) => c.id);
  if (ids.length === 0) return [];
  return db
    .selectFrom("conversations as c")
    .select(["c.id", "c.org_id", "c.last_seq as seq"])
    .where("c.id", "in", ids)
    .where("c.deleted_at", "is", null)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom("conversation_events as e")
          .select(sql`1`.as("one"))
          .whereRef("e.conversation_id", "=", "c.id")
          .where("e.type", "in", ["background_task_finished", "subagent_delivery", "user_message"])
          .whereRef("e.seq", ">", "c.consumed_seq"),
      ),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("runs as r")
            .select(sql`1`.as("one"))
            .whereRef("r.conversation_id", "=", "c.id")
            .where("r.status", "in", ACTIVE_RUN_STATUSES),
        ),
      ),
    )
    .execute();
}

/**
 * Whether input waits for a chat conversation (idle compaction spec §5.2): an unconsumed message,
 * a queue head that would go out (queue not paused, its author can still send), or a wake-eligible
 * finished background task or delivery outside its wake window. Reads only: a wake inside its
 * window owes nothing here (the idle run's finish re-derives it).
 */
// org-filter: callers locked conversationId and resolved its org_id into conv
export async function inputPendingIn(
  db: KernelSchemaDb,
  config: KernelConfigService,
  conversationId: string,
  conv: { consumed_seq: string; org_id: string; queue_paused: boolean; account_id: string },
): Promise<boolean> {
  const message = await db
    .selectFrom("conversation_events")
    .select("seq")
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "user_message")
    .where("seq", ">", conv.consumed_seq)
    .limit(1)
    .executeTakeFirst();
  if (message) return true;
  if (!conv.queue_paused) {
    const head = await db
      .selectFrom("conversation_queue")
      .select("id")
      .where("conversation_id", "=", conversationId)
      .limit(1)
      .executeTakeFirst();
    if (head) return authorCanSend(db, conversationId, conv.account_id);
  }
  const wake = await wakeDecisionIn(
    db,
    { id: conversationId, orgId: conv.org_id, rootId: conversationId },
    Number(conv.consumed_seq),
    config.get().runtime.wakeOnBackgroundTask,
    (accountId) => authorCanSend(db, conversationId, accountId),
  );
  return wake?.kind === "wake";
}

/**
 * Whether an active run is an orphan for `abortIfOrphaned` (the caller saw the conversation
 * lock free): a `running` one whose BullMQ job (a resume's under `runs.job_id`) is gone. A
 * `waiting` one never is (no job by design), nor a `queued` one (its job is owed in the
 * transaction that queued it).
 */
export async function isOrphanRun(
  jobs: RunJobs,
  conversationId: string,
  active: ActiveRunRow,
  kind: ConversationKind,
): Promise<boolean> {
  if (active.status !== "running") return false;
  const jobId = active.job_id ?? runJobId(conversationId, Number(active.trigger_seq));
  return (await jobs.getJob(jobId, runQueueNameFor(kind))) === undefined;
}
