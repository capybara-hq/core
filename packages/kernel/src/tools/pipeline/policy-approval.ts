import { unattendedRules } from "../../automations/unattended.js";
import { withTransactionFencePrelude } from "../../infra/database/transaction-host.js";
import { roleAtLeast } from "../../orgs/roles.js";
import type { WaitingFor } from "../../runtime/loop.js";
import type { ApprovalRecord } from "../approvals.service.js";
import { canonicalJson } from "../canonical-json.js";
import { readOrgToolPolicy } from "../org-tool-policies.js";
import type { CallPolicy, ResolvedTool } from "../registry.js";
import {
  approvalAuthorization,
  approvalHours,
  approvalWait,
  refusalText,
  sameOrgAsk,
} from "./helpers.js";
import {
  APPROVAL_CANCELLED_TEXT,
  deniedText,
  PERSON_DECIDES_UNATTENDED_TEXT,
  PERSON_FIELDS_ROLE_TEXT,
  PERSON_FIELDS_UNATTENDED_TEXT,
  PERSON_ONLY_ROLE_TEXT,
  PERSON_ONLY_UNATTENDED_TEXT,
  secureInputCancelledText,
  secureInputExpiredText,
  toolReviewDeniedText,
  unavailableText,
  withLeakedOnCard,
} from "./messages.js";
import { type AutoDecision, canAdmitRecordedProfile, profileStep } from "./profile-step.js";
import { lastAttempt } from "./recovery.js";
import {
  type AskRequest,
  type Authorization,
  OrgToolDenied,
  OrgToolPolicyChanged,
  type PipelineRuntime,
  type PolicyDecision,
  type ToolCall,
  type ToolStepContext,
} from "./types.js";

export type { AutoDecision } from "./profile-step.js";

/** Take the organization authority before the transaction's durable start. */
export function withOrgToolAdmission<T>(
  runtime: Pick<PipelineRuntime, "deps" | "permissionLocks" | "approvalProfile">,
  ctx: ToolStepContext,
  tool: ResolvedTool,
  policyKey: string,
  input: unknown,
  approval: ApprovalRecord | null,
  automatic: AutoDecision | undefined,
  commit: () => Promise<T>,
): Promise<T> {
  const locks = runtime.permissionLocks;
  const recheck = async () => {
    const db = runtime.deps.db;
    // Stabilize the recorded approver's membership before taking the authority lock.
    const member =
      approval?.status === "approved" &&
      approval.orgAskRevisions !== undefined &&
      approval.decidedBy !== null
        ? await db
            .selectFrom("memberships")
            .select("role")
            .where("org_id", "=", ctx.orgId)
            .where("account_id", "=", approval.decidedBy)
            .$if(locks !== undefined, (query) => query.forShare())
            .executeTakeFirst()
        : undefined;
    await locks?.acquire({ orgId: ctx.orgId }, { kind: "admit" });
    const unattended = unattendedRules(ctx.unattended);
    const current = await readOrgToolPolicy(db, ctx.orgId, tool.key, policyKey, unattended);
    if (current.policy === "deny") throw new OrgToolDenied();
    if (automatic !== undefined && !(await canAdmitRecordedProfile(runtime, ctx, automatic))) {
      throw new OrgToolPolicyChanged();
    }
    if (current.policy !== "ask") return;
    verifyOrgAskApproval(ctx, tool, policyKey, input, approval, current.revisions, member);
  };
  return locks === undefined
    ? recheck().then(commit)
    : withTransactionFencePrelude(recheck, commit);
}

