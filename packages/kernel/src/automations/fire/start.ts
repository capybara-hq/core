import type { ChannelTarget } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { findOrBindThread } from "../../channels/threads.js";
import type { InternalMessageOptions } from "../../conversations/conversations.service.js";
import { channelSource } from "../../conversations/source.js";
import { lockTaskRow } from "../run-tracker.js";
import type { Automation, ScheduleMarker } from "../types.js";
import { noMessageYet, queuePaused, skipRunIn, subjectConversation } from "./queries.js";
import { type AutomationFirerHost, localTimeOf, type StartPlan } from "./types.js";

/** The marker a run's message carries: the event marker, or the schedule marker and zone. */
export function markerOf(plan: StartPlan): InternalMessageOptions {
  const { task, run } = plan;
  if (plan.event !== undefined) return { automationEvent: plan.event };
  const trigger = task.trigger;
  if (trigger.kind === "event" || run.scheduledFor === null) {
    throw new Error(`automation run ${run.id}: a time run without a tick`);
  }
  const marker: ScheduleMarker = {
    taskId: task.id,
    taskRunId: run.id,
    scheduledFor: run.scheduledFor.toISOString(),
    trial: run.trial,
    taskName: task.name,
    localTime: localTimeOf(run.scheduledFor, trigger.timeZone),
  };
  return { schedule: marker, timeZoneOverride: trigger.timeZone };
}

export async function startNewConversation(
  host: AutomationFirerHost,
  task: Automation,
  runId: string,
  internal: InternalMessageOptions,
): Promise<void> {
  // model and effort are a new-conversation or subject task's only (spec §4, collaboration
  // §4.5): a conversation or chat task runs with that conversation's selection, never
  // switching it for a person
  const pick = {
    ...(task.model !== null && { model: task.model }),
    ...(task.effort !== null && { effort: task.effort }),
  };
  const out = await host.conversations.createWithMessage(
    task.orgId,
    task.accountId,
    task.agentId,
    { text: task.prompt, clientMessageId: runId, ...pick },
    {
      ...(task.deviceId && { deviceId: task.deviceId }),
      ...(task.noComputer && { devicePolicy: "none" as const }),
    },
    { ...internal, source: "web" },
  );
  // a retried start found the conversation made before: `createWithMessage` already asked
  // for its run (and the first start's message owes the ensure-run backstop)
  await host.setConversation(runId, out.conversation.id);
}

export async function resolveQueuedTarget(
  host: AutomationFirerHost,
  plan: Exclude<StartPlan, { mode: "new" }>,
): Promise<{
  conversationId: string;
  pick: { model?: NonNullable<Automation["model"]>; effort?: string };
} | null> {
  if (plan.mode === "chat" || plan.mode === "group") {
    const bound = plan.mode === "chat" ? await host.bindChat(plan) : await host.openGroup(plan);
    return bound === null ? null : { conversationId: bound, pick: {} };
  }
  if (plan.mode === "subject") {
    const bound = await host.bindSubject(plan);
    if (bound === null) return null;
    // a subject conversation with no message yet takes the task's model and effort with its
    // first message, as a new-conversation task's does; a later run switches nothing
    const pick = bound.fresh
      ? {
          ...(plan.task.model !== null && { model: plan.task.model }),
          ...(plan.task.effort !== null && { effort: plan.task.effort }),
        }
      : {};
    return { conversationId: bound.conversationId, pick };
  }
  return { conversationId: plan.conversationId, pick: {} };
}

/**
 * The DM's live conversation, or a new one bound to it (`findOrBindThread`), in one transaction:
 * a conversation it creates is the task's (`conversations.automation_id`). Null when the
 * live conversation's queue is paused (the run is skipped, `queue_paused`).
 */
// org-filter: the automation-fire / automation-settle job handler (worker only): the task run id is the
// kernel-written job payload, and every other id is read from that run's own task row
export async function bindChatIn(
  host: AutomationFirerHost,
  plan: Extract<StartPlan, { mode: "chat" }>,
): Promise<string | null> {
  const { task, run } = plan;
  const db = host.db;
  // the one lock order: task row, then the task run
  await lockTaskRow(db, task.id);
  const locked = await db
    .selectFrom("automation_runs")
    .select("status")
    .where("id", "=", run.id)
    .forUpdate()
    .executeTakeFirst();
  if (locked?.status !== "pending") return null;
  const { conversationId, created } = await findOrBindThread(
    db,
    plan.thread,
    plan.target,
    async () => {
      const conv = await host.conversations.create(
        task.orgId,
        task.accountId,
        task.agentId,
        // a chat task takes no device (new mode only): an IM conversation's default
        { im: true },
        { source: channelSource(plan.target.chatType) },
      );
      await db
        .updateTable("conversations")
        .set({ automation_id: task.id })
        .where("id", "=", conv.id)
        .where("org_id", "=", task.orgId)
        .execute();
      return conv.id;
    },
  );
  if (!created && (await queuePaused(host, conversationId))) {
    await skipRunIn(host, db, run.id, task.id, "queue_paused");
    return null;
  }
  await host.store.updateRun(db, run.id, { conversationId });
  return conversationId;
}

