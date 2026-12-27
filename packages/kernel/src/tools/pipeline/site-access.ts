import { unattendedRules } from "../../automations/unattended.js";
import type { AppendEvent } from "../../conversations/event-log.js";
import {
  type ReportedSiteAccess,
  siteAccessDetailHash,
  siteAccessInstallActive,
} from "../../device-access/site-access-request.js";
import type { WaitingFor } from "../../runtime/loop.js";
import { permissionScopeHash } from "../../sandbox/permission-facts.js";
import { clipKept, MAX_NETWORK_ASKS_PER_RUN } from "../network-asks.js";
import type { ResolvedTool } from "../registry.js";
import { approvalWait, reviewParentOf, siteReviewIdemKey } from "./helpers.js";
import { keptContent } from "./presentation.js";
import type {
  CallAudit,
  KeptToolResultWithText,
  PipelineRuntime,
  SiteRerun,
  ToolCall,
  ToolStepContext,
} from "./types.js";

type SiteAccessRuntime = Pick<
  PipelineRuntime,
  | "deps"
  | "config"
  | "permissionAuthority"
  | "siteGrants"
  | "extensions"
  | "siteAccessAuthority"
  | "recordLoopbackReview"
  | "writeResultIn"
>;

export type SiteAccessOutcome =
  | { kind: "write"; note: string }
  | { kind: "wait"; wait: WaitingFor }
  | { kind: "rerun"; site: SiteRerun };

export async function siteReviewFacts(
  runtime: Pick<PipelineRuntime, "deps" | "permissionAuthority" | "siteAccessAuthority">,
  ctx: ToolStepContext,
  callId: string,
  deviceId: string,
) {
  const authority = runtime.permissionAuthority;
  if (!authority) return null;
  return authority
    .previewCall(
      {
        orgId: ctx.orgId,
        deviceId,
        holderConversationId: ctx.conversationId,
        actor: { accountId: ctx.accountId, conversationId: ctx.conversationId, runId: ctx.runId },
        authority: runtime.siteAccessAuthority(ctx),
      },
      { runId: ctx.runId, callId },
      ctx.signal,
      "site-access",
    )
    .catch((err: unknown) => {
      ctx.signal.throwIfAborted();
      runtime.deps.log.warn("Site access facts unavailable", { runId: ctx.runId, callId, err });
      return null;
    });
}

export async function siteRetryAllowed(
  runtime: Pick<
    PipelineRuntime,
    "deps" | "permissionAuthority" | "extensions" | "siteAccessAuthority"
  >,
  ctx: ToolStepContext,
  callId: string,
  tool: ResolvedTool,
  input: unknown,
  site: SiteRerun,
): Promise<boolean> {
  if (
    tool.source.kind !== "plugin" ||
    ctx.ownerAccountId !== ctx.accountId ||
    unattendedRules(ctx.unattended)
  ) {
    return false;
  }
  const plugin = tool.source.plugin;
  const instance = runtime.extensions?.current(plugin);
  if (
    instance?.manifest.permissions?.deviceAccess?.siteAccess !== true ||
    !(await siteAccessInstallActive(runtime.deps.db, plugin, instance.sha256))
  ) {
    return false;
  }
  const device = await runtime.deps.devices?.reviewFacts(
    ctx.orgId,
    ctx.parent?.rootConversationId ?? ctx.conversationId,
    ctx.conversationId,
  );
  if (device?.deviceId !== site.deviceId || device.ownerAccountId !== ctx.accountId) return false;
  const facts = await siteReviewFacts(runtime, ctx, callId, site.deviceId);
  if (facts === null || facts.unattended) return false;
  const binding = site.binding;
  if (binding === undefined) return site.approval.source === "human";
  return (
    binding.resolvedInputHash === permissionScopeHash(input) &&
    facts.rootConversationId === binding.rootConversationId &&
    facts.profile === binding.profile &&
    facts.profileRevision === binding.profileRevision &&
    facts.scopeRevision === binding.scopeRevision &&
    facts.authorityRevision === binding.authorityRevision
  );
}

