import type { OutsideSandboxExec } from "../../background/launch.js";
import {
  COMMAND_ASK_MAX_CHARS,
  COMMAND_ASK_TEXT_MAX_CHARS,
  type ReviewRecord,
} from "../../conversations/events.js";
import { coversExpansion } from "../../devices/live-delegation.js";
import { PROJECT_CONFIRMATION_REQUIRED } from "../../devices/project-confirmation.js";
import { pathAgainstWorkingRoot } from "../../devices/working-root.js";
import { ApiError } from "../../errors.js";
import { clipText } from "../../extensions/hooks.js";
import { withTransactionFencePrelude } from "../../infra/database/transaction-host.js";
import type { PermissionCandidate } from "../../sandbox/permission-call-types.js";
import { permissionScopeHash } from "../../sandbox/permission-facts.js";
import { isSessionGrantableRule, type ReviewVerdict } from "../../sandbox/review/index.js";
import {
  approverForCrossing,
  crossingOfCandidate,
  ESCALATION_UNATTENDED_WHY,
  escalationRefusedText,
  isEscalatedCall,
  withinDirectory,
} from "../../sandbox/review/permission-candidate.js";
import type { ApprovalRecord } from "../approvals.service.js";
import type { ResolvedTool } from "../registry.js";
import {
  allowRecord,
  approvalWait,
  carriedRoot,
  denyRecord,
  reviewKindOf,
  reviewParentOf,
  settledCommandAsk,
  textField,
  writePathsOf,
} from "./helpers.js";
import { commandDeniedText, commandTooLongText, commandUnattendedText } from "./messages.js";
import {
  ensureOwnerDeviceStarted,
  handleUnverifiedDevice,
  makeDeviceUse,
  type PermissionReviewNote,
  type PermissionRuntime,
  type PreviewFacts,
  populateBashReviewNotes,
  previewDeviceFacts,
  type ReviewFacts,
  resolveCandidateAndOutsideExec,
} from "./review-permission-prep.js";
import type { ReviewOutcome, ToolCall, ToolStepContext } from "./types.js";

/**
 * The permission review of a managed call, with the escalation state a continued restricted
 * `Bash` call carries to its tool (its sandbox hints: retry with `sandbox: "escalated"` only
 * where this device and org allow it).
 */
export async function reviewPermissionCall(
  runtime: PermissionRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
): Promise<ReviewOutcome | null> {
  const note: PermissionReviewNote = {};
  const outcome = await reviewPermissionCallWith(runtime, ctx, call, tool, input, note);
  if (outcome?.kind !== "continue") return outcome;
  return {
    ...outcome,
    ...(note.escalation !== undefined && { sandboxEscalation: note.escalation }),
    ...(note.refusal !== undefined && { sandboxEscalationRefusal: note.refusal }),
    ...(note.projectWriteRefusal && { projectWriteRefusal: note.projectWriteRefusal }),
  };
}

function findGrantLocked(
  runtime: PermissionRuntime,
  facts: PreviewFacts,
  candidate: PermissionCandidate,
) {
  const permissionLocks = runtime.permissionLocks as NonNullable<
    PermissionRuntime["permissionLocks"]
  >;
  return withTransactionFencePrelude(
    () =>
      permissionLocks.acquire(
        {
          orgId: facts.orgId,
          deviceId: facts.deviceId,
          rootConversationId: facts.rootConversationId,
        },
        { kind: "admit" },
      ),
    () => runtime.findPermissionGrant(candidate),
  );
}

function grantReviewerBy(source: string): ReviewRecord["by"] {
  if (source === "human") return "person";
  if (source === "review-model") return "classifier";
  return "rule";
}

function allowDecisionSource(
  decidedBy: string,
  verdictBy: ReviewVerdict["by"],
  profile: PreviewFacts["profile"],
): NonNullable<ReviewRecord["decisionSource"]> {
  if (decidedBy === "task") return "task-grant";
  if (verdictBy === "classifier") return "review-model";
  if (profile === "full-access") return "full-access";
  return "scope";
}

