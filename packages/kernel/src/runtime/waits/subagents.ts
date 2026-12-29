import type { Logger } from "@capybara-hq/plugin-sdk";
import type { BackgroundTaskStopper } from "../../background/stop.js";
import type { EventLog } from "../../conversations/event-log.js";
import { conversationTree } from "../../conversations/tree.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { RunAbort, RunAbortDetail } from "../abort.js";
import { TERMINAL_STATUSES } from "../run-jobs.js";
import { ACTIVE_RUN_STATUSES, type RunQueue } from "../run-queue.js";
import { childResult, deliveryRowOfChildRun, finishedEvent } from "../subagents/child.js";
import type { SubagentDeliveries } from "../subagents/deliveries.js";

export interface ChildFinishedDeps {
  eventLog: EventLog;
  log: Pick<Logger, "warn">;
  background: Pick<BackgroundTaskStopper, "stopSubagentTasks">;
  deliveries: Pick<SubagentDeliveries, "childFinished">;
  resume: (runId: string, waitId: string) => Promise<boolean>;
}

export interface StopRunDeps {
  abortWaiting: (
    conversationId: string,
    runId: string,
    byAccountId: string | null,
    detail?: RunAbortDetail,
  ) => Promise<boolean>;
  runQueue: Pick<RunQueue, "abortIfOrphaned">;
  childFinished: (childRunId: string) => Promise<boolean>;
  abort: Pick<RunAbort, "request">;
}

export interface StopTreeDeps {
  log: Pick<Logger, "error">;
  background: Pick<BackgroundTaskStopper, "stopSubagentTasks">;
  stopRun: (
    conv: string,
    runId: string,
    status: string,
    byAccountId: string | null,
    detail?: RunAbortDetail,
  ) => Promise<boolean>;
}

/**
 * Handles a child run's terminal state: delivers background children to their parent, or appends
 * `subagent_finished` and resumes the parent for fork children, and stops child background tasks
 * according to the child kind and terminal status.
 */
export async function handleChildFinished(
  db: KernelSchemaDb,
  deps: ChildFinishedDeps,
  childRunId: string,
): Promise<boolean> {
  const row = await deliveryRowOfChildRun(db, childRunId);
  if (!row) return false;
  const run = await db
    .selectFrom("runs")
    .select("status")
    .where("id", "=", childRunId)
    .executeTakeFirst();
  if (!run || !TERMINAL_STATUSES.has(run.status)) return false;
  if (row.forSkill !== true) {
    try {
      return await deps.deliveries.childFinished(childRunId);
    } finally {
      // a background child that ended on its own keeps its tasks: their finish wakes it (agent
      // map spec §5.3); a stopped one's tasks all stop with it, also those an earlier run of it
      // started, so none of them wakes it. Once a later run of it exists (a `SendMessage`
      // started it again before this late call), only the stopped run's own tasks stop: the
      // others may be the new run's. Never throws.
      if (run.status === "aborted") {
        const later = await hasLaterRun(db, row.childConversationId, childRunId);
        await deps.background.stopSubagentTasks(
          row.childConversationId,
          later ? childRunId : undefined,
        );
      }
    }
  }
  try {
    const r = await childResult(deps.eventLog, row);
    if (!r) {
      deps.log.warn("sub-agent run is terminal without a terminal event", { childRunId });
      return false;
    }
    await deps.eventLog.append(row.parentConversationId, [finishedEvent(row, r.finished)]);
    await deps.resume(row.parentRunId, childRunId);
    return false;
  } finally {
    // a fork child, whichever way its run ended (its worker, a stop while waiting, an orphan
    // repair): nobody reads or stops the background tasks that run started through its model
    // any more (background Bash spec §4.3); a background child's are handled above. Never throws.
    await deps.background.stopSubagentTasks(row.childConversationId, childRunId);
  }
}

/**
 * Whether the conversation has an active run other than `runId`, or one created after it (a
 * sub-agent started again after `runId` ended).
 */
async function hasLaterRun(
  db: KernelSchemaDb,
  conversationId: string,
  runId: string,
): Promise<boolean> {
  const hit = await db
    .selectFrom("runs as r")
    .select("r.id")
    .where("r.conversation_id", "=", conversationId)
    .where("r.id", "<>", runId)
    .where((eb) =>
      eb.or([
        eb("r.status", "in", ACTIVE_RUN_STATUSES),
        eb(
          "r.created_at",
          ">",
          eb.selectFrom("runs as o").select("o.created_at").where("o.id", "=", runId),
        ),
      ]),
    )
    .limit(1)
    .executeTakeFirst();
  return hit !== undefined;
}

/** Stops the active fork invocation children of `parentRunId` (optionally filtered by `step`). */
export async function stopForkChildren(
  db: KernelSchemaDb,
  stopRun: StopTreeDeps["stopRun"],
  parentRunId: string,
  byAccountId: string | null,
  opts: { step?: number; detail?: RunAbortDetail } = {},
): Promise<number> {
  let q = db
    .selectFrom("subagent_dispatches as sd")
    .innerJoin("runs as cr", "cr.id", "sd.child_run_id")
    .select(["sd.child_conversation_id", "sd.child_run_id", "cr.status"])
    .where("sd.parent_run_id", "=", parentRunId)
    .where("sd.for_skill", "=", true)
    .where("cr.status", "in", ACTIVE_RUN_STATUSES);
  if (opts.step !== undefined) q = q.where("sd.step", "=", opts.step);
  const children = await q.execute();
  for (const c of children) {
    await stopRun(c.child_conversation_id, c.child_run_id, c.status, byAccountId, opts.detail);
  }
  return children.length;
}