export async function siteRerunOf(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  callId: string,
): Promise<SiteRerun | null> {
  const event = await runtime.deps.eventLog.findByIdem(
    ctx.conversationId,
    siteReviewIdemKey(ctx.runId, callId),
  );
  if (event?.type !== "permission_reviewed") return null;
  const { site, outcome, decisionSource, binding } = event.payload;
  if (
    outcome !== "allow" ||
    site === undefined ||
    (decisionSource !== "review-model" && decisionSource !== "full-access")
  ) {
    return null;
  }
  return {
    attempt: site.attempt,
    toolSpecHash: binding.specHash,
    callInputHash: binding.callInputHash,
    deviceId: binding.deviceId,
    binding,
    approval: {
      action: site.action,
      origin: site.origin,
      detailSha256: site.detailSha256,
      source: decisionSource,
    },
  };
}

function siteDecisionSource(verdict: {
  approver?: string;
  by: "rule" | "classifier";
}): "full-access" | "review-model" | "rule" {
  if (verdict.approver === "none") return "full-access";
  if (verdict.by === "classifier") return "review-model";
  return "rule";
}

export async function handleSiteAccess(
  runtime: SiteAccessRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  report: ReportedSiteAccess,
  attempt: number,
  kept: KeptToolResultWithText,
  pre: readonly AppendEvent[],
  callAudit: CallAudit,
  rerunning: SiteRerun | undefined,
): Promise<SiteAccessOutcome> {
  const write = (note: string): SiteAccessOutcome => ({ kind: "write", note });
  if (
    rerunning !== undefined ||
    (await runtime.deps.eventLog.findByIdem(
      ctx.conversationId,
      siteReviewIdemKey(ctx.runId, call.id),
    ))
  ) {
    return write(
      "The approved site action no longer matches the active page. It did not run. Call the tool again to review the current page.",
    );
  }
  if (
    ctx.ownerAccountId !== ctx.accountId ||
    tool.source.kind !== "plugin" ||
    tool.source.plugin !== report.extension ||
    !runtime.siteGrants
  ) {
    return write("Site access is available only to the conversation's owner on their device.");
  }
  const facts = await siteReviewFacts(runtime, ctx, call.id, report.deviceId);
  if (facts === null) return write("Site access could not be verified. It did not run.");
  if (facts.unattended) {
    return write(
      "This site action needs the user's approval, which an unattended run cannot get. It did not run. Use browser_snapshot or browser_network to read the page.",
    );
  }
  const verdict = await runtime.deps.review?.reviewSiteAccess?.({
    orgId: ctx.orgId,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    step: ctx.step,
    callId: call.id,
    signal: ctx.signal,
    accountId: ctx.accountId,
    agentId: ctx.agentId,
    agentVersion: ctx.agentVersion,
    conversationKind: ctx.conversationKind,
    ...reviewParentOf(ctx.parent),
    profile: facts.profile,
    attended: true,
    refusal: null,
    service: report.serviceId,
    origin: report.origin,
    action: report.action,
    detail: report.detail,
  });
  if (!verdict) return write("Site approval is unavailable. The action did not run.");

  const detailSha256 = siteAccessDetailHash(report.detail);
  const source = siteDecisionSource(verdict);
  const candidate = {
    binding: {
      orgId: facts.orgId,
      rootConversationId: facts.rootConversationId,
      conversationId: facts.conversationId,
      deviceId: facts.deviceId,
      accountId: facts.accountId,
      runId: facts.runId,
      callId: facts.callId,
      toolKey: tool.key,
      specHash: tool.specHash,
      callInputHash: permissionScopeHash(call.input),
      resolvedInputHash: permissionScopeHash(input),
      profile: facts.profile,
      profileRevision: facts.profileRevision,
      scopeRevision: facts.scopeRevision,
      authorityRevision: facts.authorityRevision,
    },
    permissionScope: { writeDirectories: [], hosts: [] },
    scopeKind: "site-access" as const,
    site: {
      service: report.serviceId,
      action: report.action,
      origin: report.origin,
      detailSha256,
      attempt,
    },
  };
  const review: AppendEvent = {
    type: "permission_reviewed",
    runId: ctx.runId,
    idemKey: siteReviewIdemKey(ctx.runId, call.id),
    payload: {
      ...candidate,
      candidateHash: permissionScopeHash(candidate),
      outcome: verdict.decision,
      reason: verdict.reason,
      decisionSource: source,
      crossing: "site-access",
    },
  };
  if (verdict.decision === "deny") {
    await runtime.recordLoopbackReview(ctx, review);
    return write(`The site action on ${report.origin} was denied. ${verdict.reason}`);
  }
  if (verdict.decision === "allow" && source !== "rule") {
    await runtime.writeResultIn(ctx, call.id, tool.key, kept, [review, ...pre], callAudit, [
      {
        orgId: ctx.orgId,
        actorAccountId: ctx.accountId,
        action: "device.site_access_decided",
        target: report.deviceId,
        detail: {
          action: report.action,
          origin: report.origin,
          detailSha256,
          source,
          outcome: "once",
        },
      },
    ]);
    return {
      kind: "rerun",
      site: {
        attempt,
        toolSpecHash: tool.specHash,
        callInputHash: permissionScopeHash(call.input),
        deviceId: report.deviceId,
        binding: candidate.binding,
        approval: { action: report.action, origin: report.origin, detailSha256, source },
      },
    };
  }
  return requestSiteAccessAsk(
    runtime,
    ctx,
    call,
    tool,
    report,
    facts.rootConversationId,
    verdict.approver,
    attempt,
    kept,
    review,
    pre,
    callAudit,
  );
}