function verifyOrgAskApproval(
  ctx: ToolStepContext,
  tool: ResolvedTool,
  policyKey: string,
  input: unknown,
  approval: ApprovalRecord | null,
  revisions: AskRequest["orgAskRevisions"],
  member: { role: import("../../orgs/roles.js").OrgRole } | undefined,
): void {
  if (
    approval?.status !== "approved" ||
    approval.toolKey !== policyKey ||
    approval.specHash !== tool.specHash ||
    approval.scope !== "once" ||
    approval.decidedBy === null ||
    !sameOrgAsk(approval.orgAskRevisions, revisions) ||
    canonicalJson(approval.input) !== canonicalJson(input ?? {})
  ) {
    throw new OrgToolPolicyChanged();
  }
  if (!member) throw new OrgToolDenied();
  if (approval.requestedFor === null) {
    if (
      approval.approverRole === null ||
      approval.decidedBy === ctx.accountId ||
      !roleAtLeast(member.role, approval.approverRole)
    ) {
      throw new OrgToolDenied();
    }
    return;
  }
  if (approval.decidedBy !== approval.requestedFor) throw new OrgToolDenied();
  if (tool.requiredRole !== undefined && !roleAtLeast(member.role, tool.requiredRole)) {
    throw new OrgToolPolicyChanged();
  }
}

/**
 * The secure input of a call with person fields (R4): the latest request of the call, bound like
 * an approval to the definition and the raw input it was made for. None, or a submitted one made
 * for another definition or input, asks again; a pending one waits. A cancel, an expiry or a
 * stopped run ends the call with nothing run; a submitted one returns its id, which the tool
 * reads the sealed values by. The request goes to the run's person, who alone may submit it.
 */
export async function resolveSecureInput(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  policyKey: string,
  personFields: NonNullable<CallPolicy["personFields"]>,
): Promise<
  | { kind: "wait"; wait: WaitingFor }
  | { kind: "refused"; text: string }
  | { kind: "submitted"; id: string }
> {
  let si = await runtime.deps.approvals.secureInputForCall(ctx.runId, call.id);
  const current =
    si !== null &&
    si.specHash === tool.specHash &&
    canonicalJson(si.input) === canonicalJson(call.input ?? {});
  // Only a submitted request is re-asked when stale: a pending one keeps waiting (the person
  // still sees and may submit it; the stale check then asks again), and a cancelled or expired
  // one ends the call, as a decided approval keeps governing its call.
  if (si === null || (si.status === "approved" && !current)) {
    si = await runtime.deps.approvals.requestSecureInput({
      attempt: (await lastAttempt(runtime, ctx.runId, call.id)) + 1,
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      step: ctx.step,
      callId: call.id,
      toolKey: policyKey,
      specHash: tool.specHash,
      connectorId: tool.source.kind === "connector" ? tool.source.connectorId : null,
      input: call.input,
      requestedFor: ctx.accountId,
      target: personFields.target,
      personFields: personFields.fields,
    });
  }
  switch (si.status) {
    case "pending":
      return { kind: "wait", wait: approvalWait(si) };
    case "approved":
      return { kind: "submitted", id: si.id };
    case "denied":
      return {
        kind: "refused",
        text: withLeakedOnCard(secureInputCancelledText(si.id), si.leakedFields),
      };
    case "expired":
      // The request's own wait (creation to expiry), not the current config.
      return {
        kind: "refused",
        text: withLeakedOnCard(secureInputExpiredText(si.id, approvalHours(si)), si.leakedFields),
      };
    default:
      return {
        kind: "refused",
        text: withLeakedOnCard(APPROVAL_CANCELLED_TEXT, si.leakedFields),
      };
  }
}

export type PolicyApprovalOutcome =
  | { kind: "fail"; content: string }
  | { kind: "wait"; wait: WaitingFor }
  | {
      kind: "allow";
      policyKey: string;
      policyTool: ResolvedTool;
      decision: PolicyDecision;
      approval: ApprovalRecord | null;
      approvedHere: boolean;
      auto: AutoDecision | undefined;
      authorization: Authorization;
      secureInputId: string | undefined;
    };

