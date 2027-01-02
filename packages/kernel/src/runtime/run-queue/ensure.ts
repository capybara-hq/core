import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { directChatSql } from "../../agents/direct.js";
import { linkStartedRunIn } from "../../automations/run-tracker.js";
import { automationRunAt } from "../../automations/unattended.js";
import { wakeDecisionIn } from "../../background/wake-rules.js";
import { agentIdOf } from "../../conversations/conversation-agent.js";
import { dispatchQueuedIn, pauseQueueIn, pauseQueueWith } from "../../conversations/queue.js";
import type { ConversationSubject, KernelSchemaDb } from "../../db/kernel-schema.js";
import { isLive, orgIsLive } from "../run-liveness.js";
import { rootConversationOf } from "../subagents/child.js";
import { budgetWindowOf } from "../subagents/limits.js";
import { endQueuedIdleIn } from "./compaction.js";
import {
  activeRun,
  authorCanSend,
  inputPendingIn,
  jobIdFor,
  lockDirectTreeIn,
  oweRunJob,
  treeStopped,
} from "./queries.js";
import type { EnsureRunDeps, EnsureState } from "./types.js";

interface LockedChatConv {
  consumed_seq: string;
  org_id: string;
  agent_id: string;
  queue_paused: boolean;
  account_id: string;
  tree_stopped_at: Date | null;
  subject: ConversationSubject | null;
}

interface RunTrigger {
  seq: string;
  accountId: string;
  isWake: boolean;
}

/** `ensureRun`'s transaction body: what it decided goes back through `st`. */
// org-filter: ensure-run is keyed by a kernel-resolved conversation id (after a write that checked
// the org, or an owed outbox job); the conversation's own org is read under its row lock
export async function ensureRunTxIn(
  db: KernelSchemaDb,
  deps: EnsureRunDeps,
  conversationId: string,
  st: EnsureState,
): Promise<string | null> {
  const row = db
    .selectFrom("conversations")
    .select(directChatSql.as("is_direct"))
    .select([
      "consumed_seq",
      "org_id",
      "agent_id",
      "kind",
      "queue_paused",
      "account_id",
      "deleted_at",
      "tree_stopped_at",
      "subject",
    ])
    .where("id", "=", conversationId)
    .forUpdate();
  // Keep the single locking read for chats. A child needs its root first.
  let found = await row.where("kind", "=", "chat").executeTakeFirst();
  let rootId = conversationId;
  let finishingDirect = false;
  if (!found) {
    rootId = await rootConversationOf(db, conversationId);
    if (rootId === conversationId) return null;
    const state = await lockDirectTreeIn(db, rootId, deps.config);
    if (state === "stopped") return null;
    finishingDirect = state === "finishing";
    found = await row.where("kind", "=", "subagent").executeTakeFirst();
    if (!found) return null;
  }
  const conv = { ...found, agent_id: agentIdOf(found) };
  // A deleted conversation starts no run, whatever is still unconsumed or queued
  if (!isLive(conv.deleted_at)) return null;
  if (!(await orgIsLive(db, conv.org_id))) return null;
  if (conv.kind === "subagent")
    return childWakeIn(db, deps, conversationId, { ...conv, rootId, finishingDirect }, st);
  // A waiting run resumes through its own job. Block new boundaries (including a
  // background wake) before reading or consuming any input. Persist the queue hold
  // so a delayed ensure job cannot release it after the deployment enables chat.
  if (conv.is_direct && !deps.config.get().directChat) {
    if (!conv.queue_paused)
      st.pausedNow = await pauseQueueIn(db, conversationId, "direct_disabled");
    return null;
  }
  return ensureChatRunIn(db, deps, conversationId, conv, st);
}

/** `ensureRunIn` for a chat conversation under its row lock. */
async function ensureChatRunIn(
  db: KernelSchemaDb,
  deps: EnsureRunDeps,
  conversationId: string,
  conv: LockedChatConv,
  st: EnsureState,
): Promise<string | null> {
  // an active run (one waiting for approval or an answer too) takes what arrives at its next
  // step or is followed by the next run after its end; an idle compact run is preempted instead
  const active = await activeRun(db, conversationId);
  if (active) {
    if (active.compact_origin !== "idle") return null;
    if (!(await inputPendingIn(db, deps.config, conversationId, conv))) return null;
    if (!(await endQueuedIdleIn(db, deps.finisher, conversationId, active, st))) {
      st.preempt = active.id;
      return null;
    }
    // the idle run is over: the input's run is decided below, as on an idle conversation. Rarely
    // the input was a queue head that dispatchQueuedIn then pauses on (a skill that can no
    // longer be invoked): the idle run is ended for nothing, which is harmless (the next run's
    // finish arms again)
  }
  const baseTrigger = await resolveChatTriggerIn(db, deps, conversationId, conv, st);
  if (!baseTrigger) return null;
  const trigger = await applyForkBoundaryIn(db, conversationId, conv.consumed_seq, baseTrigger);
  return insertChatRunIn(db, deps, conversationId, conv, trigger, baseTrigger.isWake);
}

