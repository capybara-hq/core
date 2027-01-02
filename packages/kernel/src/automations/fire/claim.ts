import { findThread, type ThreadKey } from "../../channels/threads.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { computerFreeTarget } from "../computer-policy.js";
import { type EffectiveAutomationSettings, readAutomationSettings } from "../effective-settings.js";
import {
  AUTOMATION_LATE_FIRE_SLACK_MS,
  AUTOMATION_SETTLE_AFTER_MS,
  AUTOMATION_SETTLE_LONG_CHECKS,
  AUTOMATION_SETTLE_RECHECK_MS,
  type AutomationSettleJobData,
  oweAutomationSettle,
} from "../job-ids.js";
import { lockTaskRow } from "../run-tracker.js";
import type { Automation, AutomationEventMarker, TaskRun, TaskRunSkipReason } from "../types.js";
import {
  creatorActive,
  dmThreadKey,
  eventMarkerOf,
  inGroup,
  overlaps,
  queuePaused,
  skipRunIn,
  subjectConversation,
  targetConversation,
} from "./queries.js";
import { type AutomationFirerHost, type ClaimResult, HOUR_MS, type StartPlan } from "./types.js";

/** Transactional body of the `automation-settle` job. */
export async function settleRunInOrg(
  host: AutomationFirerHost,
  data: AutomationSettleJobData,
): Promise<void> {
  const { taskRunId } = data;
  if ("unfired" in data) {
    await settleUnfiredIn(host, taskRunId);
    return;
  }
  const run = await host.store.updateRun(host.db, taskRunId, {});
  if (run?.status !== "pending" || run.firedAt === null) return;
  // inFlightIn takes the task row before the run (the one lock order)
  if (!(await host.tracker.inFlightIn(run))) return;
  const now = await host.store.updateRun(host.db, taskRunId, {});
  if (now?.status !== "pending" || now.firedAt === null) return;
  const next = data.check + 1;
  if (next === AUTOMATION_SETTLE_LONG_CHECKS) {
    host.log.warn("automation run still in flight a week after its claim", {
      taskId: run.taskId,
      taskRunId,
    });
  }
  await oweAutomationSettle(host.outbox, taskRunId, run.orgId, next, AUTOMATION_SETTLE_RECHECK_MS);
}

/** The unfired check, task row first (the one lock order). */
// org-filter: the automation-fire / automation-settle job handler (worker only): the task run id is the
// kernel-written job payload, and every other id is read from that run's own task row
async function settleUnfiredIn(host: AutomationFirerHost, taskRunId: string): Promise<void> {
  const db = host.db;
  const owner = await db
    .selectFrom("automation_runs")
    .select("automation_id")
    .where("id", "=", taskRunId)
    .executeTakeFirst();
  if (!owner) return;
  await lockTaskRow(db, owner.automation_id);
  const run = await db
    .selectFrom("automation_runs")
    .select(["status", "fired_at", "manual"])
    .where("id", "=", taskRunId)
    .forUpdate()
    .executeTakeFirst();
  if (run?.status !== "pending" || run.fired_at !== null) return;
  await skipRunIn(host, db, taskRunId, owner.automation_id, run.manual ? "removed" : "missed");
}

