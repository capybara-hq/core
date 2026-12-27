import { posix } from "node:path";
import { isSandboxWriteDenied } from "@capybara-hq/plugin-sdk";
import { unattendedRules } from "../../automations/unattended.js";
import {
  backgroundMaxSeconds,
  type OutsideSandboxExec,
  outsideExecSubject,
} from "../../background/launch.js";
import type { ConversationDevices } from "../../devices/conversation-devices.js";
import { liveDelegation } from "../../devices/live-delegation.js";
import { PROJECT_CONFIRMATION_REQUIRED } from "../../devices/project-confirmation.js";
import { ApiError } from "../../errors.js";
import { currentExecutionClaim } from "../../runtime/run-execution.js";
import type { SandboxOperationAuthority } from "../../sandbox/operation-authority.js";
import type { PermissionCandidate } from "../../sandbox/permission-call-types.js";
import {
  buildPermissionCandidate,
  ESCALATION_RETRY_HINT,
  permissionCandidateHash,
  withinDirectory,
} from "../../sandbox/review/permission-candidate.js";
import type { ApprovalRecord } from "../approvals.service.js";
import { type BashInput, planOutsideExec } from "../builtins/sandbox/bash.js";
import { admissionUnavailableText } from "../builtins/sandbox/common.js";
import type { BuiltinCallContext, ResolvedTool } from "../registry.js";
import { denyRecord, REVIEWED_ON_FACTS, resolvedPermissionInputHash } from "./helpers.js";
import { PERMISSION_SUPPORT_UNVERIFIED_TEXT } from "./messages.js";
import type { PipelineRuntime, ReviewOutcome, ToolCall, ToolStepContext } from "./types.js";

export type ReviewFacts = NonNullable<Awaited<ReturnType<ConversationDevices["reviewFacts"]>>>;
export type PreviewFacts = Awaited<ReturnType<SandboxOperationAuthority["previewCall"]>>;

export interface PermissionReviewNote {
  escalation?: "available" | "escalated";
  refusal?: string;
  projectWriteRefusal?: BuiltinCallContext["projectWriteRefusal"];
}

export type PermissionRuntime = Pick<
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
>;

export function makeDeviceUse(runtime: PermissionRuntime, ctx: ToolStepContext, deviceId: string) {
  return {
    orgId: ctx.orgId,
    deviceId,
    holderConversationId: ctx.conversationId,
    actor: { accountId: ctx.accountId, conversationId: ctx.conversationId, runId: ctx.runId },
    authority: runtime.permissionReviewAuthority(ctx),
  };
}

export async function ensureOwnerDeviceStarted(
  runtime: PermissionRuntime,
  ctx: ToolStepContext,
  device: ReviewFacts,
  use: ReturnType<typeof makeDeviceUse>,
  readDevice: () => Promise<ReviewFacts | null>,
): Promise<ReviewFacts> {
  if (!device.needsOwnerStart) return device;
  const authority = runtime.permissionAuthority as SandboxOperationAuthority;
  if (!runtime.sandboxes || !(await authority.isActiveMember(ctx.orgId, ctx.accountId))) {
    throw new ApiError("forbidden", "The device owner is no longer authorized.");
  }
  if (
    unattendedRules(ctx.unattended) &&
    !(await liveDelegation(runtime.deps.db, {
      orgId: ctx.orgId,
      deviceId: device.deviceId,
      accountId: ctx.accountId,
      taskId: ctx.unattended.taskId,
    }))
  ) {
    throw new ApiError("forbidden", "Confirm an active device grant for this task.");
  }
  try {
    await runtime.sandboxes.ensureRunning(use, ctx.signal);
  } catch (err) {
    ctx.signal.throwIfAborted();
    runtime.deps.log.warn("cannot start the owner device before review", {
      deviceId: device.deviceId,
      err,
    });
    throw new ApiError(
      "device.unavailable",
      "The device could not start. Check its connection and try again.",
    );
  }
  const refreshed = await readDevice();
  if (
    !refreshed ||
    refreshed.deviceId !== use.deviceId ||
    refreshed.ownerAccountId !== ctx.accountId ||
    refreshed.needsOwnerStart
  ) {
    throw new ApiError("conflict", "The device workspace changed or could not be verified.");
  }
  return refreshed;
}

