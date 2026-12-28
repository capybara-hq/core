import { sql } from "kysely";
import { type KernelSchemaDb, kernelDb } from "../../../db/kernel-schema.js";
import { currentStore } from "../../../infra/database/transaction-host.js";
import { AGENT_REFUSALS } from "../../../tools/builtins/agent.js";
import type { ToolStepContext } from "../../../tools/pipeline.js";
import { ACTIVE_RUN_STATUSES } from "../../run-jobs.js";
import { subagentLimits } from "../limits.js";
import { auditRefusal, checkOrgAgent, currentAgentDefinition } from "../org-agents.js";
import {
  type DispatchDeps,
  type LimitRefusals,
  type OrgAgentGateResult,
  refused,
  runDepth,
} from "./types.js";

/**
 * The gates of an org agent sub-agent (§5.5) for this call: the allowlist of the parent agent's
 * **current** version (R5), the agent's `dispatchable`, its visibility to the person who started
 * the parent run, and not deleted. A refusal is audited `subagent.refused` and answers with the
 * §4.5 text, which names only the roster type. Checked before the dispatch transaction (a new
 * sub-agent freezes the definition read here) and again inside it under the parent run's row lock
 * (`commit`), so a gate revoked in between refuses (batch 9 review M1).
 */
export async function orgAgentGates(
  db: KernelSchemaDb,
  a: { ctx: ToolStepContext; callId: string },
  agentId: string,
  agentType: string,
  resumed: boolean,
): Promise<OrgAgentGateResult> {
  const { ctx } = a;
  const parentDefinition = (await currentAgentDefinition(db, ctx.orgId, ctx.agentId)) ?? {};
  const check = await checkOrgAgent(db, {
    orgId: ctx.orgId,
    parentDefinition,
    agentId,
    triggerAccountId: ctx.accountId,
  });
  if (check.ok) return { checked: { version: check.version, definition: check.definition } };
  await auditRefusal(db, {
    orgId: ctx.orgId,
    triggerAccountId: ctx.accountId,
    agentId,
    gate: check.gate,
    parentConversationId: ctx.conversationId,
    parentRunId: ctx.runId,
    callId: a.callId,
    agentType,
    resumed,
  });
  return { refused: refused(AGENT_REFUSALS.agentNotAvailable(agentType)) };
}

/**
 * Locks the agent rows an org agent dispatch re-checks (the parent's and the dispatched agent's)
 * `FOR SHARE` in id order. Run only as the dispatch transaction's ordered prelude (`commit`):
 * agent rows are level 8 of the global lock order (`OrgLock`), after the permission authority locks
 * and before the tree root, which the run fence locks after its prelude.
 */
export async function lockDispatchAgents(orgId: string, ids: string[]): Promise<void> {
  // the prelude runs inside the transaction it orders: lock on that transaction's own handle
  const trx = currentStore()?.trx;
  if (trx === undefined) throw new Error("The dispatch's agent prelude runs in its transaction");
  await kernelDb(trx)
    .selectFrom("agents")
    .select("id")
    .where("id", "in", ids)
    .where("org_id", "=", orgId)
    .orderBy("id")
    .forShare()
    .execute();
}

/**
 * The §4.5 refusal of a dispatch the limits forbid, or null (agent map spec §6). Runs under the
 * parent conversation's, the parent run's and the budget run's row locks; `tokensUsed` is the
 * budget run's counter read with its lock. A dispatch from a run at `maxDepth` is refused (the
 * limit may have been lowered since the call's definition was frozen); tokens and dispatches
 * (follow-ups included) count the whole tree on its budget run; concurrency counts the child
 * conversations of the parent conversation that have an active run, whatever started that run.
 */
export async function limitRefusal(
  t: KernelSchemaDb,
  d: Pick<DispatchDeps, "config">,
  ctx: ToolStepContext,
  budgetRunId: string,
  tokensUsed: string | number | bigint,
  texts: LimitRefusals,
): Promise<string | null> {
  const limits = await subagentLimits(t, d.config, ctx.orgId);
  if (runDepth(ctx) >= limits.maxDepth) return texts.depthLimit(limits.maxDepth);
  // 0: no limit (the deployment config or the org's override)
  if (limits.maxTokensPerRun > 0 && Number(tokensUsed) >= limits.maxTokensPerRun) {
    return texts.budget(limits.maxTokensPerRun);
  }
  if (limits.maxDispatchesPerRun > 0) {
    const total = await t
      .selectFrom("subagent_dispatches")
      .select(sql<string>`count(*)`.as("n"))
      .where("budget_run_id", "=", budgetRunId)
      .executeTakeFirstOrThrow();
    if (Number(total.n) >= limits.maxDispatchesPerRun) {
      return texts.tooManyDispatches(limits.maxDispatchesPerRun);
    }
  }
  // every child conversation with an active run of any origin: a dispatch, a message it never
  // absorbed (a continuation run) or a wake run all hold its slot
  const active = await t
    .selectFrom("conversations as c")
    .select(sql<string>`count(*)`.as("n"))
    .where("c.parent_conversation_id", "=", ctx.conversationId)
    .where("c.org_id", "=", ctx.orgId)
    .where("c.kind", "=", "subagent")
    .where("c.deleted_at", "is", null)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom("runs as cr")
          .select(sql`1`.as("one"))
          .whereRef("cr.conversation_id", "=", "c.id")
          .where("cr.status", "in", ACTIVE_RUN_STATUSES),
      ),
    )
    .executeTakeFirstOrThrow();
  if (Number(active.n) >= limits.maxConcurrentPerConversation) {
    return texts.tooManyConcurrent(limits.maxConcurrentPerConversation);
  }
  return null;
}