/**
 * Resolves the boundary trigger for an idle chat conversation: unconsumed user message first,
 * then the queue head (if not paused), then a wake-eligible background task or sub-agent delivery.
 */
// org-filter: called under the conversation row lock from ensureChatRunIn
async function resolveChatTriggerIn(
  db: KernelSchemaDb,
  deps: EnsureRunDeps,
  conversationId: string,
  conv: LockedChatConv,
  st: EnsureState,
): Promise<RunTrigger | null> {
  const newest = await db
    .selectFrom("conversation_events")
    .select(["seq", "payload"])
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "user_message")
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  if (newest && Number(newest.seq) > Number(conv.consumed_seq)) {
    return {
      seq: newest.seq,
      accountId: (newest.payload as { authorAccountId: string }).authorAccountId,
      isWake: false,
    };
  }
  // Nothing unconsumed: the queue's head goes out when the queue is not paused. Interjections
  // are always unconsumed messages, so the queue never jumps ahead of them.
  if (conv.queue_paused) return null;
  const owner = await db
    .selectFrom("agents")
    .select("deleted_at")
    .where("id", "=", conv.agent_id)
    .where("org_id", "=", conv.org_id)
    .executeTakeFirstOrThrow();
  if (owner.deleted_at !== null) return null;
  const head = await db
    .selectFrom("conversation_queue")
    .select("id")
    .where("conversation_id", "=", conversationId)
    .limit(1)
    .executeTakeFirst();
  if (head) return dispatchQueueHeadIn(db, deps, conversationId, conv.account_id, st);
  // Nothing queued either: a finished background task may wake the idle conversation
  // (background Bash spec §3; a person's message or the queue always goes first)
  const wake = await wakeDecisionIn(
    db,
    { id: conversationId, orgId: conv.org_id, rootId: conversationId },
    Number(conv.consumed_seq),
    deps.config.get().runtime.wakeOnBackgroundTask,
    (accountId) => authorCanSend(db, conversationId, accountId),
  );
  // inside the wake window: the delayed `bg-wake` job is owed here, so the wake survives a
  // process that dies after the commit (transactional outbox spec §3.1)
  if (wake?.kind === "later") {
    await deps.jobs.oweBgWake(conversationId, wake, st.wakeRetry, conv.org_id);
  }
  if (wake?.kind !== "wake") return null;
  return { seq: String(wake.seq), accountId: wake.triggerAccountId, isWake: true };
}

/** Dispatches the head of `conversation_queue` if its author can still send, or pauses the queue. */
async function dispatchQueueHeadIn(
  db: KernelSchemaDb,
  deps: EnsureRunDeps,
  conversationId: string,
  ownerAccountId: string,
  st: EnsureState,
): Promise<RunTrigger | null> {
  // A queued message may wait for hours: it goes out only while its author can still use
  // the conversation (active, a member, the agent visible to them; the isAccessible rule).
  // Otherwise the queue pauses instead of posting as someone who lost access.
  if (!(await authorCanSend(db, conversationId, ownerAccountId))) {
    await pauseQueueWith(db, conversationId, "author_cannot_send");
    st.pausedNow = true;
    deps.log.warn("queued message not sent: its author can no longer use the conversation", {
      conversationId,
    });
    return null;
  }
  const sent = await dispatchQueuedIn(db, deps.eventLog, conversationId);
  if (!sent) return null;
  if ("paused" in sent) {
    st.pausedNow = true;
    deps.log.warn("queued skill invocation not sent: the skill can no longer be invoked", {
      conversationId,
    });
    return null;
  }
  st.dispatchedSeq = sent.event.seq;
  st.dispatchedSwitch = sent.switched;
  st.dispatchedUnarchived = sent.unarchived;
  return {
    seq: String(sent.event.seq),
    accountId: (sent.event.payload as { authorAccountId: string }).authorAccountId,
    isWake: false,
  };
}

/**
 * Phase D run boundary: the first unconsumed fork invocation is the trigger of the run that
 * absorbs it (`forkBoundary`); later messages wait for the next run.
 */