/**
 * A group run's conversation (spec §8): a new one per run, the task's
 * (`conversations.automation_id`), whose delivery goes to the group with its thread still to
 * bind (`channel_deliveries.pending_thread_account_id` = the creator): outbound binds it at the
 * run's first post, thread key = that message's id, so replies in that thread continue the
 * conversation. One transaction; a retried start reuses the conversation it made before.
 */
// org-filter: the automation-fire / automation-settle job handler (worker only): the task run id is the
// kernel-written job payload, and every other id is read from that run's own task row
export async function openGroupIn(
  host: AutomationFirerHost,
  plan: Extract<StartPlan, { mode: "group" }>,
): Promise<string | null> {
  const { task, run } = plan;
  const db = host.db;
  // the one lock order: task row, then the task run
  await lockTaskRow(db, task.id);
  const locked = await db
    .selectFrom("automation_runs")
    .select(["status", "conversation_id"])
    .where("id", "=", run.id)
    .forUpdate()
    .executeTakeFirst();
  if (locked?.status !== "pending") return null;
  if (locked.conversation_id !== null) return locked.conversation_id;
  const target: ChannelTarget = { chatId: plan.chatId, chatType: "group" };
  const conv = await host.conversations.create(
    task.orgId,
    task.accountId,
    task.agentId,
    // a chat task takes no device (new mode only): an IM conversation's default
    { im: true },
    // stored now: the thread to derive it from binds only at the run's first post
    { source: channelSource(target.chatType) },
  );
  await db
    .updateTable("conversations")
    .set({ automation_id: task.id })
    .where("id", "=", conv.id)
    .where("org_id", "=", task.orgId)
    .execute();
  await db
    .insertInto("channel_deliveries")
    .values({
      conversation_id: conv.id,
      connection_id: plan.connectionId,
      target: JSON.stringify(target),
      last_seq: 0,
      pending_thread_account_id: task.accountId,
    })
    .execute();
  await host.store.updateRun(db, run.id, { conversationId: conv.id });
  return conv.id;
}

/**
 * A subject run's conversation (collaboration spec §4.5), in one transaction under the task row
 * lock (so two runs of one subject never create two): the conversation `automation_conversations`
 * maps the subject to, when it is still live, the owner's chat with the task's agent and
 * accessible; else a new one, the task's (`conversations.automation_id`) with
 * `conversations.subject` set, whose mapping replaces the stale one (the mapping has no foreign
 * key: a deleted conversation leaves it behind). Null when the run is no longer pending or the
 * mapped conversation's queue is paused (the run is skipped, `queue_paused`). A retried start
 * reuses the conversation the run already recorded. `fresh`: the conversation has no message
 * yet, logged or queued by another run (just created, or created by a start that stopped
 * before its message), so this run's message carries the task's model and effort.
 */
// org-filter: the automation-fire / automation-settle job handler (worker only): the task run id is the
// kernel-written job payload, and every other id is read from that run's own task row
export async function bindSubjectIn(
  host: AutomationFirerHost,
  plan: Extract<StartPlan, { mode: "subject" }>,
): Promise<{ conversationId: string; fresh: boolean } | null> {
  const { task, run, subject } = plan;
  const db = host.db;
  // the one lock order: task row, then the task run
  await lockTaskRow(db, task.id);
  const locked = await db
    .selectFrom("automation_runs")
    .select(["status", "conversation_id"])
    .where("id", "=", run.id)
    .forUpdate()
    .executeTakeFirst();
  if (locked?.status !== "pending") return null;
  if (locked.conversation_id !== null) {
    const id = locked.conversation_id;
    return { conversationId: id, fresh: await noMessageYet(host, id, run.id) };
  }
  const mapped = await subjectConversation(host, task, subject);
  if (mapped !== undefined) {
    if (mapped.queuePaused) {
      await skipRunIn(host, db, run.id, task.id, "queue_paused");
      return null;
    }
    await host.store.updateRun(db, run.id, { conversationId: mapped.id });
    return { conversationId: mapped.id, fresh: await noMessageYet(host, mapped.id, run.id) };
  }
  const trigger = task.trigger;
  if (trigger.kind !== "event")
    throw new Error(`automation ${task.id}: subject mode without events`);
  const conv = await host.conversations.create(
    task.orgId,
    task.accountId,
    task.agentId,
    task.noComputer ? { devicePolicy: "none" } : {},
    {
      source: "web",
      subject: {
        source: trigger.source,
        kind: subject.kind,
        id: subject.id,
        title: subject.title,
      },
    },
  );
  await db
    .updateTable("conversations")
    .set({ automation_id: task.id })
    .where("id", "=", conv.id)
    .where("org_id", "=", task.orgId)
    .execute();
  await db
    .insertInto("automation_conversations")
    .values({
      org_id: task.orgId,
      automation_id: task.id,
      subject_kind: subject.kind,
      subject_id: subject.id,
      conversation_id: conv.id,
    })
    .onConflict((oc) =>
      oc
        .columns(["automation_id", "subject_kind", "subject_id"])
        .doUpdateSet({ conversation_id: conv.id, created_at: sql`now()` }),
    )
    .execute();
  await host.store.updateRun(db, run.id, { conversationId: conv.id });
  return { conversationId: conv.id, fresh: true };
}
