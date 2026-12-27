import { COMMAND_ASK_MAX_CHARS, COMMAND_ASK_TEXT_MAX_CHARS } from "../../conversations/events.js";
import { pathAgainstWorkingRoot } from "../../devices/working-root.js";
import { ApiError } from "../../errors.js";
import { clipText } from "../../extensions/hooks.js";
import { isSessionGrantableRule } from "../../sandbox/review/index.js";
import type { ApprovalRecord, CommandAskDetail } from "../approvals.service.js";
import { DEVICE_OF_ANOTHER_ACCOUNT_TEXT } from "../builtins/sandbox/device-owner.js";
import type { ResolvedTool } from "../registry.js";
import {
  allowRecord,
  approvalWait,
  carriedRoot,
  denyRecord,
  FAIL_CLOSED_CODES,
  isOperationScoped,
  isReviewedCall,
  reviewKindOf,
  reviewParentOf,
  settledCommandAsk,
  textField,
  writePathsOf,
} from "./helpers.js";
import {
  commandDeniedText,
  commandTooLongReason,
  commandTooLongText,
  commandUnattendedText,
  permissionCheckFailedText,
} from "./messages.js";
import { reviewPermissionCall } from "./review-permission.js";
import type { PipelineRuntime, ReviewOutcome, ToolCall, ToolStepContext } from "./types.js";

/**
 * The command review of one call (auto mode spec §5.1, §5.4), after argument validation and the
 * tool policy (and its approval), before the plugin hooks and execution. The device facts come
 * from the same `ConversationDevices.forTool` the tool enters; with no device (or a deployment
 * without a review service) the call runs unreviewed and fails on its own if it cannot. A deny is
 * final whatever the mode and approvals; an `ask` waits for the device owner's `command` approval
 * when the run is attended, and is a deny at once when it is not. A command approval already
 * asked is the whole truth on a resume: the call is never reviewed twice.
 */
export async function reviewCall(
  runtime: Pick<
    PipelineRuntime,
    | "deps"
    | "config"
    | "permissionAuthority"
    | "permissionGrants"
    | "autoGrants"
    | "permissionLocks"
    | "sandboxes"
    | "permissionReviewAuthority"
    | "gitRootsAuthority"
    | "recordReviewHold"
    | "findPermissionGrant"
    | "recordPermissionReview"
  >,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
): Promise<ReviewOutcome> {
  // A device tool of a run another account triggered never uses the owner's device: refused
  // here, with no review and no review model call (the tools refuse it the same way).
  if (isOperationScoped(runtime.deps, tool, input)) {
    if (ctx.ownerAccountId !== ctx.accountId) {
      return {
        kind: "result",
        content: DEVICE_OF_ANOTHER_ACCOUNT_TEXT,
        review: denyRecord("rule", null, "The run's account is not the conversation's owner"),
      };
    }
    const scoped = await runScopedPermissionReview(runtime, ctx, call, tool, input);
    if (scoped) return scoped;
  }
  const review = runtime.deps.review;
  const devices = runtime.deps.devices;
  if (review === undefined || devices === undefined) return { kind: "continue" };
  if (!isReviewedCall(tool.key, input)) return { kind: "continue" };

  const rootConversationId = ctx.parent?.rootConversationId ?? ctx.conversationId;
  const asked = await runtime.deps.approvals.commandForCall(ctx.runId, call.id);
  if (asked !== null && asked.status !== "superseded") {
    return settleExistingCommandAsk(devices, ctx, rootConversationId, asked, tool.key);
  }
  const facts = await devices.reviewFacts(ctx.orgId, rootConversationId, ctx.conversationId);
  if (facts === null) return { kind: "continue" }; // No device: the tool fails on its own.

  const kind = reviewKindOf(tool.key);
  const attended = ctx.unattended == null && ctx.accountId === facts.ownerAccountId;
  // A command over the ceiling is refused before any review: no stage reads it in full, and no
  // approval could bind a text the person cannot see (hardening spec R8).
  if (kind === "command") {
    const text = textField(input, "command");
    if (text.length > COMMAND_ASK_MAX_CHARS) {
      return {
        kind: "result",
        content: commandTooLongText(text.length),
        review: denyRecord("rule", null, commandTooLongReason(text.length)),
      };
    }
  }
  const verdict = await review.review({
    orgId: ctx.orgId,
    conversationId: rootConversationId,
    runId: ctx.runId,
    accountId: ctx.accountId,
    toolKey: tool.key,
    input,
    mode: facts.mode,
    // The working root: a bound project's root, where commands start and writes need no ask.
    workspace: facts.workingRoot,
    // The owner's home, never the project root: the home-level rules stay where they were.
    home: facts.home,
    // And the device workspace's home, so a project outside every home still protects it.
    deviceHome: facts.deviceHome,
    attended,
    step: ctx.step,
    callId: call.id,
    signal: ctx.signal,
    ...reviewParentOf(ctx.parent),
    agentId: ctx.agentId,
    agentVersion: ctx.agentVersion,
    ...(ctx.conversationKind !== undefined && { conversationKind: ctx.conversationKind }),
  });
  if (verdict.decision === "allow") {
    return {
      kind: "continue",
      review: allowRecord(verdict),
      workingRoot: carriedRoot(facts),
      reviewedAgainst: facts.workingRoot,
    };
  }
  if (verdict.decision === "deny") {
    return {
      kind: "result",
      content: commandDeniedText(verdict.reason, kind),
      review: denyRecord(verdict.by, verdict.rule, verdict.reason),
    };
  }
  // Ask: unattended runs deny immediately and record the held class on the task run.
  if (!attended) {
    if (ctx.unattended != null) await runtime.recordReviewHold(ctx.unattended.taskRunId, kind);
    return {
      kind: "result",
      content: commandUnattendedText(verdict.reason, kind),
      review: denyRecord(verdict.by, verdict.rule, verdict.reason),
    };
  }
  return requestLegacyCommandAsk(runtime, ctx, call, tool, input, facts, kind, verdict);
}