/** Step 1: a skip, the plan, or null when there is nothing to fire. */
// org-filter: the automation-fire / automation-settle job handler (worker only): the task run id is the
// kernel-written job payload, and every other id is read from that run's own task row
export async function claimRunIn(
  host: AutomationFirerHost,
  taskRunId: string,
  orgId: string,
  isDeviceOffline: boolean,
): Promise<ClaimResult> {
  const db = host.db;
  // the org row first, as every task write does (AutomationsService): no lock cycle
  if ((await host.orgLock.tryLock(orgId)) === undefined) return null;
  const owner = await db
    .selectFrom("automation_runs")
    .select("automation_id")
    .where("id", "=", taskRunId)
    .executeTakeFirst();
  if (!owner) return null;
  // lock order org -> task row -> task runs, as the run tracker and the service take them
  await lockTaskRow(db, owner.automation_id);
  const row = await db
    .selectFrom("automation_runs")
    .select(["id", "no_computer"])
    .where("id", "=", taskRunId)
    .forUpdate()
    .executeTakeFirst();
  const run = row ? await host.store.updateRun(db, taskRunId, {}) : null;
  if (run?.status !== "pending") return null;
  const task = await host.store.getTask(db, orgId, run.taskId);
  if (!task) {
    await host.store.updateRun(db, run.id, {
      status: "skipped",
      skipReason: "task_deleted",
      firedAt: null,
    });
    return null;
  }
  const resumed = run.firedAt !== null;
  const skip = async (reason: TaskRunSkipReason): Promise<ClaimResult> => {
    await skipRunIn(host, db, run.id, task.id, reason);
    return { skip: reason };
  };

  if (
    (row?.no_computer || task.noComputer) &&
    !(await computerFreeTarget(db, orgId, task.accountId, task))
  )
    return skip("unsupported_target");
  // paused after the scan recorded the tick: only a person's "run now" still runs
  if (!resumed && !run.manual && task.status === "paused") return skip("task_paused");
  const settings = await readAutomationSettings(db, host.config, orgId);
  if (!resumed) {
    const preSkip = await checkPreconditions(host, orgId, task, run, settings);
    if (preSkip !== undefined) return skip(preSkip);
  }

  let event: AutomationEventMarker | undefined;
  if (task.trigger.kind === "event") {
    event = await eventMarkerOf(host, task, run.id, task.trigger.source);
    if (event === undefined) {
      // the coalescer links a run's deliveries in the transaction that inserts it
      host.log.warn("event automation run has no events", { taskId: task.id, taskRunId: run.id });
      await host.tracker.failStartIn(run.id, "The run's events are gone");
      return null;
    }
  }

  const resolved = await resolveStartPlan(host, db, orgId, task, run, event);
  if ("skip" in resolved) return skip(resolved.skip);
  const plan = event === undefined ? resolved.plan : { ...resolved.plan, event };
  if (resumed) return { plan };

  const postSkip = await checkPostconditions(
    host,
    db,
    orgId,
    task,
    run,
    settings,
    event,
    isDeviceOffline,
    resolved.queuePausedOn,
  );
  if (postSkip !== undefined) return skip(postSkip);

  const claimed = await host.store.updateRun(db, run.id, {
    firedAt: new Date(),
    ...(plan.mode === "conversation" && { conversationId: plan.conversationId }),
  });
  // a start that fails for good leaves the run claimed: its settle check releases or ends it
  await oweAutomationSettle(host.outbox, run.id, orgId, 0, AUTOMATION_SETTLE_AFTER_MS);
  return { plan: { ...plan, run: claimed ?? run } };
}

async function checkPreconditions(
  host: AutomationFirerHost,
  orgId: string,
  task: Automation,
  run: TaskRun,
  settings: EffectiveAutomationSettings,
): Promise<TaskRunSkipReason | undefined> {
  // a tick whose fire comes this late (workers down for long) is missed, as the scan records a
  // tick it finds outside the window; a person's "run now" still runs
  const lateAfter = settings.catchUpWindowMinutes * 60_000 + AUTOMATION_LATE_FIRE_SLACK_MS;
  // an event run has no tick and is never missed (collaboration spec §4.1)
  if (
    !run.manual &&
    run.scheduledFor !== null &&
    Date.now() - run.scheduledFor.getTime() > lateAfter
  ) {
    return "missed";
  }
  if (!settings.enabled) return "org_disabled";
  if (!(await creatorActive(host, orgId, task.accountId))) return "creator_inactive";
  try {
    await host.agents.get(orgId, task.agentId, task.accountId);
  } catch (e) {
    if (e instanceof ApiError && e.code === "agent.not_found") return "agent_gone";
    throw e;
  }
  return undefined;
}

type PlanResolution = { skip: TaskRunSkipReason } | { plan: StartPlan; queuePausedOn?: string };