async function requestSiteAccessAsk(
  runtime: SiteAccessRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  report: ReportedSiteAccess,
  rootConversationId: string,
  approver: string | undefined,
  attempt: number,
  kept: KeptToolResultWithText,
  review: AppendEvent,
  pre: readonly AppendEvent[],
  callAudit: CallAudit,
): Promise<SiteAccessOutcome> {
  const prior = await runtime.deps.approvals.networkForCall(ctx.runId, call.id);
  const run = await runtime.deps.network?.grants.runState(ctx.runId, report.deviceId);
  if (prior !== null || run?.pending || (run?.asks ?? 0) >= MAX_NETWORK_ASKS_PER_RUN) {
    return {
      kind: "write",
      note: "The action did not run. This call cannot request another approval.",
    };
  }
  const canRemember =
    approver === "person" &&
    ctx.parent === undefined &&
    runtime.siteGrants !== undefined &&
    (await runtime.siteGrants.canGrant({
      orgId: ctx.orgId,
      deviceId: report.deviceId,
      serviceId: report.serviceId,
      rootConversationId,
      origin: report.origin,
      action: report.action,
    }));
  const { content, outputId } = await keptContent(runtime, ctx, call.id, kept);
  const { text: _text, ...result } = kept;
  const ask = await runtime.deps.approvals.requestSiteAccess(
    {
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      step: ctx.step,
      callId: call.id,
      requestedFor: ctx.accountId,
      toolKey: tool.key,
      scopes: canRemember ? ["once", "session"] : ["once"],
      detail: {
        kind: "site",
        deviceId: report.deviceId,
        extension: report.extension,
        service: report.serviceId,
        rootConversationId,
        origin: report.origin,
        action: report.action,
        detail: report.detail,
        attempt,
        toolSpecHash: tool.specHash,
        callInputHash: permissionScopeHash(call.input),
        result: {
          ...result,
          content: clipKept(content),
          ...(outputId !== undefined && { outputId }),
        },
      },
    },
    async () => {
      await runtime.writeResultIn(ctx, call.id, tool.key, kept, [review, ...pre], callAudit, []);
    },
  );
  return { kind: "wait", wait: approvalWait(ask) };
}
