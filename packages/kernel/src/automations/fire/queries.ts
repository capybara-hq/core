import type { TriggerSubject } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { AUTOMATION_EVENT_HEAD, AUTOMATION_EVENT_TAIL } from "../../runtime/context/run-context.js";
import { servesDialIn } from "../../sandbox/providers.js";
import { pauseTaskIn } from "../pause.js";
import type {
  Automation,
  AutomationEventMarker,
  AutomationPauseReason,
  TaskRunSkipReason,
} from "../types.js";
import {
  type AutomationFirerHost,
  automationClientMessageId,
  LASTING,
  OVERLAP_SETTLE_MAX,
} from "./types.js";

/**
 * Conversation `conversationId` has no event yet (`last_seq` 0) and no queued message other
 * than task run `runId`'s own.
 */
// org-filter: the automation-fire / automation-settle job handler (worker only): the task run id is the
// kernel-written job payload, and every other id is read from that run's own task row
export async function noMessageYet(
  host: AutomationFirerHost,
  conversationId: string,
  runId: string,
): Promise<boolean> {
  const conv = await host.db
    .selectFrom("conversations")
    .select("last_seq")
    .where("id", "=", conversationId)
    .executeTakeFirst();
  if (conv === undefined || Number(conv.last_seq) !== 0) return false;
  const queued = await host.db
    .selectFrom("conversation_queue")
    .select("id")
    .where("conversation_id", "=", conversationId)
    .where("client_message_id", "!=", automationClientMessageId(runId))
    .limit(1)
    .executeTakeFirst();
  return queued === undefined;
}

/**
 * The live conversation `automation_conversations` maps a subject of the task to, or undefined:
 * no mapping, or its conversation is gone, deleted, no longer the owner's chat with the task's
 * agent, or not accessible.
 */
export async function subjectConversation(
  host: AutomationFirerHost,
  task: Automation,
  subject: Pick<TriggerSubject, "kind" | "id">,
): Promise<{ id: string; queuePaused: boolean } | undefined> {
  const conv = await host.db
    .selectFrom("automation_conversations as m")
    .innerJoin("conversations as c", "c.id", "m.conversation_id")
    .select(["c.id", "c.queue_paused"])
    .where("m.org_id", "=", task.orgId)
    .where("m.automation_id", "=", task.id)
    .where("m.subject_kind", "=", subject.kind)
    .where("m.subject_id", "=", subject.id)
    .where("c.org_id", "=", task.orgId)
    .where("c.account_id", "=", task.accountId)
    .where("c.agent_id", "=", task.agentId)
    .where("c.kind", "=", "chat")
    .where("c.deleted_at", "is", null)
    .executeTakeFirst();
  if (!conv) return undefined;
  if (!(await host.access.isAccessible(task.orgId, conv.id, task.accountId))) return undefined;
  return { id: conv.id, queuePaused: conv.queue_paused };
}

/**
 * An event run's marker (collaboration spec §4.6): the events its deliveries name, in the order
 * they were stored (the coalescer's order), each with its type, subject and summary; past
 * {@link AUTOMATION_EVENT_HEAD} + {@link AUTOMATION_EVENT_TAIL} events only the first and the
 * latest, the rest counted (`omittedEvents`; every delivery stays bound to the run); undefined
 * when it has none.
 */
export async function eventMarkerOf(
  host: AutomationFirerHost,
  task: Automation,
  runId: string,
  source: string,
): Promise<AutomationEventMarker | undefined> {
  const rows = await host.db
    .selectFrom("automation_event_deliveries as d")
    .innerJoin("trigger_events as e", "e.id", "d.event_id")
    .select(["e.id", "e.type", "e.subject", "e.summary"])
    .where("d.org_id", "=", task.orgId)
    .where("d.automation_id", "=", task.id)
    .where("d.automation_run_id", "=", runId)
    .orderBy("e.created_at")
    .orderBy("e.id")
    .execute();
  if (rows.length === 0) return undefined;
  const cap = AUTOMATION_EVENT_HEAD + AUTOMATION_EVENT_TAIL;
  const omitted = Math.max(0, rows.length - cap);
  const shown =
    omitted === 0
      ? rows
      : [...rows.slice(0, AUTOMATION_EVENT_HEAD), ...rows.slice(-AUTOMATION_EVENT_TAIL)];
  return {
    automationId: task.id,
    automationRunId: runId,
    automationName: task.name,
    source,
    ...(omitted > 0 && { omittedEvents: omitted }),
    events: shown.map((r) => ({
      id: r.id,
      type: r.type,
      subject: {
        kind: r.subject.kind,
        id: r.subject.id,
        title: r.subject.title,
        ...(r.subject.url !== undefined && { url: r.subject.url }),
      },
      summary: r.summary,
    })),
  };
}

/** Marks a pending run skipped (never fired) and pauses the task for a lasting reason. */
// org-filter: the automation-fire / automation-settle job handler (worker only): the task run id is the
// kernel-written job payload, and every other id is read from that run's own task row
export async function skipRunIn(
  host: AutomationFirerHost,
  db: KernelSchemaDb,
  runId: string,
  taskId: string,
  reason: TaskRunSkipReason,
): Promise<void> {
  const r = await db
    .updateTable("automation_runs")
    .set({ status: "skipped", skip_reason: reason, fired_at: null })
    .where("id", "=", runId)
    .where("status", "=", "pending")
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) === 0) return;
  if (LASTING.has(reason))
    await pauseTaskIn(db, host.outbox, taskId, reason as AutomationPauseReason, null);
  host.log.info("automation run skipped", { taskId, taskRunId: runId, reason });
}