async function resolveStartPlan(
  host: AutomationFirerHost,
  db: KernelSchemaDb,
  orgId: string,
  task: Automation,
  run: TaskRun,
  event: AutomationEventMarker | undefined,
): Promise<PlanResolution> {
  if (task.mode === "subject") {
    const first = event?.events[0];
    if (first === undefined) return { skip: "unsupported_target" };
    const mapped = await subjectConversation(host, task, first.subject);
    return {
      plan: { mode: "subject", task, run, subject: first.subject },
      ...(mapped?.queuePaused && { queuePausedOn: mapped.id }),
    };
  }
  if (task.mode === "conversation") {
    const conv = await targetConversation(host, task);
    if (conv === undefined) return { skip: "conversation_gone" };
    return {
      plan: { mode: "conversation", task, run, conversationId: conv.id },
      ...(conv.queuePaused && { queuePausedOn: conv.id }),
    };
  }
  if (task.mode === "chat") {
    return resolveChatPlan(host, db, orgId, task, run);
  }
  return { plan: { mode: "new", task, run } };
}

async function resolveChatPlan(
  host: AutomationFirerHost,
  db: KernelSchemaDb,
  orgId: string,
  task: Automation,
  run: TaskRun,
): Promise<PlanResolution> {
  const chat = task.chat;
  const conn = chat === null ? undefined : await host.connections.row(chat.connectionId);
  if (
    chat === null ||
    !conn ||
    conn.orgId !== orgId ||
    conn.status !== "active" ||
    conn.agentId !== task.agentId
  ) {
    return { skip: "target_gone" };
  }
  // The org disabled the extension or the platform paused the channel provider. The task
  // stays active and can fire again when the provider is available.
  if (!conn.pluginEnabled) return { skip: "plugin_disabled" };
  if (chat.chatType === "group") {
    // a group has no current conversation: each run starts its own thread at its first post
    // (spec §8), which needs a channel with threads; the creator must have written there
    if (!host.connections.channel(conn.plugin).features.threads) {
      return { skip: "unsupported_target" };
    }
    if (!(await inGroup(host, chat.connectionId, chat.chatId, task.accountId))) {
      return { skip: "target_gone" };
    }
    return {
      plan: { mode: "group", task, run, connectionId: chat.connectionId, chatId: chat.chatId },
    };
  }
  const threadKey = await dmThreadKey(host, conn, chat.chatId, task.accountId);
  if (threadKey === undefined) return { skip: "target_gone" };
  const thread: ThreadKey = {
    connectionId: chat.connectionId,
    chatId: chat.chatId,
    threadKey,
    accountId: task.accountId,
  };
  const live = await findThread(db, thread);
  const pausedOn = live !== undefined && (await queuePaused(host, live)) ? live : undefined;
  return {
    plan: { mode: "chat", task, run, thread, target: { chatId: chat.chatId, chatType: "dm" } },
    ...(pausedOn !== undefined && { queuePausedOn: pausedOn }),
  };
}

async function checkPostconditions(
  host: AutomationFirerHost,
  db: KernelSchemaDb,
  orgId: string,
  task: Automation,
  run: TaskRun,
  settings: EffectiveAutomationSettings,
  event: AutomationEventMarker | undefined,
  isDeviceOffline: boolean,
  queuePausedOn: string | undefined,
): Promise<TaskRunSkipReason | undefined> {
  // an event run never waits for another run of its automation (collaboration spec §4.7): its
  // events would be lost; `new` gives each run its own conversation, and `conversation` and
  // `subject` queue it into the conversation, whose queue serializes the runs
  if (event === undefined && (await overlaps(host, task.id, run.id))) return "overlap";
  // the owner's runs across their automations (collaboration spec §4.7: per person)
  const fired = await host.store.countFiredSince(
    db,
    orgId,
    task.accountId,
    new Date(Date.now() - HOUR_MS),
  );
  if (fired >= settings.maxRunsPerHour) return "rate_limited";
  if (isDeviceOffline) return "device_offline";
  if (queuePausedOn !== undefined) return "queue_paused";
  return undefined;
}
