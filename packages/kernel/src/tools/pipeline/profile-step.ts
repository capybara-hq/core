import type { ConversationApprovalProfile } from "../../conversations/approval-profile.js";
import type { EventPayload } from "../../conversations/events.js";
import type { CallPolicy, ResolvedTool } from "../registry.js";
import { askBindingHash, askDecisionOf } from "./helpers.js";
import { TOOL_AUTO_REASON } from "./messages.js";
import type {
  AskDecidedEvent,
  AskDecisionSource,
  AskRequest,
  PipelineRuntime,
  ProfileStepOutcome,
  ToolCall,
  ToolStepContext,
} from "./types.js";

export type AutoDecision = Extract<ProfileStepOutcome, { kind: "allow" }>["decision"];

export async function canAdmitRecordedProfile(
  runtime: Pick<PipelineRuntime, "deps" | "approvalProfile">,
  ctx: ToolStepContext,
  decision: AutoDecision,
): Promise<boolean> {
  const profiles = runtime.approvalProfile;
  if (profiles?.canAdmitRecorded === undefined) return true;
  try {
    return await profiles.canAdmitRecorded({
      orgId: ctx.orgId,
      rootConversationId: ctx.parent?.rootConversationId ?? ctx.conversationId,
      profile: decision.source === "full-access" ? "full-access" : "approve-for-me",
      revision: decision.revision,
    });
  } catch (error) {
    runtime.deps.log.warn("cannot check a recorded profile decision; asking the person", {
      conversationId: ctx.conversationId,
      error,
    });
    return false;
  }
}

/** Records an automatic decision once (R2) and announces it after the commit. */
async function recordAskDecision(
  runtime: Pick<PipelineRuntime, "deps" | "recordAskDecisionIn">,
  ctx: ToolStepContext,
  idemKey: string,
  payload: EventPayload<"tool_ask_decided">,
): Promise<AskDecidedEvent> {
  const { event, fresh } = await runtime.recordAskDecisionIn(ctx, idemKey, payload);
  if (fresh) await runtime.deps.eventLog.notify(ctx.conversationId, event.seq);
  return event;
}

async function resolveProfileSafely(
  runtime: Pick<PipelineRuntime, "deps">,
  profiles: Pick<ConversationApprovalProfile, "resolve">,
  ctx: ToolStepContext,
  callId: string,
  rootConversationId: string,
  requestedFor: string,
): Promise<Awaited<ReturnType<ConversationApprovalProfile["resolve"]>>> {
  try {
    return await profiles.resolve({ orgId: ctx.orgId, rootConversationId, requestedFor });
  } catch (err) {
    runtime.deps.log.warn("cannot read the conversation's permission profile; asking the person", {
      conversationId: ctx.conversationId,
      callId,
      err,
    });
    return null;
  }
}

async function decideByProfile(
  reviewer: NonNullable<PipelineRuntime["toolReview"]>,
  profile: string,
  ctx: ToolStepContext,
  rootConversationId: string,
  callId: string,
  tool: ResolvedTool,
  input: unknown,
  ask: AskRequest,
  callPolicy: CallPolicy | null,
): Promise<{ outcome: "allow" | "deny"; reason: string; source: AskDecisionSource } | "unsure"> {
  if (profile === "full-access") {
    return { outcome: "allow", reason: TOOL_AUTO_REASON, source: "full-access" };
  }
  const parent = ctx.parent;
  const verdict = await reviewer.review({
    orgId: ctx.orgId,
    rootConversationId,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    step: ctx.step,
    callId,
    accountId: ctx.accountId,
    signal: ctx.signal,
    toolKey: ask.toolKey,
    title: tool.spec.title ?? null,
    summary: callPolicy?.summary ?? null,
    input,
    inputSchema: tool.spec.inputSchema,
    // A sub-agent's review counts on its parent run, as the command review's does.
    ...(parent !== undefined && {
      parentRunId: parent.runId,
      ...(parent.budgetRunId !== undefined && { budgetRunId: parent.budgetRunId }),
    }),
    hookFacts: {
      accountId: ctx.accountId,
      agentId: ctx.agentId,
      agentVersion: ctx.agentVersion,
      conversationKind: ctx.conversationKind,
      parent:
        parent === undefined
          ? undefined
          : {
              conversationId: parent.conversationId,
              runId: parent.runId,
              callId: parent.callId,
            },
    },
  });
  if (verdict.decision === "ask") return "unsure";
  return { outcome: verdict.decision, reason: verdict.reason, source: "review-model" };
}

