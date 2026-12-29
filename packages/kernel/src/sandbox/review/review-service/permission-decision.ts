import type { PermissionCandidate } from "../../permission-call-types.js";
import { newReviewTag, runClassifier } from "../classifier.js";
import {
  approverForCrossing,
  crossingOfCandidate,
  ESCALATION_RETRY_HINT,
  escalationAskReason,
  isCredentialConsentRule,
  type PermissionApprover,
} from "../permission-candidate.js";
import { applySessionGrants, type ReviewResult, type RuleHit } from "../types.js";
import {
  allow,
  buildClassifierCallArgs,
  CREDENTIAL_READ_RULES,
  decidingHit,
  EXPANSION_ASK_REASON,
  REVIEW_REASONS,
  type ReviewCall,
  type ReviewInput,
  type ReviewRuntimeContext,
  type ReviewVerdict,
  SCOPE_ASK_RULES,
  withEscalation,
} from "./types.js";

export interface PermissionDecisionFacts {
  kind: "write" | "command" | "read";
  target: string;
  workspace: string;
  rootOf: () => Promise<string>;
}

/**
 * A command writing or linking outside the working directory with no proposal (only a
 * literal `cd <dir>` proposes a command's directory): no approval could let the enforced scope
 * run it, so it is refused now with what works instead.
 */
function checkCommandScopeDeny(
  input: ReviewInput & ReviewCall,
  result: ReviewResult,
  facts: PermissionDecisionFacts,
): ReviewVerdict | null {
  if (facts.kind !== "command" || input.permissionCandidate) return null;
  const commandScopeHit = result.hits.find((h) => h.outcome === "ask" && SCOPE_ASK_RULES.has(h.id));
  if (!commandScopeHit) return null;
  const retrySuffix = input.escalationAvailable
    ? `; ${ESCALATION_RETRY_HINT.trim().replace(/^If/, "if")}`
    : "";
  return {
    decision: "deny",
    by: "rule",
    rule: commandScopeHit.id,
    reason: `${commandScopeHit.reason.replace(/[.;]?\s*this needs approval\.?$/i, "")}, which this conversation's permission profile does not reach, and a command's own outside write cannot be approved inside the sandbox; write the file with Write or Edit (its directory can be approved), run the command after a literal \`cd\` into that directory, or keep it inside ${facts.workspace}${retrySuffix}`,
  };
}

/**
 * The consent cases: the fixed asks and the unsure findings (an interpreter's inline code, an
 * unparsed or uncovered line), which keep the profile's review. A read keeps only the
 * credential reads: the write rules (persistence, shell config) are no consent for a read.
 */
function filterConsentHits(
  hits: readonly RuleHit[],
  kind: PermissionDecisionFacts["kind"],
): RuleHit[] {
  return hits.filter((h) =>
    kind === "read"
      ? h.outcome === "ask" && CREDENTIAL_READ_RULES.has(h.id)
      : (h.outcome === "ask" && !SCOPE_ASK_RULES.has(h.id)) || h.outcome === "unsure",
  );
}

/** A task delegation settles the crossing only. Never consult session consents. */
function decideTaskCrossing(
  candidate: PermissionCandidate,
  consentHits: readonly RuleHit[],
): ReviewVerdict | null {
  const hit = consentHits.find((h) => h.outcome === "ask");
  if (hit) {
    return { decision: "ask", by: "rule", rule: hit.id, reason: hit.reason, approver: "task" };
  }
  if (consentHits.length === 0) {
    return {
      ...allow("The task delegation covers this crossing.", null),
      approver: "task",
      crossing: crossingOfCandidate(candidate),
    };
  }
  return null;
}

/**
 * Full access: the candidate's crossing is granted for this call within the ceilings the
 * candidate builder checked (issuance checks them again), and a sensitive-command consent
 * is skipped but recorded (with the crossing when there is one): the sandbox still holds
 * the protected paths.
 */
function decideFullAccess(
  candidate: PermissionCandidate | undefined,
  consentHits: readonly RuleHit[],
): ReviewVerdict {
  const skipped = [...new Set(consentHits.map((h) => h.id))].sort();
  if (candidate) {
    return {
      ...allow(
        "Full access grants this crossing within the device's limits.",
        consentHits[0]?.id ?? null,
      ),
      crossing: crossingOfCandidate(candidate),
      approver: "none",
      ...(skipped.length > 0 ? { sensitive: skipped } : {}),
    };
  }
  const consentHit = consentHits[0];
  if (consentHit) {
    return {
      ...allow(
        "Full access runs this sensitive command without asking; the sandbox still applies.",
        consentHit.id,
      ),
      crossing: "sensitive",
    };
  }
  return allow("The enforced operation scope covers this call without expansion.", null);
}