export async function previewDeviceFacts(
  runtime: PermissionRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  device: ReviewFacts,
  use: ReturnType<typeof makeDeviceUse>,
): Promise<PreviewFacts> {
  const authority = runtime.permissionAuthority as SandboxOperationAuthority;
  const preview = () =>
    authority.previewCall(use, { runId: ctx.runId, callId: call.id }, ctx.signal, "widening");
  let facts = await preview();
  // The facts first: a device not yet started (or not yet probed) whose review depends on them
  // is started under the normal lifecycle lease, which records a cloud instance's permission
  // evidence or a local one's installed binding, and read again.
  if (
    facts.availability.state === "unprobed" &&
    (!facts.unattended || facts.taskApproval) &&
    runtime.sandboxes &&
    REVIEWED_ON_FACTS.has(tool.key)
  ) {
    try {
      await runtime.sandboxes.ensureRunning(use, ctx.signal);
      facts = await preview();
    } catch (err) {
      // A start that fails leaves the facts unverified (the conservative branch below); the
      // tool's own entry reports the device's state.
      ctx.signal.throwIfAborted();
      runtime.deps.log.warn("cannot start the device before its review; reviewing unverified", {
        conversationId: ctx.conversationId,
        deviceId: device.deviceId,
        err,
      });
    }
  }
  return facts;
}

export function handleUnverifiedDevice(
  runtime: Pick<PipelineRuntime, "config">,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  device: ReviewFacts,
  facts: PreviewFacts,
): ReviewOutcome | null {
  // Still unverified: the conservative command review decides (every profile), but a call
  // that needs more reach is refused now: admission could never run what an approval allowed.
  const unverified = buildPermissionCandidate(
    { toolKey: tool.key, specHash: tool.specHash, rawInput: call.input, validatedInput: input },
    // Whole-instance reach requires verified support. Do not ask for a directory grant
    // while the provider cannot confirm the instance boundary.
    facts.owner ? facts : { ...facts, baseWriteDirectories: [facts.workingRoot] },
    [device.home, device.deviceHome],
    {
      backgroundMaxSeconds: backgroundMaxSeconds(runtime.config.get()),
      workspace: device.workspace,
    },
  );
  if (unverified.kind === "in-scope") return null;
  // A device that cannot run scoped work at all says why (R9); one not checked yet says that.
  let content: string;
  if (unverified.kind !== "proposal") {
    content = unverified.message;
  } else if (facts.availability.state === "unsupported") {
    content = admissionUnavailableText(facts.availability.cause ?? { kind: "runtime" });
  } else {
    content = PERMISSION_SUPPORT_UNVERIFIED_TEXT;
  }
  return { kind: "result", content, review: denyRecord("rule", null, content) };
}

export function populateBashReviewNotes(
  tool: ResolvedTool,
  escalated: boolean,
  facts: PreviewFacts,
  note: PermissionReviewNote,
): void {
  if (tool.key !== "Bash") return;
  const project = facts.projectWriteAuthority;
  if (!escalated && project) {
    note.projectWriteRefusal = async (dropped) => {
      const denied = dropped.some(
        (path) =>
          posix.isAbsolute(path) &&
          posix.normalize(path) === path &&
          withinDirectory(path, project.path) &&
          !isSandboxWriteDenied(path) &&
          !facts.baseWriteDirectories.some((root) => withinDirectory(path, root)),
      );
      return denied ? PROJECT_CONFIRMATION_REQUIRED : undefined;
    };
  }
  // The escalation state the tool's hints read: a Bash call (every profile runs it in the
  // sandbox) on a device and org whose ceiling allows running outside the sandbox.
  if (!facts.escalationRefusal) {
    note.escalation = escalated ? "escalated" : "available";
  } else if (!escalated) {
    // Where it cannot (a layer's outside-sandbox setting is off, or the runtime cannot), the
    // hints say why and who changes it, in the escalation refusal's per-layer words.
    note.refusal = facts.escalationRefusal;
  }
}

/**
 * The nearest git root of each of `dirs` on a device with an owner, read under the run's
 * current claim (`SandboxService.nearestGitRoots`). A directory without one, or a lookup that
 * cannot run (no claim, the device not running, a refused read), is left out: its proposal is
 * the directory itself.
 */
async function gitRootsOf(
  runtime: Pick<PipelineRuntime, "deps" | "sandboxes" | "gitRootsAuthority">,
  ctx: ToolStepContext,
  deviceId: string,
  dirs: readonly string[],
): Promise<Map<string, string>> {
  const claim = currentExecutionClaim();
  if (!runtime.sandboxes || !claim || claim.conversationId !== ctx.conversationId) return new Map();
  try {
    return await runtime.sandboxes.nearestGitRoots(
      {
        orgId: ctx.orgId,
        deviceId,
        holderConversationId: ctx.conversationId,
        silent: true,
        actor: { accountId: ctx.accountId, conversationId: ctx.conversationId, runId: ctx.runId },
        authority: runtime.gitRootsAuthority(ctx),
      },
      claim,
      dirs,
      ctx.signal,
    );
  } catch (err) {
    ctx.signal.throwIfAborted();
    runtime.deps.log.warn("git root not looked up; proposing the directory", {
      conversationId: ctx.conversationId,
      deviceId,
      err,
    });
    return new Map();
  }
}

