import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { ConversationEvent } from "../../../conversations/events.js";
import type { KernelSchemaDb } from "../../../db/kernel-schema.js";
import { audit } from "../../../identity/audit.js";
import { withTransactionFencePrelude } from "../../../infra/database/transaction-host.js";
import { SEND_MESSAGE } from "../../../tools/builtin-names.js";
import { AGENT_REFUSALS, AGENT_TOOL, agentStartedText } from "../../../tools/builtins/agent.js";
import { ACTIVE_RUN_STATUSES, runJobId } from "../../run-jobs.js";
import { lockDirectTreeIn } from "../../run-queue/queries.js";
import { childResult, type DispatchRow, finishedEvent } from "../child.js";
import type { CheckedOrgAgent } from "../definition.js";
import { limitRefusal, lockDispatchAgents, orgAgentGates } from "./gates.js";
import {
  type ChildWriter,
  type DispatchArgs,
  type DispatchCommit,
  type DispatchDeps,
  type DispatchOutcome,
  type DispatchPlan,
  dispatchedIdemKey,
  refused,
  resultEvent,
} from "./types.js";

const isActiveStatus = (status: string): boolean =>
  (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);

/**
 * The result text of a child run that ended before its parent's call got a result and was never
 * delivered (agent map spec, rc upgrade: a foreground-era dispatch whose rc finisher wrote
 * `subagent_finished` and resumed the parent): the child's report (`childResult`), with the
 * parent's `subagent_finished` appended in this transaction when it is missing (idempotent by its
 * key), so the `deliver-to-parent` job never delivers it a second time. Null when the parent already
 * has a delivery for the run (it carries the result) or the run has no terminal event yet.
 */
// org-filter: row is a kernel-written dispatch row for the caller's org-scoped parent conversation
async function rcFinishedResult(
  d: Pick<DispatchDeps, "db" | "eventLog">,
  row: DispatchRow,
): Promise<string | null> {
  const delivered = await d.db
    .selectFrom("conversation_events")
    .select("seq")
    .where("conversation_id", "=", row.parentConversationId)
    .where("type", "=", "subagent_delivery")
    .where(sql<string>`payload ->> 'childRunId'`, "=", row.childRunId)
    .limit(1)
    .executeTakeFirst();
  if (delivered) return null;
  const r = await childResult(d.eventLog, row);
  if (!r) return null;
  await d.eventLog.appendIn(row.parentConversationId, [finishedEvent(row, r.finished)]);
  return r.content;
}

async function resolveExistingDispatch(
  d: Pick<DispatchDeps, "db" | "eventLog">,
  a: DispatchArgs,
  existing: { child_run_id: string; child_conversation_id: string; status: string | null },
): Promise<DispatchCommit> {
  const { ctx, callId } = a;
  // An `Agent` call's result was written with its first dispatch (this returns it). A call
  // dispatched before `Agent` ran in the background (a foreground wait in flight across the
  // upgrade) gets the immediate result now, so the log never keeps it unpaired; such a call
  // reaches here again through the pipeline's policy stages, so it may ask for approval again.
  let result: { content: string; seq: number } | null = null;
  if (a.forSkill === undefined) {
    // an rc child that already ended under the foreground wait, whose rc finisher wrote
    // `subagent_finished` and resumed this run (no delivery; a run with `subagent_finished` is
    // never delivered): its report is this call's result, as the rc gave it, or it is lost.
    // Only while the call has no result: a call that has one (a background dispatch's second
    // holder) keeps it, and its child's finish stays to its delivery (or its `deliver-to-parent` job).
    const resultKey = resultEvent(ctx, callId, AGENT_TOOL, "").idemKey;
    const finished =
      a.sent === undefined &&
      existing.status !== null &&
      !isActiveStatus(existing.status) &&
      (await d.eventLog.findByIdem(ctx.conversationId, resultKey)) === undefined
        ? await rcFinishedResult(d, {
            parentRunId: ctx.runId,
            parentCallId: callId,
            parentConversationId: ctx.conversationId,
            childConversationId: existing.child_conversation_id,
            childRunId: existing.child_run_id,
          })
        : null;
    const [ev] = await d.eventLog.appendIn(ctx.conversationId, [
      resultEvent(
        ctx,
        callId,
        a.call?.toolKey ?? AGENT_TOOL,
        finished ?? a.sent?.content ?? agentStartedText(existing.child_conversation_id),
      ),
    ]);
    if (ev?.type === "tool_result") result = { content: ev.payload.content, seq: ev.seq };
  }
  return {
    kind: "existing" as const,
    childRunId: existing.child_run_id,
    childConversationId: existing.child_conversation_id,
    result,
  };
}