async function resolveSessionConsent(
  ctx: ReviewRuntimeContext,
  attended: boolean,
  consentHits: readonly RuleHit[],
  rootOf: () => Promise<string>,
): Promise<{ consent?: RuleHit | undefined; granted?: RuleHit | undefined }> {
  if (consentHits.length === 0) return {};
  // a session grant covers its own class only, and only while the person is there to have
  // given it (hardening spec R4, R6)
  const grants = attended ? await ctx.grantedRules(await rootOf()) : new Set<string>();
  const after = applySessionGrants({ outcome: "ask", hits: [...consentHits] }, (rule) =>
    grants.has(rule),
  );
  if (after.outcome === "ask" || after.outcome === "unsure") return { consent: after.hit };
  return { granted: after.hit };
}

function buildPermissionAskReason(
  escalation: PermissionCandidate["escalation"] | undefined,
  consent: RuleHit | undefined,
  scopeHit: RuleHit | undefined,
): string {
  // an escalation's one ask states both what it crosses and any sensitive consent it carries
  if (escalation) return escalationAskReason(escalation, consent?.reason);
  if (consent?.reason) return consent.reason;
  if (scopeHit?.reason) return `${scopeHit.reason} ${EXPANSION_ASK_REASON}`;
  return EXPANSION_ASK_REASON;
}

function fullAccessReviewContext(
  profile: ReviewInput["permissionProfile"],
  approver: PermissionApprover,
  subAgent: boolean,
  credentialConsent: boolean,
): { subAgent?: true; credential?: true } | undefined {
  if (profile !== "full-access" || approver !== "review-model") return undefined;
  return {
    ...(subAgent ? { subAgent: true as const } : {}),
    ...(credentialConsent ? { credential: true as const } : {}),
  };
}

function buildPermissionAsk(
  input: ReviewInput & ReviewCall,
  result: ReviewResult,
  facts: PermissionDecisionFacts,
  consent: RuleHit | undefined,
  approver: PermissionApprover,
): {
  ask: ReviewVerdict;
  escalation: PermissionCandidate["escalation"] | undefined;
  reason: string;
} {
  const candidate = input.permissionCandidate;
  const escalation =
    candidate?.scopeKind === "sandbox-escalation" ? candidate.escalation : undefined;
  const scopeHit =
    facts.kind === "read"
      ? undefined
      : result.hits.find((h) => h.outcome === "ask" && SCOPE_ASK_RULES.has(h.id));
  const rule = consent?.id ?? (candidate ? (scopeHit?.id ?? null) : null);
  const reason = buildPermissionAskReason(escalation, consent, scopeHit);
  const needsDelegation =
    candidate &&
    input.ownerDevice &&
    !input.delegated &&
    input.permissionProfile !== "request-approval";
  const ask: ReviewVerdict = {
    decision: "ask",
    by: "rule",
    rule,
    reason: needsDelegation ? `${reason} The device owner must approve this action.` : reason,
    approver,
    ...(needsDelegation && { approvalReason: "delegation_required" }),
  };
  return { ask, escalation, reason };
}

