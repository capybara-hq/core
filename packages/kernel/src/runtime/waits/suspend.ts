import type { Logger } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { agentIdOf } from "../../conversations/conversation-agent.js";
import type { EventLog } from "../../conversations/event-log.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { oweRunLifecycleFor } from "../../extensions/run-lifecycle-owe.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { OrgRole } from "../../orgs/roles.js";
import { subagentWaitingIdemKey, type WaitingFor } from "../loop.js";
import { MAINTENANCE_QUEUE_NAME } from "../maintenance-queue.js";
import { ACTIVE_RUN_STATUSES } from "../run-queue.js";
import { rootSurfaceOf } from "../subagents/child.js";
import {
  type Approver,
  WAIT_TIMEOUT_JOB,
  type WaitTimeoutData,
  waitTimeoutJobId,
} from "./types.js";

/**
 * `suspend`'s transaction body: the conditional `running → waiting` and the wait's timeout job
 * owed with it ({@link oweWaitTimeout}). False when the run was no longer running (nothing written).
 */
export async function suspendRunIn(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  runId: string,
  waitingFor: WaitingFor,
): Promise<boolean> {
  const row = await db
    .updateTable("runs")
    .set({
      status: "waiting",
      waiting_since: sql<Date>`now()`,
      // a sub-agents wait has no row of its own: its expiry is kept on the run (its timeout job
      // carries the run and step)
      wait_expires_at: waitingFor.kind === "subagents" ? new Date(waitingFor.expiresAt) : null,
    })
    .from("conversations")
    .whereRef("conversations.id", "=", "runs.conversation_id")
    .where("runs.id", "=", runId)
    .where("runs.status", "=", "running")
    .returning([
      "conversations.org_id",
      "conversations.id as conversation_id",
      "conversations.agent_id",
      "conversations.account_id",
      "conversations.subject",
      "runs.agent_version",
      "runs.trigger_account_id",
      "runs.compact",
    ])
    .executeTakeFirst();
  if (!row) return false;
  await oweWaitTimeout(outbox, waitingFor, runId, row.org_id);
  // a wait on a person (not on sub-agents) is told to the subject's plugin, one notice per wait;
  // the row above carries what it needs, so a conversation without a subject costs no query
  if (waitingFor.kind !== "subagents" && row.subject !== null && !row.compact) {
    await oweRunLifecycleFor(
      db,
      outbox,
      {
        orgId: row.org_id,
        conversationId: row.conversation_id,
        runId,
        agentId: agentIdOf(row),
        agentVersion: row.agent_version,
        accountId: row.trigger_account_id,
        subject: row.subject,
      },
      { phase: "waiting", waitingOn: waitingFor.kind, waitId: waitingFor.id },
    );
  }
  return true;
}

/**
 * Owes the wait's timeout job (`wait-timeout-<waitId>`, `runAt` = the wait's deadline) in the
 * suspend's transaction (transactional outbox spec §6 "Resumes and timeouts").
 */
export async function oweWaitTimeout(
  outbox: Pick<OutboxService, "add">,
  w: WaitingFor,
  runId: string,
  orgId: string,
): Promise<void> {
  const data: WaitTimeoutData =
    w.kind === "subagents" && w.step !== undefined
      ? { kind: w.kind, id: w.id, runId, step: w.step }
      : { kind: w.kind, id: w.id };
  await outbox.add<WaitTimeoutData>({
    queue: MAINTENANCE_QUEUE_NAME,
    name: WAIT_TIMEOUT_JOB,
    jobId: waitTimeoutJobId(w.id),
    data,
    runAt: new Date(w.expiresAt),
    orgId,
  });
}

interface WaitSurfaceRow {
  tool_key: string;
  expires_at: string | Date;
  approver?: Approver;
  watch?: boolean;
}