async function resolveSettledOrExistingGrant(
  runtime: PermissionRuntime,
  tool: ResolvedTool,
  device: ReviewFacts,
  facts: PreviewFacts,
  previous: ApprovalRecord | null,
  candidate: PermissionCandidate | undefined,
  outsideExec: OutsideSandboxExec | undefined,
  outsideSubject: string | undefined,
): Promise<ReviewOutcome | null> {
  if (
    facts.owner &&
    previous?.status === "approved" &&
    previous.command?.sessionConfirmed !== true
  ) {
    throw new ApiError("forbidden", "This device operation needs a current owner confirmation.");
  }
  // A device with an owner: the person's approval of a directory wrote the conversation's
  // directory, which now covers the call, so no proposal is left; the approval settles it.
  if (
    facts.owner === true &&
    previous?.status === "approved" &&
    !candidate &&
    previous.command?.permissionCandidate?.scopeKind === "directories-and-hosts"
  ) {
    return settledCommandAsk(previous, tool.key);
  }
  // A sensitive-command consent the person settled (no proposed reach): the call runs under
  // the base scope it was asked under; the approval adds nothing.
  if (
    previous &&
    previous.status !== "superseded" &&
    !candidate &&
    !previous.command?.permissionCandidate
  ) {
    const settled = settledCommandAsk(previous, tool.key);
    if (
      settled.kind === "continue" &&
      settled.workingRoot !== undefined &&
      (device.mode !== previous.command?.mode ||
        carriedRoot({ workspace: device.workspace, workingRoot: settled.workingRoot }) ===
          undefined)
    ) {
      return { ...settled, workingRoot: undefined };
    }
    return settled;
  }
  if (
    previous &&
    previous.status !== "superseded" &&
    candidate &&
    previous.command?.permissionCandidate?.candidateHash === candidate.candidateHash
  ) {
    if (previous.status !== "approved") return settledCommandAsk(previous, tool.key);
    if (await findGrantLocked(runtime, facts, candidate)) {
      return settledCommandAsk(previous, tool.key);
    }
  }
  if (!candidate) return null;
  const existingGrant = await findGrantLocked(runtime, facts, candidate);
  if (!existingGrant) return null;
  if (
    existingGrant.scopeKind !== candidate.scopeKind ||
    permissionScopeHash(existingGrant.expansion) !== permissionScopeHash(candidate.permissionScope)
  ) {
    return {
      kind: "result",
      content:
        "This call already has different permission evidence; submit a new call with the intended directory scope.",
      review: denyRecord("rule", null, "Conflicting permission evidence"),
    };
  }
  return {
    kind: "continue",
    workingRoot: carriedRoot(device),
    reviewedAgainst: facts.workingRoot,
    ...(outsideExec && outsideSubject && { outsideExec, outsideSubject }),
    review: {
      decision: "allow",
      by: grantReviewerBy(existingGrant.source),
      rule: null,
      reason: "The exact current call already has approved permission evidence.",
      profile: facts.profile,
      profileRevision: facts.profileRevision,
      scopeRevision: facts.scopeRevision,
      decisionSource: existingGrant.source,
      crossing: crossingOfCandidate(candidate),
      ...(candidate.escalation ? { sandbox: "escalated" as const } : {}),
    },
  };
}

function buildCommandAskExtras(
  candidate: PermissionCandidate | undefined,
  facts: PreviewFacts,
  filePaths: readonly string[],
): Record<string, unknown> {
  if (candidate) {
    return {
      permissionCandidate: candidate,
      permissionScope: candidate.permissionScope,
      candidateHash: candidate.candidateHash,
      ...(crossingOfCandidate(candidate) === "directory" && {
        directoryScope: facts.owner === true ? ("conversation" as const) : ("call" as const),
      }),
      ...(candidate.targetPath
        ? { targetPath: candidate.targetPath, path: candidate.targetPath }
        : {}),
      ...(candidate.escalation ? { escalation: candidate.escalation } : {}),
    };
  }
  if (filePaths.length > 0) {
    return {
      path: clipText(
        filePaths.map((p) => pathAgainstWorkingRoot(p, facts.workingRoot)).join(", "),
        4096,
      ),
    };
  }
  return {};
}