// org-filter: called under the conversation row lock from ensureChatRunIn
async function applyForkBoundaryIn(
  db: KernelSchemaDb,
  conversationId: string,
  consumedSeq: string,
  fallback: { seq: string; accountId: string },
): Promise<{ seq: string; accountId: string }> {
  const fork = await db
    .selectFrom("conversation_events")
    .select(["seq", "payload"])
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "user_message")
    .where("seq", ">", consumedSeq)
    .where(sql<boolean>`payload -> 'skill' ->> 'mode' = 'fork'`)
    .orderBy("seq")
    .limit(1)
    .executeTakeFirst();
  if (!fork) return fallback;
  return {
    seq: fork.seq,
    accountId: (fork.payload as { authorAccountId: string }).authorAccountId,
  };
}

/** Inserts a queued chat run row, owes its BullMQ and lifecycle jobs, and clears `tree_stopped_at`. */
async function insertChatRunIn(
  db: KernelSchemaDb,
  deps: EnsureRunDeps,
  conversationId: string,
  conv: LockedChatConv,
  trigger: { seq: string; accountId: string },
  isWake: boolean,
): Promise<string | null> {
  const jobId = await jobIdFor(db, conversationId, Number(trigger.seq));
  const agent = await db
    .selectFrom("agents")
    .select(["current_version", "deleted_at"])
    .where("id", "=", conv.agent_id)
    .where("org_id", "=", conv.org_id)
    .executeTakeFirstOrThrow();
  // Soft-deleted agent: conversation is invisible to everyone, so do not start a run for it.
  if (agent.deleted_at !== null) return null;
  const runId = randomUUID();
  if (
    !(await oweRunJob(deps.jobs, deps.log, conversationId, runId, jobId.id, "chat", conv.org_id))
  ) {
    return null;
  }
  // scheduled tasks spec §4: a task's message makes the run unattended; a wake inherits it
  // from the run that produced its event; a person's message never does. An event
  // automation's message also records its last event (collaboration spec §4.7)
  const lineage = await automationRunAt(db, conversationId, trigger.seq);
  const taskRunId = lineage.automationRunId;
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: conversationId,
      status: "queued",
      agent_version: agent.current_version,
      trigger_account_id: trigger.accountId,
      trigger_seq: Number(trigger.seq),
      job_id: jobId.recorded,
      // a chat conversation always has its person-triggered run before any wake (a wake event
      // comes from a run of it or of its tree); null would only make the wake run its own window
      budget_run_id: isWake ? await budgetWindowOf(db, conversationId) : null,
      automation_run_id: taskRunId,
      trigger_event_id: lineage.triggerEventId,
    })
    .execute();
  await deps.jobs.oweRunStarted(db, {
    orgId: conv.org_id,
    conversationId,
    runId,
    agentId: conv.agent_id,
    agentVersion: agent.current_version,
    accountId: trigger.accountId,
    subject: conv.subject,
  });
  // the task run its message started follows this run from now on (spec §6)
  if (taskRunId !== null) await linkStartedRunIn(db, taskRunId, runId, conversationId);
  // the root runs again: a person's stop of its tree no longer holds the tree's wakes
  // (agent map spec §6); read with the row lock above, so the hot path issues no statement
  if (conv.tree_stopped_at !== null) {
    await db
      .updateTable("conversations")
      .set({ tree_stopped_at: null })
      .where("id", "=", conversationId)
      .where("org_id", "=", conv.org_id)
      .execute();
  }
  return runId;
}

/**
 * `ensureRunIn` for a sub-agent's conversation (agent map spec §5.3), under its row lock.
 * Its runs from a task, or from a message to an idle sub-agent, are started by the dispatch
 * (`Agent`, `SendMessage`), which also records the dispatch. Here it is started from a parent's
 * message that reached its run after that run's last model call (agent map spec §10: a message
 * racing the run's end starts a new run, never lost); and it is woken by its own background
 * task's finish or a delivery from its own sub-agent, under the same rules as a chat
 * conversation. Neither happens once its last run was stopped (`aborted`): a stopped sub-agent is
 * started again only by its parent; nor while a person's stop of the root holds the tree
 * (`conversations.tree_stopped_at`, cleared by the root's next run). Both read the queue and the
 * trigger account's access on the root of its tree; a message needs no wake setting and has no
 * wake window. The run counts against the root's budget window and runs on the sub-agent queue
 * under `runJobId(child, boundary seq)`. An active run is never started past (one nobody runs is
 * the `run-orphan-check`'s).
 */