/** Loads the approval or question metadata needed to surface a sub-agent's wait in its root. */
// org-filter: the wait's approval / question id was written by this run's own suspend (kernel
// state, not caller input)
async function loadWaitSurfaceRow(
  db: KernelSchemaDb,
  waitingFor: Exclude<WaitingFor, { kind: "subagents" }>,
): Promise<WaitSurfaceRow | undefined> {
  if (waitingFor.kind === "approval") {
    const r = await db
      .selectFrom("approvals")
      .select(["tool_key", "expires_at", "requested_for", "approver_role"])
      .where("id", "=", waitingFor.id)
      .executeTakeFirst();
    if (!r) return undefined;
    return {
      tool_key: r.tool_key,
      expires_at: r.expires_at,
      approver: {
        requestedFor: r.requested_for,
        approverRole: r.approver_role as OrgRole | null,
      },
    };
  }
  return db
    .selectFrom("questions")
    .select([
      sql<string>`spec->>'toolKey'`.as("tool_key"),
      "expires_at",
      sql<boolean>`coalesce((spec->>'watch')::boolean, false)`.as("watch"),
    ])
    .where("id", "=", waitingFor.id)
    .executeTakeFirst();
}

/**
 * A sub-agent's run waits for an approval or an input (sub-agents spec §9): appends
 * `subagent_waiting` to the **root** conversation of its tree, whatever its depth (agent map spec
 * §7, {@link rootSurfaceOf}; idem `subagent_waiting:<childRunId>:<waitId>`), so the web and the
 * channel outbound show the card where the person looks. The approval or question itself stays
 * the child run's, with the run's trigger account (inherited down the chain) as the person asked.
 * Not a run of a sub-agent, or a `subagents` wait: nothing. Display only: a failure is logged,
 * the wait goes on.
 */
export async function surfaceWaitInRoot(
  db: KernelSchemaDb,
  eventLog: EventLog,
  log: Pick<Logger, "error">,
  runId: string,
  conversationId: string,
  waitingFor: WaitingFor,
): Promise<void> {
  if (waitingFor.kind === "subagents") return;
  try {
    const target = await rootSurfaceOf(db, conversationId, runId);
    if (!target) return;
    const row = await loadWaitSurfaceRow(db, waitingFor);
    if (!row) return;
    const detail =
      waitingFor.kind === "approval"
        ? { approvalId: waitingFor.id, ...row.approver }
        : {
            questionId: waitingFor.id,
            // a watched wait: the root draws the same wait card
            ...(row.watch === true && { watch: true as const }),
          };
    await eventLog.append(target.conversationId, [
      {
        type: "subagent_waiting",
        runId: target.runId,
        idemKey: subagentWaitingIdemKey(runId, waitingFor.id),
        payload: {
          subagentId: conversationId,
          childRunId: runId,
          path: target.path,
          kind: waitingFor.kind,
          ...detail,
          toolKey: row.tool_key,
          expiresAt: new Date(row.expires_at).toISOString(),
        },
      },
    ]);
  } catch (err) {
    log.error("cannot surface a sub-agent's wait in its root conversation", { runId, err });
  }
}

/**
 * Whether the wait is over: an approval or input request is no longer pending (decided, expired
 * or cancelled); `subagents`: the run's fork invocation child is no longer active.
 */
// org-filter: the wait's approval / question id was written by this run's own suspend
export async function isWaitSettled(
  db: KernelSchemaDb,
  w: WaitingFor,
  runId: string,
): Promise<boolean> {
  if (w.kind === "subagents") {
    const active = await db
      .selectFrom("subagent_dispatches as sd")
      .innerJoin("runs as cr", "cr.id", "sd.child_run_id")
      .select("cr.id")
      .where("sd.parent_run_id", "=", runId)
      .where("sd.for_skill", "=", true)
      .where("cr.status", "in", ACTIVE_RUN_STATUSES)
      .executeTakeFirst();
    return active === undefined;
  }
  const row =
    w.kind === "approval"
      ? await db.selectFrom("approvals").select("status").where("id", "=", w.id).executeTakeFirst()
      : await db.selectFrom("questions").select("status").where("id", "=", w.id).executeTakeFirst();
  return row !== undefined && row.status !== "pending";
}