async function settlePermissionVerdict(
  runtime: PermissionRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  device: ReviewFacts,
  facts: PreviewFacts,
  candidate: PermissionCandidate | undefined,
  outsideExec: OutsideSandboxExec | undefined,
  outsideSubject: string | undefined,
  verdict: ReviewVerdict,
  decidedBy: string,
): Promise<ReviewOutcome> {
  const provenance = {
    profile: facts.profile,
    profileRevision: facts.profileRevision,
    scopeRevision: facts.scopeRevision,
  };
  if (verdict.decision === "deny") {
    return {
      kind: "result",
      content: commandDeniedText(verdict.reason, reviewKindOf(tool.key)),
      review: { ...denyRecord(verdict.by, verdict.rule, verdict.reason), ...provenance },
    };
  }
  if (verdict.decision === "allow") {
    const crossing = candidate ? crossingOfCandidate(candidate) : verdict.crossing;
    const escalatedGrant =
      candidate?.escalation &&
      (verdict.by === "classifier" || decidedBy === "none" || decidedBy === "task");
    return {
      kind: "continue",
      workingRoot: carriedRoot(device),
      reviewedAgainst: facts.workingRoot,
      ...(outsideExec && outsideSubject && { outsideExec, outsideSubject }),
      review: {
        ...allowRecord(verdict),
        ...provenance,
        decisionSource: allowDecisionSource(decidedBy, verdict.by, facts.profile),
        ...(crossing ? { crossing } : {}),
        ...(escalatedGrant ? { sandbox: "escalated" as const } : {}),
      },
    };
  }
  const kind = reviewKindOf(tool.key);
  const filePaths = kind === "write" ? writePathsOf(tool.key, input).filter(Boolean) : [];
  const project = facts.projectWriteAuthority;
  if (
    project &&
    candidate?.scopeKind === "directories-and-hosts" &&
    filePaths.some((target) =>
      withinDirectory(pathAgainstWorkingRoot(target, facts.workingRoot), project.path),
    )
  ) {
    const content = PROJECT_CONFIRMATION_REQUIRED;
    return { kind: "result", content, review: denyRecord("rule", null, content) };
  }
  const ask = await runtime.deps.approvals.requestCommand({
    orgId: ctx.orgId,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    step: ctx.step,
    callId: call.id,
    requestedFor: ctx.accountId,
    scopes: !candidate && isSessionGrantableRule(verdict.rule) ? ["once", "session"] : ["once"],
    detail: {
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      mode: device.mode,
      kind,
      command: tool.key === "Bash" ? textField(input, "command") : tool.key,
      rule: verdict.rule,
      reason: clipText(verdict.reason, COMMAND_ASK_TEXT_MAX_CHARS),
      workingRoot: facts.workingRoot,
      ...(outsideExec && { outsideExec }),
      ...(outsideSubject && { outsideSubject }),
      ...(verdict.approvalReason && { approvalReason: verdict.approvalReason }),
      ...buildCommandAskExtras(candidate, facts, filePaths),
    },
  });
  return { kind: "wait", wait: approvalWait(ask) };
}

function buildPermissionReviewRequest(
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  device: ReviewFacts,
  facts: PreviewFacts,
  candidate: PermissionCandidate | undefined,
  delegated: boolean,
  note: PermissionReviewNote,
) {
  const writeRoots =
    facts.taskApproval && delegated && candidate
      ? [...facts.baseWriteDirectories, ...candidate.permissionScope.writeDirectories]
      : facts.baseWriteDirectories;
  return {
    orgId: ctx.orgId,
    conversationId: facts.rootConversationId,
    runId: ctx.runId,
    accountId: ctx.accountId,
    toolKey: tool.key,
    input,
    mode: device.mode,
    workspace: facts.workingRoot,
    ...(facts.owner === true && { writeRoots }),
    home: device.home,
    deviceHome: device.deviceHome,
    attended: !facts.taskApproval,
    step: ctx.step,
    callId: call.id,
    signal: ctx.signal,
    ...reviewParentOf(ctx.parent),
    agentId: ctx.agentId,
    agentVersion: ctx.agentVersion,
    ...(ctx.conversationKind ? { conversationKind: ctx.conversationKind } : {}),
    permissionProfile: facts.profile,
    ...(facts.taskApproval && { taskApproval: true }),
    delegated,
    ownerDevice: facts.owner ?? false,
    ...(candidate ? { permissionCandidate: candidate } : {}),
    ...(note.escalation === "available" ? { escalationAvailable: true } : {}),
  };
}