/** Stops active runs in `conversationId`'s subtree, shallowest first, and sweeps background tasks. */
export async function stopConversationTree(
  db: KernelSchemaDb,
  deps: StopTreeDeps,
  conversationId: string,
  byAccountId: string | null,
  opts: { includeSelf?: boolean; windowsUpTo?: string } = {},
): Promise<number> {
  const tree = await conversationTree(db, conversationId);
  const ids = tree.filter((c) => opts.includeSelf !== false || c.level > 0).map((c) => c.id);
  if (ids.length === 0) return 0;
  const level = new Map(tree.map((c) => [c.id, c.level]));
  let q = db
    .selectFrom("runs")
    .select(["id", "conversation_id", "status"])
    .where("conversation_id", "in", ids)
    .where("status", "in", ACTIVE_RUN_STATUSES);
  const upTo = opts.windowsUpTo;
  if (upTo !== undefined) {
    // a window is opened by a root run without a budget run of its own (`budgetWindowOf`)
    q = q.where("budget_run_id", "in", (eb) =>
      eb
        .selectFrom("runs as w")
        .select("w.id")
        .where("w.conversation_id", "=", conversationId)
        .where("w.budget_run_id", "is", null)
        .where("w.created_at", "<=", (eb2) =>
          eb2.selectFrom("runs as s").select("s.created_at").where("s.id", "=", upTo),
        ),
    );
  }
  const runs = (await q.execute()).sort(
    (a, b) => (level.get(a.conversation_id) ?? 0) - (level.get(b.conversation_id) ?? 0),
  );
  for (const r of runs) {
    try {
      // a stopped wait's card updates are owed by its transaction's appends (outbox spec §8.1)
      await deps.stopRun(r.conversation_id, r.id, r.status, byAccountId);
    } catch (err) {
      deps.log.error("cannot stop a sub-agent run of the tree", { runId: r.id, err });
    }
  }
  // every running background task of the covered sub-agents stops with them, idle ones too
  // (their finish would wake the idle agent, whose delivery would restart the stopped branch):
  // all of each conversation's tasks, as a stopped child's run end does (`childFinished`), with
  // which this is idempotent (only running tasks are stopped; `stoppedBy: "subagent_end"`
  // never wakes). A root conversation is skipped (`stopSubagentTasks`); never throws.
  if (upTo === undefined) {
    await Promise.all(ids.map((id) => deps.background.stopSubagentTasks(id)));
  }
  return runs.length;
}

/** Stops descendants of a run that a person stopped (after its terminal commit). */
export async function stopDescendantsOfStoppedRun(
  db: KernelSchemaDb,
  stopTree: (
    conversationId: string,
    byAccountId: string | null,
    opts?: { includeSelf?: boolean; windowsUpTo?: string },
  ) => Promise<number>,
  runId: string,
): Promise<number> {
  const ev = await db
    .selectFrom("runs as r")
    .innerJoin("conversation_events as e", (j) =>
      j.onRef("e.conversation_id", "=", "r.conversation_id").onRef("e.run_id", "=", "r.id"),
    )
    .innerJoin("conversations as c", "c.id", "r.conversation_id")
    .select(["r.conversation_id", "c.kind", "e.payload"])
    .where("r.id", "=", runId)
    .where("c.kind", "in", ["chat", "subagent"])
    .where("r.status", "=", "aborted")
    .where("e.type", "=", "run_aborted")
    .executeTakeFirst();
  const p = ev?.payload as { byAccountId?: string | null; detail?: string } | undefined;
  if (!ev || typeof p?.byAccountId !== "string" || p.detail !== undefined) return 0;
  return stopTree(ev.conversation_id, p.byAccountId, {
    includeSelf: false,
    ...(ev.kind === "chat" && { windowsUpTo: runId }),
  });
}

/**
 * Stops one active sub-agent run: a `waiting` one through `abortWaiting`, a `queued` / `running`
 * one that no worker holds directly (`RunQueue.abortIfOrphaned`, then reported through
 * `childFinished`), any other through `RunAbort.request`, after which a run found `waiting` is
 * stopped through `abortWaiting` too. True when it was stopped while waiting.
 */
export async function stopActiveRun(
  db: KernelSchemaDb,
  deps: StopRunDeps,
  conv: string,
  runId: string,
  status: string,
  byAccountId: string | null,
  detail?: RunAbortDetail,
): Promise<boolean> {
  // abortWaiting reports the stopped child to the parent itself (childFinished)
  if (status === "waiting" && (await deps.abortWaiting(conv, runId, byAccountId, detail))) {
    return true;
  }
  if (await deps.runQueue.abortIfOrphaned(conv, runId, byAccountId, detail)) {
    await deps.childFinished(runId);
    return false;
  }
  await deps.abort.request(runId, byAccountId, { detail });
  // the suspend handshake (see suspend): a run that became `waiting` after the read above may
  // have checked the marker before it was set, so check `waiting` again after setting it
  // (review M1)
  const now = await db
    .selectFrom("runs")
    .select("status")
    .where("id", "=", runId)
    .executeTakeFirst();
  return now?.status === "waiting" && (await deps.abortWaiting(conv, runId, byAccountId, detail));
}
