import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { ConversationEvent } from "../../conversations/events.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { forkAgentUnknownText } from "../../skills/invoke.js";
import { AGENT_REFUSALS } from "../../tools/builtins/agent.js";
import type { ToolStepContext } from "../../tools/pipeline.js";
import { type CheckedOrgAgent, effectiveDefinition, SubagentTypeGoneError } from "./definition.js";
import { commit } from "./dispatch/commit.js";
import { orgAgentGates } from "./dispatch/gates.js";
import {
  type DispatchArgs,
  type DispatchDeps,
  type DispatchOutcome,
  type DispatchPlan,
  refused,
  runDepth,
  taskMessage,
} from "./dispatch/types.js";
import { subagentLimits } from "./limits.js";
import { SUBAGENT_PREAMBLE } from "./preamble.js";
import {
  findType,
  GENERAL_PURPOSE_DESCRIPTION,
  type RosterEntry,
  resolveRoster,
} from "./roster.js";
import { templateSkillMessages } from "./template-skills.js";

export { commit, commitDispatchIn } from "./dispatch/commit.js";
export {
  type ChildWriter,
  type DispatchAdmission,
  type DispatchArgs,
  type DispatchCommit,
  type DispatchDeps,
  type DispatchOutcome,
  type DispatchPlan,
  dispatchedIdemKey,
  type LimitRefusals,
  runDepth,
  type SkillForkDispatch,
  sentMessageIdemKey,
  taskMessage,
} from "./dispatch/types.js";

/** The early check may write a refusal before a dispatch transaction exists.
 * Recheck successful admissions inside commitDispatchIn under its ordered locks. */
@Injectable()
export class OrgAgentPreflight {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  @Transactional()
  check(
    a: { ctx: ToolStepContext; callId: string },
    agentId: string,
    agentType: string,
    resumed: boolean,
  ) {
    return orgAgentGates(this.db.db, a, agentId, agentType, resumed);
  }
}

/** The `general-purpose` roster entry (a fork invocation always has it). */
const GENERAL_ENTRY: RosterEntry = {
  type: "general-purpose",
  source: "general",
  description: GENERAL_PURPOSE_DESCRIPTION,
};

/**
 * Dispatches the sub-agent of one `Agent` call (spec §7.1, agent map spec §4.1), after the
 * pipeline's validation, policy, approval and `tool.preExecute` stages: resolves its type and
 * effective definition, then in one transaction (holding the parent run's row lock, so the
 * dispatches of one run serialize) inserts the child conversation, appends `subagent_started`,
 * the task message and the template's skill invocations ({@link templateSkillMessages}), inserts the child run (`queued`) and the `subagent_dispatches` row, appends
 * `subagent_dispatched` and the call's `tool_result` (`agentStartedText`: the sub-agent runs
 * in the background) to the parent and audits `subagent.dispatched` and `tool.called`. The child
 * run's job is owed in the same transaction (transactional outbox spec §6), so the committed
 * dispatch always starts its child. A fork invocation (`forSkill`) writes no `tool_result`: its run waits on
 * the child (`advanceSkillForks`).
 *
 * Refusals (§4.5) start nothing: a call from a run at `subagents.maxDepth` (agent map spec §4.1:
 * its definition has no `Agent`, so only a forged call or a lowered limit gets here), an unknown
 * type, or an org agent that fails one of its gates ({@link orgAgentGates}, checked at every
 * level; audited `subagent.refused`).
 */