async function writeDispatchRecords(
  t: KernelSchemaDb,
  d: Pick<DispatchDeps, "eventLog" | "owe">,
  a: DispatchArgs,
  plan: DispatchPlan,
  task: ConversationEvent,
  childRunId: string,
  budgetRunId: string,
  parent: { automation_run_id: string | null; trigger_event_id: string | null },
): Promise<DispatchCommit> {
  const { ctx, callId, input } = a;
  await t
    .insertInto("runs")
    .values({
      id: childRunId,
      conversation_id: plan.childConversationId,
      status: "queued",
      agent_version: plan.agentVersion,
      trigger_account_id: ctx.accountId,
      trigger_seq: task.seq,
      budget_run_id: budgetRunId,
      // an unattended parent's sub-agents are unattended too (scheduled tasks spec §4), and an
      // event a sub-agent causes counts its chain from the parent's event (collaboration §4.7)
      automation_run_id: parent.automation_run_id,
      trigger_event_id: parent.trigger_event_id,
    })
    .execute();
  await t
    .insertInto("subagent_dispatches")
    .values({
      parent_run_id: ctx.runId,
      parent_call_id: callId,
      parent_conversation_id: ctx.conversationId,
      step: ctx.step,
      child_conversation_id: plan.childConversationId,
      child_run_id: childRunId,
      resumed: plan.resumed,
      budget_run_id: budgetRunId,
      for_skill: a.forSkill !== undefined,
    })
    .execute();
  // the child run's job is owed with its row (transactional outbox spec §6): a queued child
  // always has its job, whatever happens after the commit
  await d.owe(
    { runId: childRunId, conversationId: plan.childConversationId },
    runJobId(plan.childConversationId, task.seq),
    "subagent",
    ctx.orgId,
  );
  // an org agent runs on its own model (§5.4): a `model` on the call was ignored
  const ownModel = plan.source === "agent" && input.model !== undefined;
  const content = a.sent?.content ?? agentStartedText(plan.childConversationId, { ownModel });
  const parentEvents = await d.eventLog.appendIn(ctx.conversationId, [
    {
      type: "subagent_dispatched",
      runId: ctx.runId,
      idemKey: dispatchedIdemKey(ctx.runId, callId),
      payload: {
        step: ctx.step,
        callId,
        subagentId: plan.childConversationId,
        childRunId,
        agentType: plan.agentType,
        description: input.description,
        resumed: plan.resumed,
        model: { provider: plan.model.provider, model: plan.model.model },
        ...(plan.tierFallback && { tierFallback: true }),
        ...(a.forSkill !== undefined && { invokedSeq: a.forSkill.seq }),
      },
    },
    // an `Agent` call's result is immediate (agent map spec §4.1): the sub-agent works in the
    // background and reports through `subagent_delivery`; a fork invocation has no tool call
    ...(a.forSkill === undefined
      ? [resultEvent(ctx, callId, a.call?.toolKey ?? AGENT_TOOL, content)]
      : []),
  ]);
  await audit(t, {
    actorAccountId: ctx.accountId,
    orgId: ctx.orgId,
    action: "subagent.dispatched",
    target: plan.childConversationId,
    detail: {
      parentConversationId: ctx.conversationId,
      parentRunId: ctx.runId,
      callId,
      agentType: plan.agentType,
      source: plan.source,
      ...(plan.source === "agent" && {
        agentId: plan.agentId,
        agentVersion: plan.agentVersion,
      }),
      resumed: plan.resumed,
      childRunId,
    },
  });
  if (a.forSkill === undefined) {
    await audit(t, {
      actorAccountId: ctx.accountId,
      orgId: ctx.orgId,
      action: "tool.called",
      target: ctx.conversationId,
      detail: {
        toolKey: a.sent !== undefined ? SEND_MESSAGE : AGENT_TOOL,
        isError: false,
        durationMs: a.call === undefined ? null : Math.max(0, Date.now() - a.call.startedAt),
        agentId: ctx.agentId,
        agentVersion: ctx.agentVersion,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        callId,
        ...a.call?.authorization,
      },
    });
  }
  return {
    kind: "written" as const,
    childRunId,
    childSeq: task.seq,
    parentSeq: Math.max(...parentEvents.map((e) => e.seq)),
    content,
  };
}