async function childWakeIn(
  db: KernelSchemaDb,
  deps: EnsureRunDeps,
  conversationId: string,
  conv: {
    consumed_seq: string;
    org_id: string;
    agent_id: string;
    rootId: string;
    finishingDirect: boolean;
  },
  st: EnsureState,
): Promise<string | null> {
  if (await activeRun(db, conversationId)) return null;
  // a stopped sub-agent (its last run `aborted`: a person's or a tree stop) stays stopped: no
  // message, task finish or delivery that reached it before or during the stop wakes it (a
  // descendant's report that landed just before the stop would otherwise restart the stopped
  // branch); they are parked for its next run, which only its parent starts (`Agent`,
  // `SendMessage`)
  const last = await db
    .selectFrom("runs")
    .select("status")
    .where("conversation_id", "=", conversationId)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  if (last?.status === "aborted") return null;
  const { rootId, finishingDirect } = conv;
  // a tree a person stopped at its root (agent map spec §6, changed in acceptance 2026-11-13)
  // starts no sub-agent run here until the root runs again: an idle sub-agent the stop found
  // with nothing running (or one whose report raced the stop) is not woken by a late finish
  if (!finishingDirect && (await treeStopped(db, rootId))) return null;
  const wake =
    (await pendingSubagentMessageIn(
      db,
      conversationId,
      Number(conv.consumed_seq),
      rootId,
      conv.org_id,
      finishingDirect,
    )) ??
    (await wakeDecisionIn(
      db,
      { id: conversationId, orgId: conv.org_id, rootId, finishingDirect },
      Number(conv.consumed_seq),
      deps.config.get().runtime.wakeOnBackgroundTask,
      (accountId) => authorCanSend(db, rootId, accountId),
    ));
  if (wake?.kind === "later") {
    await deps.jobs.oweBgWake(conversationId, wake, st.wakeRetry, conv.org_id);
  }
  if (wake?.kind !== "wake") return null;
  const jobId = await jobIdFor(db, conversationId, wake.seq);
  const agent = await db
    .selectFrom("agents")
    .select(["current_version", "deleted_at"])
    .where("id", "=", conv.agent_id)
    .where("org_id", "=", conv.org_id)
    .executeTakeFirstOrThrow();
  if (agent.deleted_at !== null) return null;
  // a sub-agent runs its definition frozen at dispatch: its runs keep the version recorded then
  const previous = await db
    .selectFrom("runs")
    .select("agent_version")
    .where("conversation_id", "=", conversationId)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  const runId = randomUUID();
  if (
    !(await oweRunJob(
      deps.jobs,
      deps.log,
      conversationId,
      runId,
      jobId.id,
      "subagent",
      conv.org_id,
    ))
  ) {
    return null;
  }
  // a parent's message or a wake: unattended when the run behind it was (automations §4)
  const lineage = await automationRunAt(db, conversationId, wake.seq);
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: conversationId,
      status: "queued",
      agent_version: previous?.agent_version ?? agent.current_version,
      trigger_account_id: wake.triggerAccountId,
      trigger_seq: wake.seq,
      job_id: jobId.recorded,
      budget_run_id: await budgetWindowOf(db, rootId),
      automation_run_id: lineage.automationRunId,
      trigger_event_id: lineage.triggerEventId,
    })
    .execute();
  return runId;
}

/**
 * The newest unconsumed message of an idle sub-agent (a `SendMessage` its last run did not
 * absorb) as a run boundary, or null: none; the root's queue is paused or the root deleted (the
 * message waits for the unpause, `wakeHeldTree`); or its author can no longer send to the
 * root (it waits for a later run). The caller already refused a stopped sub-agent (last run
 * `aborted`): a message that reached it while running and then stopped is parked, and the next
 * run its parent starts absorbs it. Called under the sub-agent's row lock.
 */
// org-filter: called under the sub-agent conversation row lock in orgId
async function pendingSubagentMessageIn(
  db: KernelSchemaDb,
  conversationId: string,
  consumed: number,
  rootId: string,
  orgId: string,
  finishingDirect: boolean,
): Promise<{ kind: "wake"; seq: number; triggerAccountId: string } | null> {
  const message = await db
    .selectFrom("conversation_events")
    .select(["seq", "payload"])
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "user_message")
    .where("seq", ">", String(consumed))
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!message) return null;
  const root = await db
    .selectFrom("conversations")
    .select(["queue_paused", "queue_pause_reason", "deleted_at"])
    .where("id", "=", rootId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!root || !isLive(root.deleted_at)) return null;
  if (root.queue_paused && !(finishingDirect && root.queue_pause_reason === "direct_disabled"))
    return null;
  const accountId = (message.payload as { authorAccountId: string }).authorAccountId;
  if (!(await authorCanSend(db, rootId, accountId))) return null;
  return { kind: "wake", seq: Number(message.seq), triggerAccountId: accountId };
}