/**
 * The profile step (profiles govern every approval, R1-R3) of an ask `decide` returned for a call
 * no approval governs yet. It applies only to an ask addressed to the person (no role, the root
 * conversation's own owner), in an attended interactive chat, and for a tool that does not
 * itself require the person's interaction (D3); a call's secret fields are asked afterwards in a
 * secure input request whatever it decides (R4). Request approval asks; Auto allows; Approve for
 * me asks the review model, whose unsure answer asks the person. An `allow` or `deny` is recorded
 * once (`tool_ask_decided` and its audit row). A resumed call reuses an eligible allow or the
 * recorded deny. If the ceiling invalidates an allow, the person decides instead.
 */
export async function profileStep(
  runtime: Pick<PipelineRuntime, "deps" | "approvalProfile" | "toolReview" | "recordAskDecisionIn">,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  ask: AskRequest,
  callPolicy: CallPolicy | null,
): Promise<ProfileStepOutcome> {
  const asks: ProfileStepOutcome = { kind: "ask", unsure: false };
  const profiles = runtime.approvalProfile;
  const reviewer = runtime.toolReview;
  if (
    profiles === undefined ||
    reviewer === undefined ||
    ask.orgAskRevisions !== undefined ||
    ask.approverRole !== null ||
    ask.requestedFor === null ||
    ctx.unattended != null ||
    // A change of what the person consents to: they answer it themself, never their profile.
    callPolicy?.personDecides === true ||
    tool.spec.annotations?.requiresUserInteraction === true
  ) {
    return asks;
  }
  // Reuse the decision if its profile is still eligible. A ceiling change leaves started work alone.
  const bindingHash = askBindingHash(ask.toolKey, ask.specHash, call.input);
  const idemKey = `tool_ask_decided:${ctx.runId}:${call.id}:${bindingHash}`;
  const recorded = await runtime.deps.eventLog.findByIdem(ctx.conversationId, idemKey);
  if (recorded?.type === "tool_ask_decided") {
    const outcome = askDecisionOf(recorded);
    if (
      outcome.kind === "allow" &&
      !(await canAdmitRecordedProfile(runtime, ctx, outcome.decision))
    )
      return asks;
    return outcome;
  }
  const rootConversationId = ctx.parent?.rootConversationId ?? ctx.conversationId;
  const resolved = await resolveProfileSafely(
    runtime,
    profiles,
    ctx,
    call.id,
    rootConversationId,
    ask.requestedFor,
  );
  if (resolved === null || resolved.profile === "request-approval") return asks;
  const decision = await decideByProfile(
    reviewer,
    resolved.profile,
    ctx,
    rootConversationId,
    call.id,
    tool,
    input,
    ask,
    callPolicy,
  );
  if (decision === "unsure") return { kind: "ask", unsure: true };
  const fileSha256 = callPolicy?.file?.sha256;
  const event = await recordAskDecision(runtime, ctx, idemKey, {
    step: ctx.step,
    callId: call.id,
    toolKey: ask.toolKey,
    specHash: ask.specHash,
    bindingHash,
    outcome: decision.outcome,
    decisionSource: decision.source,
    reason: decision.reason,
    profileRevision: resolved.revision,
    ...(fileSha256 !== undefined && { fileSha256 }),
  });
  return askDecisionOf(event);
}