async function runScopedPermissionReview(
  runtime: Parameters<typeof reviewPermissionCall>[0],
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
): Promise<ReviewOutcome | null> {
  try {
    return await reviewPermissionCall(runtime, ctx, call, tool, input);
  } catch (error) {
    // Fail closed: a permission evidence conflict or an owner check that refuses while the call
    // is asked about, reviewed or matched to its grant is a refusal of this call, never a run
    // error and never a run of it.
    if (!(error instanceof ApiError) || !FAIL_CLOSED_CODES.has(error.code)) throw error;
    runtime.deps.log.warn("permission review refused the call", {
      conversationId: ctx.conversationId,
      callId: call.id,
      err: error,
    });
    const content = permissionCheckFailedText(error.message);
    return { kind: "result", content, review: denyRecord("rule", null, error.message) };
  }
}

async function settleExistingCommandAsk(
  devices: NonNullable<PipelineRuntime["deps"]["devices"]>,
  ctx: ToolStepContext,
  rootConversationId: string,
  asked: ApprovalRecord,
  toolKey: string,
): Promise<ReviewOutcome> {
  const settled = settledCommandAsk(asked, toolKey);
  // An approved call runs in the root it was reviewed against only while the device still runs
  // in the mode recorded with the ask; otherwise the tool decides its working root afresh. A
  // judged root that is the recorded workspace (free mode) is not carried either.
  if (settled.kind === "continue" && settled.workingRoot !== undefined) {
    const now = await devices.reviewFacts(ctx.orgId, rootConversationId, ctx.conversationId);
    if (
      now === null ||
      now.mode !== asked.command?.mode ||
      carriedRoot({ workspace: now.workspace, workingRoot: settled.workingRoot }) === undefined
    ) {
      // The root the person approved stays the one judged (B-18): only the carried root goes.
      return { ...settled, workingRoot: undefined };
    }
  }
  return settled;
}

async function requestLegacyCommandAsk(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  facts: NonNullable<
    Awaited<ReturnType<NonNullable<PipelineRuntime["deps"]["devices"]>["reviewFacts"]>>
  >,
  kind: ReturnType<typeof reviewKindOf>,
  verdict: { by: "rule" | "classifier"; rule: string | null; reason: string },
): Promise<ReviewOutcome> {
  const command = kind === "command" ? textField(input, "command") : tool.key;
  const detail: CommandAskDetail = {
    deviceId: facts.deviceId,
    deviceName: facts.deviceName,
    mode: facts.mode,
    kind,
    // The whole command the approval covers (the event keeps a clamped copy for display).
    command,
    // A relative path as it will be written: resolved against the working root
    // (every path a GenerateImage call writes, comma-separated).
    ...(kind === "write" && {
      path: clipText(
        writePathsOf(tool.key, input)
          .map((p) =>
            facts.workingRoot === undefined ? p : pathAgainstWorkingRoot(p, facts.workingRoot),
          )
          .join(", "),
        4096,
      ),
    }),
    rule: verdict.rule,
    reason: clipText(verdict.reason, COMMAND_ASK_TEXT_MAX_CHARS),
    // The root the review judged, always (the workspace in free mode): the approved call runs
    // against what the person approved, not a later snapshot.
    ...(facts.workingRoot !== undefined && { workingRoot: facts.workingRoot }),
  };
  let ask: ApprovalRecord;
  try {
    ask = await runtime.deps.approvals.requestCommand({
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      step: ctx.step,
      callId: call.id,
      requestedFor: facts.ownerAccountId,
      detail,
      // `once` always; `session` only for a concrete rule class, never an `unsure.*` catch-all (P-D2).
      scopes: isSessionGrantableRule(verdict.rule) ? ["once", "session"] : ["once"],
    });
  } catch (err) {
    // Fail closed: an ask that cannot be created is a deny, never a run of the held call.
    runtime.deps.log.warn("command ask could not be created; denying the call", {
      conversationId: ctx.conversationId,
      callId: call.id,
      err,
    });
    const reason = "The approval could not be created";
    return {
      kind: "result",
      content: commandDeniedText(reason, kind),
      review: denyRecord(verdict.by, verdict.rule, reason),
    };
  }
  return { kind: "wait", wait: approvalWait(ask) };
}