function buildCallAuthorization(
  approval: ApprovalRecord | null,
  approvedHere: boolean,
  auto: AutoDecision | undefined,
  decision: PolicyDecision,
): Authorization {
  if (approval?.status === "approved" && approvedHere) return approvalAuthorization(approval);
  if (auto !== undefined) {
    return { decisionSource: auto.source, profileRevision: auto.revision, decisionSeq: auto.seq };
  }
  if (typeof decision === "object" && "grant" in decision) return { grant: decision.grant };
  return { policy: "allow" };
}

function unattendedPersonRefusal(callPolicy: CallPolicy | null): string | null {
  const personFields = callPolicy?.personFields;
  const personOnly = callPolicy?.personOnly === true;
  if (personFields === undefined && !personOnly) return null;
  if (personFields !== undefined) return PERSON_FIELDS_UNATTENDED_TEXT;
  if (callPolicy?.personDecides === true) return PERSON_DECIDES_UNATTENDED_TEXT;
  return PERSON_ONLY_UNATTENDED_TEXT;
}

function isOrgAskChanged(
  approval: ApprovalRecord | null,
  liveAsk: AskRequest | undefined,
  policyKey: string,
  specHash: string,
  rawInput: unknown,
): boolean {
  if (approval === null) return false;
  if (!sameOrgAsk(approval.orgAskRevisions, liveAsk?.orgAskRevisions)) return true;
  if (liveAsk?.orgAskRevisions === undefined) return false;
  return (
    approval.toolKey !== policyKey ||
    approval.specHash !== specHash ||
    approval.requestedFor !== liveAsk.requestedFor ||
    approval.approverRole !== liveAsk.approverRole ||
    canonicalJson(approval.input) !== canonicalJson(rawInput ?? {})
  );
}

function applyPersonConstraints(
  ctx: ToolStepContext,
  tool: ResolvedTool,
  policyKey: string,
  callPolicy: CallPolicy | null,
  decision: PolicyDecision,
): { ok: true; decision: PolicyDecision } | { ok: false; content: string } {
  const personFields = callPolicy?.personFields;
  const personOnly = callPolicy?.personOnly === true;
  if (!personOnly && personFields === undefined) return { ok: true, decision };
  let adjusted = decision;
  // R6: a call only the person may confirm is always their own ask, never a grant or an `allow`.
  if (
    personOnly &&
    (adjusted === "allow" || (typeof adjusted === "object" && "grant" in adjusted))
  ) {
    adjusted = {
      ask: {
        toolKey: policyKey,
        specHash: tool.specHash,
        connectorId: tool.source.kind === "connector" ? tool.source.connectorId : null,
        requestedFor: ctx.accountId,
        approverRole: null,
        policy: "fixed",
      },
    };
  }
  // R5: only the person the run works for types the values or reads the result; a role
  // escalation cannot ask them.
  if (typeof adjusted === "object" && "ask" in adjusted && adjusted.ask.requestedFor === null) {
    return {
      ok: false,
      content: personFields !== undefined ? PERSON_FIELDS_ROLE_TEXT : PERSON_ONLY_ROLE_TEXT,
    };
  }
  return { ok: true, decision: adjusted };
}

async function resolvePolicyDecision(
  runtime: Pick<PipelineRuntime, "decide" | "recordMissingGrant">,
  ctx: ToolStepContext,
  tool: ResolvedTool,
  policyKey: string,
  callPolicy: CallPolicy | null,
): Promise<
  { ok: false; content: string } | { ok: true; policyTool: ResolvedTool; decision: PolicyDecision }