async function classifyPermissionDecision(
  ctx: ReviewRuntimeContext,
  input: ReviewInput & ReviewCall,
  params: {
    result: ReviewResult;
    facts: PermissionDecisionFacts;
    consent: RuleHit | undefined;
    approver: PermissionApprover;
    ask: ReviewVerdict;
    escalation: PermissionCandidate["escalation"] | undefined;
    reason: string;
    fullAccessReview: { subAgent?: true; credential?: true } | undefined;
  },
): Promise<ReviewVerdict> {
  if (!(await ctx.classifierMapped(input.orgId))) return params.ask;
  const candidate = input.permissionCandidate;
  const answer = await runClassifier(
    ctx.classifierDeps,
    buildClassifierCallArgs(input, {
      mode: input.mode,
      kind: params.facts.kind,
      text: params.facts.target,
      cwd: params.facts.workspace,
      ruleHits: params.result.hits,
      personMessages: await ctx.personMessages(await params.facts.rootOf()),
      tag: newReviewTag(),
      ...(candidate ? { permissionCandidate: candidate } : {}),
      ...(params.fullAccessReview ? { fullAccessReview: params.fullAccessReview } : {}),
    }),
  );
  // the review model's ask still shows the rule the person is asked about
  if (answer.decision === "ask") {
    return {
      ...params.ask,
      by: "classifier",
      reason: params.escalation ? withEscalation(params.reason, answer.reason) : answer.reason,
    };
  }
  return {
    decision: answer.decision,
    by: "classifier",
    reason: answer.reason,
    rule: null,
    approver: params.approver,
    // a sensitive command the review model allowed is recorded as that crossing, as a Full
    // access skip is
    ...(answer.decision === "allow" && !candidate && params.consent
      ? { crossing: "sensitive" as const }
      : {}),
  };
}

/**
 * The permission review of a managed call (permission operation contract, policy order), after
 * the fixed denies. The profile only chooses who approves ({@link approverForCrossing}): under
 * Full access nobody does (the candidate's crossing is granted within the device's ceilings, a
 * sensitive-command consent is skipped, both recorded), except a sub-agent's escalation, which
 * goes to the review model. Request approval and Approve for me keep the sensitive-command consent
 * (the fixed asks: sudo, credentials, persistent changes, force push, ...), which comes before any
 * reach. A call with neither a consent ask nor a proposed expansion runs under the enforced base
 * scope with no review. Otherwise Request approval asks the person and Approve for me asks the
 * review model (an ask when it is not configured, unsure or failing; its deny is never an
 * approval). The scope asks of the rules (a write or link outside the workspace) are not consent:
 * the proposed expansion carries them, and without one the enforced scope decides. An ask keeps
 * its rule id.
 */
export async function decidePermission(
  ctx: ReviewRuntimeContext,
  input: ReviewInput & ReviewCall,
  result: ReviewResult,
  facts: PermissionDecisionFacts,
): Promise<ReviewVerdict> {
  const scopeDeny = checkCommandScopeDeny(input, result, facts);
  if (scopeDeny) return scopeDeny;

  const consentHits = filterConsentHits(result.hits, facts.kind);
  const candidate = input.permissionCandidate;
  const taskCrossing = Boolean(
    input.taskApproval && candidate && input.delegated && !input.attended,
  );
  if (taskCrossing && candidate) {
    const taskVerdict = decideTaskCrossing(candidate, consentHits);
    if (taskVerdict) return taskVerdict;
  }

  const subAgent = input.parentRunId !== undefined;
  const credentialConsent = consentHits.some((h) => isCredentialConsentRule(h.id));
  // who decides (approval-only profiles design, "Profiles"): under Full access an escalation a
  // sub-agent asks for, or one carrying a credential consent, goes to the review model; the fixed
  // denies were evaluated before this
  const approver: PermissionApprover = taskCrossing
    ? "task"
    : approverForCrossing({
        profile: input.permissionProfile ?? "approve-for-me",
        crossing: candidate ? crossingOfCandidate(candidate) : "sensitive",
        subAgent,
        credentialConsent,
        owner: input.ownerDevice ?? false,
        delegated: input.delegated ?? false,
      });

  if (approver === "none") return decideFullAccess(candidate, consentHits);

  const { consent, granted } = await resolveSessionConsent(
    ctx,
    input.attended,
    consentHits,
    facts.rootOf,
  );
  if (!consent && !candidate) {
    if (granted) return allow(REVIEW_REASONS.sessionGrant, granted.id);
    // the rule table's allow, when it has one, says why; the enforced scope covers the rest
    const allowed = result.outcome === "allow" ? decidingHit(result.hits, "allow") : undefined;
    return allowed
      ? allow(allowed.reason, allowed.id)
      : allow("The enforced operation scope covers this call without expansion.", null);
  }

  const { ask, escalation, reason } = buildPermissionAsk(input, result, facts, consent, approver);
  if (approver === "person") return ask;

  return classifyPermissionDecision(ctx, input, {
    result,
    facts,
    consent,
    approver,
    ask,
    escalation,
    reason,
    fullAccessReview: fullAccessReviewContext(
      input.permissionProfile,
      approver,
      subAgent,
      credentialConsent,
    ),
  });
}