/** Another run of the task is still in flight (stale ones are settled on the way). */
export async function overlaps(
  host: AutomationFirerHost,
  taskId: string,
  runId: string,
): Promise<boolean> {
  for (let i = 0; i < OVERLAP_SETTLE_MAX; i++) {
    const prev = await host.store.latestNonTerminalRun(host.db, taskId, runId);
    if (prev === null) return false;
    if (await host.tracker.inFlightIn(prev)) return true;
  }
  return true;
}

/** The creator is an active account and still a member of the org. */
export async function creatorActive(
  host: AutomationFirerHost,
  orgId: string,
  accountId: string,
): Promise<boolean> {
  const row = await host.db
    .selectFrom("memberships as m")
    .innerJoin("accounts as a", "a.id", "m.account_id")
    .select("a.status")
    .where("m.org_id", "=", orgId)
    .where("m.account_id", "=", accountId)
    .executeTakeFirst();
  return row?.status === "active";
}

/** The target conversation, live, the creator's chat with the task's agent and accessible. */
export async function targetConversation(
  host: AutomationFirerHost,
  task: Automation,
): Promise<{ id: string; queuePaused: boolean } | undefined> {
  if (task.conversationId === null) return undefined;
  const conv = await host.db
    .selectFrom("conversations")
    .select(["id", "queue_paused"])
    .where("id", "=", task.conversationId)
    .where("org_id", "=", task.orgId)
    .where("account_id", "=", task.accountId)
    .where("agent_id", "=", task.agentId)
    .where("kind", "=", "chat")
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!conv) return undefined;
  if (!(await host.access.isAccessible(task.orgId, conv.id, task.accountId))) return undefined;
  return { id: conv.id, queuePaused: conv.queue_paused };
}

// org-filter: the automation-fire / automation-settle job handler (worker only): the task run id is the
// kernel-written job payload, and every other id is read from that run's own task row
export async function queuePaused(
  host: AutomationFirerHost,
  conversationId: string,
): Promise<boolean> {
  const row = await host.db
    .selectFrom("conversations")
    .select("queue_paused")
    .where("id", "=", conversationId)
    .executeTakeFirst();
  return row?.queue_paused === true;
}

/**
 * The DM thread key of the creator in `chatId` (the key inbound uses, `dm:<externalId>`), from
 * their external ids on the connection's identity source (`<plugin>:<tenant>`): the id whose
 * thread row in this chat is the newest (archived rows count); when none has a row there, the
 * smallest id (deterministic). Without an identity (no tenant yet), the key of their newest DM
 * thread row in the chat. Undefined when neither exists.
 */
export async function dmThreadKey(
  host: AutomationFirerHost,
  conn: { id: string; plugin: string; tenantId: string | null },
  chatId: string,
  accountId: string,
): Promise<string | undefined> {
  const rows = await host.db
    .selectFrom("channel_threads")
    .select("thread_key")
    .where("connection_id", "=", conn.id)
    .where("chat_id", "=", chatId)
    .where("account_id", "=", accountId)
    .where("thread_key", "like", "dm:%")
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .execute();
  const used = rows.map((r) => r.thread_key);
  if (conn.tenantId !== null) {
    const ids = await host.db
      .selectFrom("identities")
      .select("external_id")
      .where("source", "=", `${conn.plugin}:${conn.tenantId}`)
      .where("account_id", "=", accountId)
      .orderBy("external_id")
      .execute();
    const keys = ids.map((r) => `dm:${r.external_id}`);
    // several ids on the source: the one with the newest thread row in this chat
    const inChat = used.find((key) => keys.includes(key));
    if (inChat !== undefined) return inChat;
    if (keys[0] !== undefined) return keys[0];
  }
  return used[0];
}

/**
 * The creator has written in the group (spec §8: a group thread row of theirs exists there,
 * archived ones included), so a run may post there on their behalf.
 */
export async function inGroup(
  host: AutomationFirerHost,
  connectionId: string,
  chatId: string,
  accountId: string,
): Promise<boolean> {
  const row = await host.db
    .selectFrom("channel_threads")
    .select("id")
    .where("connection_id", "=", connectionId)
    .where("chat_id", "=", chatId)
    .where("account_id", "=", accountId)
    .where("thread_key", "not like", "dm:%")
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * The device is gone, or its provider serves it over the dial-in channel and its machine is not
 * connected now (`DialInRelay.online`). A provider not loaded here is not asked: the run's own
 * sandbox use refuses it (`device.unavailable`).
 */
export async function deviceOffline(
  host: AutomationFirerHost,
  orgId: string,
  deviceId: string,
): Promise<boolean> {
  const row = await host.db
    .selectFrom("devices")
    .select(["provider", "deleted_at"])
    .where("id", "=", deviceId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!row || row.deleted_at !== null) return true;
  const p = host.providers.forDevice(row.provider);
  if (p === undefined || !servesDialIn(p)) return false;
  return !(await host.relay.online(deviceId));
}