> {
  // The step caches specs, but a previous tool in this step may have outlived a revocation.
  const silentDefault = tool.silentDefault;
  const policyTool = silentDefault
    ? {
        ...tool,
        defaultPolicy: (await silentDefault.confirm()) ? ("allow" as const) : ("ask" as const),
      }
    : tool;
  const rawDecision = await runtime.decide(policyTool, ctx.agent, {
    orgId: ctx.orgId,
    accountId: ctx.accountId,
    agentId: ctx.agentId,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    ...(ctx.parent !== undefined && {
      parentConversationId: ctx.parent.conversationId,
      rootConversationId: ctx.parent.rootConversationId,
      ...(ctx.parent.otherAgent !== undefined && { parentAgentDiffers: ctx.parent.otherAgent }),
    }),
    callPolicy,
    ...(ctx.unattended != null && { unattended: ctx.unattended }),
  });
  if (rawDecision === "deny") {
    return { ok: false, content: deniedText(tool.key, callPolicy?.key) };
  }
  if (typeof rawDecision === "object" && "refused" in rawDecision) {
    if (rawDecision.missingGrant !== undefined && ctx.unattended != null) {
      await runtime.recordMissingGrant(ctx.unattended.taskRunId, rawDecision.missingGrant);
    }
    return { ok: false, content: rawDecision.refused };
  }
  if (typeof rawDecision === "object" && "unavailable" in rawDecision) {
    return { ok: false, content: unavailableText(tool.key, rawDecision.unavailable) };
  }
  const checked = applyPersonConstraints(ctx, tool, policyKey, callPolicy, rawDecision);
  if (!checked.ok) return checked;
  return { ok: true, policyTool, decision: checked.decision };
}

/**
 * Evaluates policy, person constraints, approval matching/requesting, the profile step, and
 * secure input for a single tool call.
 */
export async function evaluatePolicyAndApproval(
  runtime: Pick<
    PipelineRuntime,
    | "deps"
    | "decide"
    | "approvalProfile"
    | "toolReview"
    | "recordMissingGrant"
    | "recordAskDecisionIn"
  >,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  callPolicy: CallPolicy | null,
): Promise<PolicyApprovalOutcome> {
  // A deny with a reason (e.g. an unavailable operation): the reason is the tool error.
  if (callPolicy?.policy === "deny" && callPolicy.denyReason !== undefined) {
    return { kind: "fail", content: callPolicy.denyReason };
  }
  const policyKey = callPolicy?.key ?? tool.key;
  if (unattendedRules(ctx.unattended)) {
    const refused = unattendedPersonRefusal(callPolicy);
    if (refused !== null) return { kind: "fail", content: refused };
  }
  const decided = await resolvePolicyDecision(runtime, ctx, tool, policyKey, callPolicy);
  if (!decided.ok) return { kind: "fail", content: decided.content };
  const { policyTool, decision } = decided;

  const resolvedApproval = await settleCallApproval(
    runtime,
    ctx,
    call,
    tool,
    input,
    policyKey,
    callPolicy,
    decision,
  );
  if (resolvedApproval.kind !== "continue") return resolvedApproval;

  // Secure input (profiles govern every approval, R4): once the call's consent is settled,
  // the person enters the call's secret fields under every profile, before the command review.
  let secureInputId: string | undefined;
  if (callPolicy?.personFields !== undefined) {
    const secured = await resolveSecureInput(
      runtime,
      ctx,
      call,
      tool,
      policyKey,
      callPolicy.personFields,
    );
    if (secured.kind === "wait") return secured;
    if (secured.kind === "refused") return { kind: "fail", content: secured.text };
    secureInputId = secured.id;
  }

  const authorization = buildCallAuthorization(
    resolvedApproval.approval,
    resolvedApproval.approvedHere,
    resolvedApproval.auto,
    decision,
  );
  return {
    kind: "allow",
    policyKey,
    policyTool,
    decision,
    approval: resolvedApproval.approval,
    approvedHere: resolvedApproval.approvedHere,
    auto: resolvedApproval.auto,
    authorization,
    secureInputId,
  };
}

async function settleCallApproval(
  runtime: Pick<PipelineRuntime, "deps" | "approvalProfile" | "toolReview" | "recordAskDecisionIn">,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  policyKey: string,
  callPolicy: CallPolicy | null,
  decision: PolicyDecision,
): Promise<
  | { kind: "fail"; content: string }
  | { kind: "wait"; wait: WaitingFor }
  | {
      kind: "continue";
      approval: ApprovalRecord | null;
      approvedHere: boolean;
      auto: AutoDecision | undefined;
    }
