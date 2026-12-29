import {
  newReviewTag,
  REVIEW_ASK_REASON,
  type ReviewClassifierInput,
  runClassifier,
} from "../classifier.js";
import { approverForCrossing, type PermissionApprover } from "../permission-candidate.js";
import {
  allow,
  buildClassifierCallArgs,
  type DeviceServiceReviewInput,
  LOOPBACK_FULL_ACCESS_REASON,
  LOOPBACK_UNATTENDED_WHY,
  type LoopbackPortReviewInput,
  loopbackAskReason,
  loopbackRefusedReason,
  type ReviewRuntimeContext,
  type ReviewVerdict,
  SITE_ACCESS_ACTION_TEXT,
  SITE_ACCESS_FULL_ACCESS_REASON,
  type SiteAccessReviewInput,
  withEscalation,
} from "./types.js";

/**
 * The review of one loopback port request (browser loopback port grants), decided like the
 * outside-sandbox crossing ({@link approverForCrossing}): Full access grants it by itself within
 * the device's ceilings (the caller checked them), except a sub-agent's request, which goes to
 * the review model; Approve for me asks the review model (an ask when none is mapped, unsure or
 * failing); Request approval asks the person. The review model reads the person's messages of
 * the root conversation. An unattended run or a `refusal` is a deny before any approver. The
 * review model's deny stays a deny (no person is asked), as for an escalation. Never throws: a
 * failure is an ask.
 */
export async function reviewLoopbackPort(
  ctx: ReviewRuntimeContext,
  input: LoopbackPortReviewInput,
): Promise<ReviewVerdict & { approver: PermissionApprover }> {
  const subAgent = input.parentRunId !== undefined;
  const approver = approverForCrossing({
    profile: input.profile,
    crossing: "loopback-port",
    subAgent,
  });
  // refused before the approver: no profile grants what the device or the run cannot allow
  const why = !input.attended ? LOOPBACK_UNATTENDED_WHY : input.refusal || null;
  if (why !== null) {
    return {
      decision: "deny",
      by: "rule",
      rule: null,
      reason: loopbackRefusedReason(input.port, why),
      approver,
    };
  }
  if (approver === "none") {
    return { ...allow(LOOPBACK_FULL_ACCESS_REASON, null), crossing: "loopback-port", approver };
  }
  const statement = loopbackAskReason(input.port, input.database);
  if (approver === "person") {
    return { decision: "ask", by: "rule", rule: null, reason: statement, approver };
  }
  return classifyDeviceService(ctx, input, statement, {
    kind: "loopback-port",
    text: `${input.service} → ${input.url ?? `127.0.0.1:${input.port}`}`,
    loopback: {
      service: input.service,
      port: input.port,
      url: input.url,
      database: input.database,
    },
  });
}

/** Review one eligible site's action against the person's intent and the effective profile. */
export async function reviewSiteAccess(
  ctx: ReviewRuntimeContext,
  input: SiteAccessReviewInput,
): Promise<ReviewVerdict & { approver: PermissionApprover }> {
  const action = SITE_ACCESS_ACTION_TEXT[input.action];
  const statement = `The browser asks to ${action} on ${input.origin} using the person's signed-in session.`;
  if (!input.attended || input.refusal) {
    return {
      decision: "deny",
      by: "rule",
      rule: null,
      reason: !input.attended
        ? `${statement} An unattended run cannot get the person's approval.`
        : `${statement} ${input.refusal}`,
      approver: "person",
    };
  }
  const approver = approverForCrossing({
    profile: input.profile,
    crossing: "site-access",
    subAgent:
      input.parentRunId !== undefined ||
      input.parent !== undefined ||
      input.conversationKind === "subagent",
  });
  if (approver === "none") {
    return { ...allow(SITE_ACCESS_FULL_ACCESS_REASON, null), crossing: "site-access", approver };
  }
  if (approver === "person") {
    return { decision: "ask", by: "rule", rule: null, reason: statement, approver };
  }
  return classifyDeviceService(ctx, input, statement, {
    kind: "site-access",
    text: input.detail,
    siteAccess: { origin: input.origin, action: input.action },
  });
}

async function classifyDeviceService(
  ctx: ReviewRuntimeContext,
  input: DeviceServiceReviewInput,
  statement: string,
  subject: Pick<ReviewClassifierInput, "kind" | "text" | "loopback" | "siteAccess">,
): Promise<ReviewVerdict & { approver: "review-model" }> {
  const ask = {
    decision: "ask" as const,
    by: "rule" as const,
    rule: null,
    reason: statement,
    approver: "review-model" as const,
  };
  try {
    if (!(await ctx.classifierMapped(input.orgId))) return ask;
    const root = await ctx.rootConversationOf(input.orgId, input.conversationId);
    const answer = await runClassifier(
      ctx.classifierDeps,
      buildClassifierCallArgs(input, {
        mode: "auto",
        ...subject,
        cwd: "",
        ruleHits: [],
        personMessages: await ctx.personMessages(root),
        tag: newReviewTag(),
        ...(input.profile === "full-access" && {
          fullAccessReview: { subAgent: true as const },
        }),
      }),
    );
    // the review model's ask keeps the statement first, as an escalation's does
    if (answer.decision === "ask") {
      return { ...ask, by: "classifier", reason: withEscalation(statement, answer.reason) };
    }
    return {
      decision: answer.decision,
      by: "classifier",
      reason: answer.reason,
      rule: null,
      approver: "review-model",
    };
  } catch (err) {
    // fail closed: a review that could not run is an ask, never an allow
    if (subject.kind === "site-access") {
      ctx.log.warn("site access review failed; asking", {
        conversationId: input.conversationId,
        callId: input.callId,
      });
      return ask;
    }
    ctx.log.warn("loopback port review failed; asking", {
      conversationId: input.conversationId,
      callId: input.callId,
      err,
    });
    return { ...ask, reason: withEscalation(statement, REVIEW_ASK_REASON) };
  }
}