/**
 * {@link commit}'s transaction (run by `SubagentsService.commitDispatch`, `d.db` its handle).
 * Null when `child` refused.
 */
export async function commitDispatchIn(
  d: Pick<DispatchDeps, "db" | "eventLog" | "config" | "owe">,
  a: DispatchArgs,
  plan: DispatchPlan,
  child: ChildWriter,
): Promise<DispatchCommit | null> {
  const { ctx, callId } = a;
  const childRunId = randomUUID();
  const t = d.db;
  const rootId = ctx.parent?.rootConversationId ?? ctx.conversationId;
  const tree = await lockDirectTreeIn(t, rootId, d.config);
  // the documented order, conversation row then run row (run-finish.ts, abortWaiting): the
  // append to the parent below takes the conversation row, so it is taken first here, or a stop
  // racing this commit could deadlock (final review m2); the child's row comes last
  await t
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", ctx.conversationId)
    .where("org_id", "=", ctx.orgId)
    .forUpdate()
    .executeTakeFirst();
  const parent = await t
    .selectFrom("runs")
    .select([
      "status",
      "subagent_tokens_used",
      "budget_run_id",
      "automation_run_id",
      "trigger_event_id",
    ])
    .where("id", "=", ctx.runId)
    .forUpdate()
    .executeTakeFirst();
  const existing = await t
    .selectFrom("subagent_dispatches as sd")
    .leftJoin("runs as cr", "cr.id", "sd.child_run_id")
    .select(["sd.child_run_id", "sd.child_conversation_id", "cr.status"])
    .where("sd.parent_run_id", "=", ctx.runId)
    .where("sd.parent_call_id", "=", callId)
    .executeTakeFirst();
  if (existing) {
    return resolveExistingDispatch(d, a, existing);
  }
  if (tree === "stopped" || parent?.status !== "running") return { kind: "stopped" as const };
  // the tree's budget run (agent map spec §6), locked after the parent run so the dispatches of
  // every run of one tree serialize on it; the parent run itself when it opened the window
  const budgetRunId = parent.budget_run_id ?? ctx.runId;
  const tokensUsed =
    budgetRunId === ctx.runId
      ? parent.subagent_tokens_used
      : ((
          await t
            .selectFrom("runs")
            .select("subagent_tokens_used")
            .where("id", "=", budgetRunId)
            .forUpdate()
            .executeTakeFirst()
        )?.subagent_tokens_used ?? 0);
  const limit = await limitRefusal(
    t,
    d,
    ctx,
    budgetRunId,
    tokensUsed,
    a.sent?.refusals ?? AGENT_REFUSALS,
  );
  if (limit !== null) return { kind: "limit" as const, content: limit };
  let checked: CheckedOrgAgent | undefined;
  if (plan.source === "agent") {
    // the org agent's gates again, under the parent run's lock; both agents' rows are already
    // held FOR SHARE by the transaction's prelude ({@link commit}), so a concurrent save of either
    // serializes with this dispatch
    const gates = await orgAgentGates(t, a, plan.agentId, plan.agentType, plan.resumed);
    if ("refused" in gates) return { kind: "gate" as const, outcome: gates.refused };
    checked = gates.checked;
  }
  const task = await child(t, checked);
  if (task === null) return null;
  return writeDispatchRecords(t, d, a, plan, task, childRunId, budgetRunId, parent);
}