async function bindOutsideExecCandidate(
  runtime: Pick<PipelineRuntime, "config">,
  ctx: ToolStepContext,
  input: unknown,
  workingRoot: string,
  previous: ApprovalRecord | null,
  candidate: PermissionCandidate,
): Promise<{
  candidate: PermissionCandidate;
  outsideExec: OutsideSandboxExec;
  outsideSubject: string;
}> {
  const fresh = planOutsideExec(
    input as BashInput,
    workingRoot,
    runtime.config.get(),
    ctx.deadline,
  );
  const frozen = previous?.command?.outsideExec;
  const reuseFrozen =
    frozen !== undefined &&
    frozen.cwd === fresh.cwd &&
    frozen.command === fresh.command &&
    Boolean(frozen.background) === Boolean(fresh.background) &&
    frozen.timeoutMs <= fresh.timeoutMs;
  const outsideExec = reuseFrozen ? frozen : fresh;
  const outsideSubject = await outsideExecSubject(outsideExec);
  const { candidateHash: _oldHash, ...presentation } = candidate;
  const exact = {
    ...presentation,
    binding: {
      ...presentation.binding,
      resolvedInputHash: resolvedPermissionInputHash(input, outsideSubject),
    },
  };
  return {
    candidate: { ...exact, candidateHash: permissionCandidateHash(exact) },
    outsideExec,
    outsideSubject,
  };
}

export async function resolveCandidateAndOutsideExec(
  runtime: PermissionRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  device: ReviewFacts,
  facts: PreviewFacts,
  previous: ApprovalRecord | null,
  escalated: boolean,
  note: PermissionReviewNote,
): Promise<
  | { kind: "unsupported"; outcome: ReviewOutcome }
  | {
      kind: "ok";
      candidate: PermissionCandidate | undefined;
      outsideExec: OutsideSandboxExec | undefined;
      outsideSubject: string | undefined;
    }
> {
  const project = facts.projectWriteAuthority;
  const candidateFacts =
    tool.key === "Bash" && !escalated && project
      ? { ...facts, baseWriteDirectories: [...facts.baseWriteDirectories, project.path] }
      : facts;
  const buildCandidate = (gitRoots?: ReadonlyMap<string, string>) =>
    buildPermissionCandidate(
      { toolKey: tool.key, specHash: tool.specHash, rawInput: call.input, validatedInput: input },
      candidateFacts,
      [device.home, device.deviceHome],
      {
        backgroundMaxSeconds: backgroundMaxSeconds(runtime.config.get()),
        ...(gitRoots !== undefined && { gitRoots }),
        workspace: device.workspace,
      },
    );
  let built = buildCandidate();
  // A device with an owner: a directory outside the write roots is proposed as its nearest git
  // root, looked up on the device (device model simplification design, §6.2).
  if (
    facts.owner === true &&
    built.kind === "proposal" &&
    built.candidate.scopeKind === "directories-and-hosts" &&
    built.candidate.permissionScope.writeDirectories.length > 0
  ) {
    const gitRoots = await gitRootsOf(
      runtime,
      ctx,
      device.deviceId,
      built.candidate.permissionScope.writeDirectories,
    );
    if (gitRoots.size > 0) built = buildCandidate(gitRoots);
  }
  if (built.kind === "unsupported") {
    // A Bash reach the restricted scope cannot grant: retrying outside the sandbox may (a
    // protected location's text names the escalation itself).
    const content =
      note.escalation === "available" && built.code === "unbounded-scope"
        ? `${built.message}${ESCALATION_RETRY_HINT}`
        : built.message;
    return {
      kind: "unsupported",
      outcome: { kind: "result", content, review: denyRecord("rule", null, content) },
    };
  }
  let candidate = built.kind === "proposal" ? built.candidate : undefined;
  let outsideExec: OutsideSandboxExec | undefined;
  let outsideSubject: string | undefined;
  if (facts.owner && candidate?.scopeKind === "sandbox-escalation") {
    const planned = await bindOutsideExecCandidate(
      runtime,
      ctx,
      input,
      facts.workingRoot,
      previous,
      candidate,
    );
    candidate = planned.candidate;
    outsideExec = planned.outsideExec;
    outsideSubject = planned.outsideSubject;
  }
  return { kind: "ok", candidate, outsideExec, outsideSubject };
}
