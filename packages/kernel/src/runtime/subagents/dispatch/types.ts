import type { Logger } from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../../../agents/definition.js";
import type { EventLog } from "../../../conversations/event-log.js";
import type { ConversationEvent, EventPayload } from "../../../conversations/events.js";
import type { KernelSchemaDb } from "../../../db/kernel-schema.js";
import type { KernelConfigService } from "../../../infra/config/kernel-config.service.js";
import type { ModelPurposesService } from "../../../models/purposes.js";
import type { SkillInvoker } from "../../../skills/invoke.js";
import type { AGENT_REFUSALS, AgentToolInputT } from "../../../tools/builtins/agent.js";
import type { ToolStepContext } from "../../../tools/pipeline.js";
import type { ProviderRegistry } from "../../providers.js";
import type { RunJobs } from "../../run-jobs.js";
import type { CheckedOrgAgent, FollowUpNarrowing } from "../definition.js";
import type { RosterEntry } from "../roster.js";

export type OrgAgentGateResult = { checked: CheckedOrgAgent } | { refused: DispatchOutcome };

export interface DispatchDeps {
  preflight: {
    check(
      a: { ctx: ToolStepContext; callId: string },
      agentId: string,
      agentType: string,
      resumed: boolean,
    ): Promise<OrgAgentGateResult>;
  };
  /** The context's handle: inside `commitDispatchIn` it is the dispatch's transaction. */
  db: KernelSchemaDb;
  eventLog: EventLog;
  purposes: Pick<ModelPurposesService, "resolve">;
  registry: Pick<ProviderRegistry, "resolve">;
  config: Pick<KernelConfigService, "get">;
  /**
   * Owes a child run's job in the dispatch's transaction (`RunJobs.owe`: on the sub-agent run
   * queue, `kind` is always `subagent`); false when the job id is already owed.
   */
  owe: RunJobs["owe"];
  log: Pick<Logger, "error" | "warn">;
  /** Renders a template's skills into the child's first messages (`templateSkillMessages`). */
  invoker: Pick<SkillInvoker, "renderTask">;
  /**
   * Runs `commitDispatchIn` in a transaction of its own (`SubagentsService.commitDispatch`,
   * a `@Transactional` method).
   */
  commitDispatch: (
    a: DispatchArgs,
    plan: DispatchPlan,
    child: ChildWriter,
  ) => Promise<DispatchCommit | null>;
}

/** Apply the tool admission fence to the one transaction that writes this dispatch. */
export type DispatchAdmission = <T>(commit: () => Promise<T>) => Promise<T>;

/** One dispatch's call. */
export interface DispatchArgs {
  ctx: ToolStepContext;
  callId: string;
  input: AgentToolInputT;
  forSkill?: SkillForkDispatch;
  admit?: DispatchAdmission;
  /**
   * The `Agent` call's own record (not for a fork invocation): the logged key its `tool_result`
   * keeps (the rc `agent` for a call logged before the rename), the `tool.called` audit's
   * authorization fields, and when the pipeline started it (the audit's duration).
   */
  call?: { toolKey: string; authorization: Record<string, unknown>; startedAt: number };
  /**
   * A `SendMessage` that starts an idle sub-agent again (agent map spec §5.1, §6): its call's
   * immediate result, written with the dispatch instead of `agentStartedText`, and the texts of
   * the limit refusals. `input.description` is the sub-agent's task label, `input.prompt` the
   * message.
   */
  sent?: { content: string; refusals: LimitRefusals };
}

/** The texts of the limit refusals of a dispatch (§4.5, agent map spec §6), and of a stopped run. */
export type LimitRefusals = Pick<
  typeof AGENT_REFUSALS,
  "depthLimit" | "budget" | "tooManyDispatches" | "tooManyConcurrent"
> & { notAvailableHere: string };

/**
 * Writes the child's events in the dispatch's transaction (`db` is its handle); `checked` is the
 * org agent version the in-lock gates passed. Null refuses.
 */
export type ChildWriter = (
  db: KernelSchemaDb,
  checked?: CheckedOrgAgent,
) => Promise<ConversationEvent | null>;

export type DispatchOutcome =
  | {
      kind: "dispatched";
      childRunId: string;
      childConversationId: string;
      /** The call's immediate result (`agentStartedText`). */
      content: string;
    }
  | { kind: "refused"; content: string };