export async function dispatchSubagent(d: DispatchDeps, a: DispatchArgs): Promise<DispatchOutcome> {
  const { ctx, input } = a;
  const { maxDepth } = await subagentLimits(d.db, d.config, ctx.orgId);
  const childDepth = runDepth(ctx) + 1;
  if (childDepth > maxDepth) return refused(AGENT_REFUSALS.depthLimit(maxDepth));
  const requested = input.subagent_type ?? "general-purpose";
  const unknown = (types: RosterEntry[]) =>
    refused(
      AGENT_REFUSALS.unknownType(
        requested,
        types.map((e) => e.type),
      ),
    );
  const fork = a.forSkill;
  const listed = await resolveRoster(d.db, ctx.orgId, ctx.agent, d.log);
  const roster =
    fork !== undefined && !listed.some((e) => e.type === GENERAL_ENTRY.type)
      ? [GENERAL_ENTRY, ...listed]
      : listed;
  const warnings = [...(fork?.warnings ?? [])];
  let entry = findType(roster, requested);
  if (!entry && fork !== undefined) {
    // the recorded type went away since the send (a template uninstalled): run as general-purpose
    warnings.push(forkAgentUnknownText(fork.skill.name, requested));
    entry = GENERAL_ENTRY;
  }
  if (!entry) return unknown(roster);
  let orgAgent: CheckedOrgAgent | undefined;
  if (entry.source === "agent") {
    const gates = await d.preflight.check(a, entry.agentId ?? "", entry.type, false);
    if ("refused" in gates) return gates.refused;
    orgAgent = gates.checked;
  }
  let eff: Awaited<ReturnType<typeof effectiveDefinition>>;
  try {
    eff = await effectiveDefinition(d, {
      orgId: ctx.orgId,
      parent: ctx.agent,
      parentAgentId: ctx.agentId,
      entry,
      childDepth,
      maxDepth,
      ...(input.model !== undefined && { tier: input.model }),
      ...(orgAgent !== undefined && { orgAgent }),
    });
  } catch (e) {
    // the template went away since the roster was read (spec §13: refuse, never fail the run);
    // the list offered instead is read again, without it
    if (e instanceof SubagentTypeGoneError) {
      return unknown(await resolveRoster(d.db, ctx.orgId, ctx.agent, d.log));
    }
    throw e;
  }
  // read and rendered before the transaction (object storage): the template's skills as the
  // child's invocation messages, after its task
  const loaded = await templateSkillMessages(d, {
    ctx,
    child: eff.definition,
    skills: eff.skills,
  });
  // the parent run was stopped: nothing is dispatched (as when the commit finds it not running)
  if (loaded === null) return refused(AGENT_REFUSALS.notAvailableHere);
  warnings.push(...loaded.warnings);
  const childId = randomUUID();
  const plan: DispatchPlan = {
    childConversationId: childId,
    agentType: entry.type,
    source: entry.source,
    agentId: orgAgent !== undefined ? (entry.agentId ?? "") : ctx.agentId,
    agentVersion: orgAgent?.version ?? ctx.agentVersion,
    resumed: false,
    model: eff.model,
    tierFallback: eff.tierFallback,
  };
  const out = await commit(d, a, plan, async (t) => {
    const parentConv = await t
      .selectFrom("conversations")
      .select("account_id")
      .where("id", "=", ctx.conversationId)
      .where("org_id", "=", ctx.orgId)
      .executeTakeFirstOrThrow();
    await t
      .insertInto("conversations")
      .values({
        id: childId,
        org_id: ctx.orgId,
        agent_id: plan.agentId,
        account_id: parentConv.account_id,
        title: input.description,
        kind: "subagent",
        parent_conversation_id: ctx.conversationId,
        subagent_type: entry.type,
        subagent_depth: childDepth,
        source: "subagent",
      })
      .execute();
    const [, task] = await d.eventLog.appendIn(childId, [
      {
        type: "subagent_started",
        idemKey: "subagent_started",
        payload: {
          parent: {
            conversationId: ctx.conversationId,
            runId: ctx.runId,
            callId: a.callId,
            step: ctx.step,
          },
          agentType: entry.type,
          template:
            fork === undefined
              ? eff.template
              : {
                  ...eff.template,
                  invokedSkill: {
                    id: fork.skill.id,
                    version: fork.skill.version,
                    name: fork.skill.name,
                  },
                },
          definition: eff.definition,
          preamble: SUBAGENT_PREAMBLE,
          maxSteps: eff.maxSteps,
          ...([...eff.warnings, ...warnings].length > 0 && {
            warnings: [...eff.warnings, ...warnings],
          }),
        },
      },
      taskMessage(
        ctx,
        a.callId,
        fork === undefined ? input.prompt : fork.task(eff.definition),
        undefined,
        fork?.skill,
      ),
      ...loaded.messages,
    ]);
    return task as ConversationEvent;
  });
  // a new sub-agent's writer never refuses
  return out ?? refused(AGENT_REFUSALS.notAvailableHere);
}