async function evaluateAndRecordVerdict(
  runtime: PermissionRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  device: ReviewFacts,
  facts: PreviewFacts,
  candidate: PermissionCandidate | undefined,
  outsideExec: OutsideSandboxExec | undefined,
  outsideSubject: string | undefined,
  note: PermissionReviewNote,
): Promise<ReviewOutcome> {
  const permissionLocks = runtime.permissionLocks as NonNullable<
    PermissionRuntime["permissionLocks"]
  >;
  const review = runtime.deps.review as NonNullable<PermissionRuntime["deps"]["review"]>;
  const delegated =
    !!candidate &&
    coversExpansion(
      facts.delegation,
      candidate.scopeKind === "sandbox-escalation",
      candidate.permissionScope,
    );
  const approver = approverForCrossing({
    profile: facts.profile,
    crossing: candidate ? crossingOfCandidate(candidate) : "sensitive",
    delegated,
    owner: facts.owner ?? false,
    subAgent: ctx.parent !== undefined,
  });
  const verdict = await review.review(
    buildPermissionReviewRequest(ctx, call, tool, input, device, facts, candidate, delegated, note),
  );
  // Who decided: the review knows the call's consents; without its answer, the profile's approver.
  const decidedBy = verdict.approver ?? (facts.taskApproval && delegated ? "task" : approver);
  if (decidedBy === "task" && verdict.decision === "ask") {
    const kind = reviewKindOf(tool.key);
    if (ctx.unattended != null) await runtime.recordReviewHold(ctx.unattended.taskRunId, kind);
    return {
      kind: "result",
      content: commandUnattendedText(verdict.reason, kind),
      review: denyRecord(verdict.by, verdict.rule, verdict.reason),
    };
  }
  if (candidate && (decidedBy === "review-model" || decidedBy === "task")) {
    await withTransactionFencePrelude(
      () =>
        permissionLocks.acquire(
          {
            orgId: facts.orgId,
            deviceId: facts.deviceId,
            rootConversationId: facts.rootConversationId,
          },
          { kind: "admit" },
        ),
      () => runtime.recordPermissionReview(candidate, verdict, decidedBy === "task"),
    );
  }
  // Full access: the crossing is granted for this call, recorded exactly once.
  if (candidate && decidedBy === "none" && verdict.decision === "allow") {
    if (!runtime.autoGrants) throw new Error("Permission auto-grants are unavailable");
    await runtime.autoGrants.record(candidate, verdict.sensitive ?? []);
  }
  return settlePermissionVerdict(
    runtime,
    ctx,
    call,
    tool,
    input,
    device,
    facts,
    candidate,
    outsideExec,
    outsideSubject,
    verdict,
    decidedBy,
  );
}

async function reviewPermissionCallWith(
  runtime: PermissionRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  note: PermissionReviewNote,
): Promise<ReviewOutcome | null> {
  if (
    !runtime.permissionAuthority ||
    !runtime.permissionGrants ||
    !runtime.permissionLocks ||
    !runtime.deps.devices ||
    !runtime.deps.review
  ) {
    return null;
  }
  const previous = await runtime.deps.approvals.commandForCall(ctx.runId, call.id);
  // A settled refusal belongs to this call, not to a replaceable permission revision.
  if (previous && !["pending", "approved", "superseded"].includes(previous.status)) {
    return settledCommandAsk(previous, tool.key);
  }
  const devices = runtime.deps.devices;
  const readDevice = () =>
    devices.reviewFacts(
      ctx.orgId,
      ctx.parent?.rootConversationId ?? ctx.conversationId,
      ctx.conversationId,
    );
  let device = await readDevice();
  if (!device || ctx.accountId !== device.ownerAccountId) return null;

  const use = makeDeviceUse(runtime, ctx, device.deviceId);
  device = await ensureOwnerDeviceStarted(runtime, ctx, device, use, readDevice);
  const facts = await previewDeviceFacts(runtime, ctx, call, tool, device, use);

  if (facts.unattended && !facts.taskApproval) {
    if (isEscalatedCall(tool.key, input)) {
      const content = escalationRefusedText(ESCALATION_UNATTENDED_WHY, facts.workingRoot);
      return { kind: "result", content, review: denyRecord("rule", null, content) };
    }
    return null;
  }
  if (facts.availability.state !== "supported") {
    return handleUnverifiedDevice(runtime, call, tool, input, device, facts);
  }
  if (tool.key === "Bash" && textField(input, "command").length > COMMAND_ASK_MAX_CHARS) {
    return {
      kind: "result",
      content: commandTooLongText(textField(input, "command").length),
      review: denyRecord("rule", null, "The command exceeds the review limit"),
    };
  }

  const escalated = isEscalatedCall(tool.key, input);
  populateBashReviewNotes(tool, escalated, facts, note);
  const built = await resolveCandidateAndOutsideExec(
    runtime,
    ctx,
    call,
    tool,
    input,
    device,
    facts,
    previous,
    escalated,
    note,
  );
  if (built.kind === "unsupported") return built.outcome;
  const { candidate, outsideExec, outsideSubject } = built;

  if (facts.taskApproval && !candidate && !previous) return null;
  const settled = await resolveSettledOrExistingGrant(
    runtime,
    tool,
    device,
    facts,
    previous,
    candidate,
    outsideExec,
    outsideSubject,
  );
  if (settled) return settled;

  return evaluateAndRecordVerdict(
    runtime,
    ctx,
    call,
    tool,
    input,
    device,
    facts,
    candidate,
    outsideExec,
    outsideSubject,
    note,
  );
}