> {
  // Check for an existing approval (resume); otherwise request one when decision is `ask`
  // (without writing `tool_call_started` since execution has not started yet).
  let approval = await runtime.deps.approvals.forCall(ctx.runId, call.id);
  const liveAsk = typeof decision === "object" && "ask" in decision ? decision.ask : undefined;
  const orgAskChanged = isOrgAskChanged(approval, liveAsk, policyKey, tool.specHash, call.input);
  const supersedesOrgAsk = orgAskChanged ? approval?.id : undefined;
  if (orgAskChanged || approval?.status === "superseded") approval = null;
  // An approval binds the exact spec and input it showed (Platform tool spec §6.3).
  const approvedHere =
    approval?.status === "approved" &&
    approval.specHash === tool.specHash &&
    (liveAsk?.orgAskRevisions === undefined ||
      (approval.scope === "once" && approval.decidedBy !== null)) &&
    canonicalJson(approval.input) === canonicalJson(call.input ?? {});
  const stale = approval?.status === "approved" && !approvedHere;

  // Profile step (profiles govern every approval, R1-R3): an ask addressed to the person with no
  // governing approval yet is decided by the conversation's profile.
  let auto: AutoDecision | undefined;
  let reviewUnsure = false;
  if ((!approval || stale) && liveAsk !== undefined) {
    const step = await profileStep(runtime, ctx, call, tool, input, liveAsk, callPolicy);
    if (step.kind === "deny") return { kind: "fail", content: toolReviewDeniedText(step.reason) };
    if (step.kind === "allow") auto = step.decision;
    else reviewUnsure = step.unsure;
  }
  if ((!approval || stale) && auto === undefined && liveAsk !== undefined) {
    approval = await requestToolApproval(
      runtime,
      ctx,
      call,
      policyKey,
      liveAsk,
      callPolicy,
      supersedesOrgAsk,
      reviewUnsure,
    );
  }
  if (approval && approval.status !== "approved") {
    const refused = refusalText(approval);
    return refused === null
      ? { kind: "wait", wait: approvalWait(approval) }
      : { kind: "fail", content: refused };
  }
  return { kind: "continue", approval, approvedHere, auto };
}

async function requestToolApproval(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  call: ToolCall,
  policyKey: string,
  ask: AskRequest,
  callPolicy: CallPolicy | null,
  supersedesOrgAsk: string | undefined,
  reviewUnsure: boolean,
): Promise<ApprovalRecord> {
  const needsDetail =
    callPolicy?.file !== undefined || reviewUnsure || ask.orgAskRevisions !== undefined;
  return runtime.deps.approvals.request({
    // After every earlier request of the call, whatever its kind (attempts share one key).
    attempt: (await lastAttempt(runtime, ctx.runId, call.id)) + 1,
    orgId: ctx.orgId,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    step: ctx.step,
    callId: call.id,
    toolKey: policyKey,
    specHash: ask.specHash,
    connectorId: ask.connectorId,
    input: call.input,
    requestedFor: ask.requestedFor,
    approverRole: ask.approverRole,
    policy: ask.policy,
    ...(callPolicy?.summary !== undefined && { summary: callPolicy.summary }),
    ...(supersedesOrgAsk !== undefined && { supersedesOrgAsk }),
    ...((ask.orgAskRevisions !== undefined || (callPolicy !== null && !callPolicy.remember)) && {
      scopes: ["once"],
    }),
    ...(needsDetail && {
      detail: {
        ...(callPolicy?.file !== undefined && { file: callPolicy.file }),
        ...(reviewUnsure && { reviewUnsure: true as const }),
        ...(ask.orgAskRevisions !== undefined && { orgAskRevisions: ask.orgAskRevisions }),
      },
    }),
  });
}