/**
 * The dispatch transaction shared by new sub-agents and follow-ups: locks the parent conversation
 * row, then the parent run row (the order every terminal path uses),
 * runs `child` (writes the child conversation's first events and returns the task message, or
 * null to refuse), then inserts the child run and the dispatch row, appends `subagent_dispatched`
 * and the audit row, and owes the child run's job (transactional outbox spec §6). After commit:
 * notifies both conversations.
 * Returns null when `child` refused.
 *
 * Under the parent run's row lock it first re-checks what the pipeline checked without it: a call
 * already dispatched (a second holder of the same step, e.g. after a stalled-job takeover) gets
 * the existing child run back and writes nothing but a missing `Agent` result, and a parent run that is no longer `running`
 * (stopped, orphaned) dispatches nothing. Then the limits (§8.2, agent map spec §6,
 * `subagentLimits`), read fresh: the depth, the tree's token counter at or over the cap,
 * its dispatches (follow-ups included) at the cap, or as many active children of the parent
 * conversation as may run at once each refuse with the §4.5 text. The budget run's row lock
 * serializes the dispatches of one tree, so the counts cannot race.
 *
 * Opens the dispatch transaction ({@link commitDispatchIn}) and acts on its outcome. An org agent
 * dispatch installs a read-only ordered prelude first ({@link lockDispatchAgents}): inside a run's
 * fence it runs after the fence's org-level admission and after the tool admission's prelude
 * (`a.admit`, the permission authority locks), before the root and the parent conversation; with
 * no fence it runs first in the transaction.
 */
export async function commit(
  d: Pick<DispatchDeps, "commitDispatch" | "eventLog">,
  a: DispatchArgs,
  plan: DispatchPlan,
  /** Writes the child's events; `checked` is the org agent version the in-lock gates passed. */
  child: ChildWriter,
): Promise<DispatchOutcome | null> {
  const { ctx } = a;
  const agents = plan.source === "agent" ? [ctx.agentId, plan.agentId] : [];
  const write = () =>
    agents.length === 0
      ? d.commitDispatch(a, plan, child)
      : withTransactionFencePrelude(
          () => lockDispatchAgents(ctx.orgId, agents),
          () => d.commitDispatch(a, plan, child),
        );
  const out = await (a.admit === undefined ? write() : a.admit(write));
  if (out === null) return null;
  if (out.kind === "existing") {
    // the child's job was owed with the first dispatch (a still queued child has it)
    if (out.result !== null) await d.eventLog.notify(ctx.conversationId, out.result.seq);
    return {
      kind: "dispatched",
      childRunId: out.childRunId,
      childConversationId: out.childConversationId,
      content: out.result?.content ?? a.sent?.content ?? agentStartedText(out.childConversationId),
    };
  }
  // the result is never read: the run is over
  if (out.kind === "stopped") {
    return refused((a.sent?.refusals ?? AGENT_REFUSALS).notAvailableHere);
  }
  if (out.kind === "limit") return refused(out.content);
  if (out.kind === "gate") return out.outcome;
  await d.eventLog.notify(plan.childConversationId, out.childSeq);
  await d.eventLog.notify(ctx.conversationId, out.parentSeq);
  return {
    kind: "dispatched",
    childRunId: out.childRunId,
    childConversationId: plan.childConversationId,
    content: out.content,
  };
}