export const refused = (content: string): DispatchOutcome => ({ kind: "refused", content });

/**
 * A dispatch for a person's fork invocation (phase D spec §6.2, `advanceSkillForks`), not for a
 * model's `Agent` call: `general-purpose` is always available (the `Agent` tool and
 * `subagents.general` do not gate it), an unknown type falls back to it with a warning, and the
 * child records the invoked skill.
 */
export interface SkillForkDispatch {
  /** The invocation message's seq. */
  seq: number;
  /** The invocation record (`user_message.skill`), also put on the child's task message. */
  skill: NonNullable<EventPayload<"user_message">["skill"]>;
  /** Warnings decided when rendering the task (`SkillInvoker.renderTask`). */
  warnings: string[];
  /** The task for the sub-agent's effective definition (replaces `input.prompt`). */
  task: (child: AgentDefinition) => string;
}

/**
 * The depth of the run behind `ctx` below the root (agent map spec §6): 0 for a root
 * conversation's run, its parent's depth plus one for a sub-agent's.
 */
export const runDepth = (ctx: Pick<ToolStepContext, "parent">): number =>
  ctx.parent === undefined ? 0 : ctx.parent.depth + 1;

/** Idempotency key of the parent's `subagent_dispatched` event. */
export const dispatchedIdemKey = (runId: string, callId: string) =>
  `subagent_dispatched:${runId}:${callId}`;

/** What one dispatch writes, decided before its transaction. */
export interface DispatchPlan {
  childConversationId: string;
  agentType: string;
  source: RosterEntry["source"];
  /**
   * The child conversation's agent and its run's `agent_version`: the parent's for
   * general-purpose and templates, the dispatched agent's frozen version for an org agent (§5.5).
   */
  agentId: string;
  agentVersion: number;
  resumed: boolean;
  model: { provider: string; model: string };
  tierFallback: boolean;
}

/** What the dispatch transaction did. */
export type DispatchCommit =
  | {
      kind: "existing";
      childRunId: string;
      childConversationId: string;
      /** The call's logged result (null for a fork dispatch) and its seq, to notify. */
      result: { content: string; seq: number } | null;
    }
  | { kind: "stopped" }
  | { kind: "limit"; content: string }
  | { kind: "gate"; outcome: DispatchOutcome }
  | { kind: "written"; childRunId: string; childSeq: number; parentSeq: number; content: string };

/**
 * A sub-agent's task message, or (`message`) a `SendMessage` from its parent (agent map spec
 * §5.1: `dispatch.kind: "message"`, idempotent by the sending call, with the follow-up narrowing
 * the run it triggers uses).
 */
export const taskMessage = (
  ctx: ToolStepContext,
  callId: string,
  prompt: string,
  narrowed?: FollowUpNarrowing,
  /**
   * A fork invocation's record: the child's log then holds the invocation, so its `Skill`
   * is offered and resolves the invoked version (phase D).
   */
  skill?: SkillForkDispatch["skill"],
  message = false,
) => ({
  type: "user_message" as const,
  ...(message && { idemKey: sentMessageIdemKey(ctx.runId, callId) }),
  payload: {
    content: [{ type: "text" as const, text: prompt }],
    ...(skill !== undefined && { skill }),
    authorAccountId: ctx.accountId,
    dispatch: {
      parentConversationId: ctx.conversationId,
      parentRunId: ctx.runId,
      callId,
      ...(message && { kind: "message" as const }),
      ...(narrowed !== undefined && { narrowed }),
    },
  },
});

/** Idempotency key of a `SendMessage`'s `user_message` in the sub-agent's log. */
export const sentMessageIdemKey = (runId: string, callId: string): string =>
  `send_message:${runId}:${callId}`;

/**
 * The immediate `tool_result` of an `Agent` call (`agentStartedText`) or of a `SendMessage`
 * that started an idle sub-agent, idempotent by the call.
 */
export const resultEvent = (
  ctx: ToolStepContext,
  callId: string,
  toolKey: string,
  content: string,
) => ({
  type: "tool_result" as const,
  runId: ctx.runId,
  idemKey: `tool_result:${ctx.runId}:${callId}`,
  payload: { step: ctx.step, callId, toolKey, content, isError: false },
});
