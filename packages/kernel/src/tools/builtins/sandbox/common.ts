import { type SandboxRoots, SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
import { canonicalRoot } from "../../../devices/working-root.js";
import { accountAuthority } from "../../../sandbox/device-call-authority.js";
import type { PreparationPurpose } from "../../../sandbox/held-operations.js";
import {
  ManagedDeviceContextFailed,
  type ManagedDeviceContextPort,
  ManagedDeviceContextStale,
  ManagedDeviceContextUnavailable,
} from "../../../sandbox/managed-device-context.js";
import type { HeldDeviceContextEvidence } from "../../../sandbox/permission-context-types.js";
import type { BuiltinCallContext } from "../../registry.js";
import { mapSandboxError } from "./common/errors.js";
import {
  SANDBOX_RESTARTED_NOTICE,
  sandboxFilesResetNotice,
  sandboxStartedNotice,
} from "./common/timing.js";
import type { PreparationSession, SandboxSession, SandboxToolDeps } from "./common/types.js";
import { assertDeviceOfRunAccount } from "./device-owner.js";

export {
  admissionUnavailableText,
  DEVICE_OF_ANOTHER_ACCOUNT_TEXT,
  DEVICE_OFFLINE_TEXT,
  DEVICE_PROGRAM_RESTARTED_TOOL_TEXT,
  DEVICE_REQUEST_NOT_SENT_TOOL_TEXT,
  ENV_ENGINE_UNAUTHORIZED_TEXT,
  ENV_FILES_LOST_TEXT,
  ENV_UNAVAILABLE_TEXT,
  ESCALATION_GRANT_MISSING_LAUNCH_WHY,
  ESCALATION_GRANT_MISSING_TEXT,
  mapSandboxError,
  NO_DEVICE_TEXT,
  noSandboxError,
  OUTCOME_UNKNOWN_TOOL_TEXT,
  OUTSIDE_SANDBOX_CEILING_TOOL_TEXT,
  outsideSandboxConsentText,
  PermissionAdmissionUnavailable,
  SANDBOX_CONNECTION_DROPPED_TEXT,
  SANDBOX_CREATE_FAILED_TEXT,
  SANDBOX_OPEN_NETWORK_REFUSED_TEXT,
  SANDBOX_UNAVAILABLE_REASON,
  SANDBOX_UNREACHABLE_TEXT,
  SCOPE_DENIED_TOOL_TEXT,
  SCOPE_INVALID_TOOL_TEXT,
  sandboxUnusableError,
  sandboxUnusableReason,
  sandboxUnusableText,
  sandboxUsable,
  unavailableWhenNoSandbox,
  WORK_UNSETTLED_TOOL_TEXT,
} from "./common/errors.js";
export {
  ATTACHMENT_NAME_MAX_BYTES,
  ATTACHMENTS_ROOT,
  assignAttachmentNames,
  attachmentsDir,
  attachmentsRoot,
  checkFilePathShape,
  checkPath,
  checkPathShape,
  checkToolPath,
  checkToolWritable,
  looksBinary,
  resolveToolPath,
  shellQuote,
} from "./common/paths.js";
export {
  clip,
  display,
  RUN_DEADLINE_MARGIN_MS,
  runBudgetNote,
  runTimeLeftMs,
  SANDBOX_FILES_RESET_NOTICE,
  SANDBOX_RESTARTED_NOTICE,
  SANDBOX_SETUP_MARGIN_MS,
  SANDBOX_STARTED_NOTICE,
  sandboxBaseTimeoutMs,
  sandboxFilesResetNotice,
  sandboxStartedNotice,
  searchTimeoutMs,
  withNotices,
} from "./common/timing.js";
export type { PreparationSession, SandboxSession, SandboxToolDeps } from "./common/types.js";

/**
 * The device entry of every builtin tool (B-17): runs `fn` in the device of the call's
 * conversation (a sub-agent: its root's) on the managed operation route
 * ({@link inSandboxOperations}): the device resolved and checked for the conversation's owner
 * (binding an unbound conversation to the owner's default first), the marked device paths
 * recorded before the callback, every provider call a managed operation. It never touches
 * attachments: `FetchAttachment` is the only way one enters the device. Returns the value and the
 * notices to put before the result (first use, a new instance).
 */
export async function inToolSandbox<T>(
  deps: SandboxToolDeps,
  ctx: BuiltinCallContext,
  fn: (s: SandboxSession) => Promise<T>,
): Promise<{ value: T; notices: string[] }> {
  return inSandboxOperations(deps, ctx, fn);
}

export async function inSandboxOperations<T>(
  deps: SandboxToolDeps,
  ctx: BuiltinCallContext,
  fn: (s: SandboxSession) => Promise<T>,
  stage?: {
    purpose: PreparationPurpose;
    roots: (roots: SandboxRoots) => readonly string[];
    run: (s: PreparationSession) => Promise<void>;
  },
): Promise<{ value: T; notices: string[] }> {
  return inSandboxWith(deps, ctx, fn, stage);
}

/**
 * Trusted copy callbacks only receive preparation's three methods: the copy is a trusted
 * preparation on the managed route, scoped to `roots`, after the marked device paths.
 */
export async function inSandboxPreparation<T>(
  deps: SandboxToolDeps,
  ctx: BuiltinCallContext,
  purpose: PreparationPurpose,
  roots: (roots: SandboxRoots) => readonly string[],
  fn: (s: PreparationSession) => Promise<T>,
): Promise<{ value: T; notices: string[] }> {
  let value: T;
  return inSandboxOperations(deps, ctx, async () => value, {
    purpose,
    roots,
    run: async (s) => {
      value = await fn(s);
    },
  });
}

async function inSandboxWith<T>(
  deps: SandboxToolDeps,
  ctx: BuiltinCallContext,
  fn: (s: SandboxSession) => Promise<T>,
  stage?: {
    purpose: PreparationPurpose;
    roots: (roots: SandboxRoots) => readonly string[];
    run: (s: PreparationSession) => Promise<void>;
  },
): Promise<{ value: T; notices: string[] }> {
  // a run another account triggered never uses the owner's device: refused first
  assertDeviceOfRunAccount(ctx);
  try {
    const managed = deps.managedDeviceContext;
    const deviceId = await deps.devices.forTool(ctx.orgId, sandboxConversationOf(ctx));
    // a call the review covered runs in the working root it was reviewed against
    const reviewed = ctx.reviewedWorkingRoot;
    const claim = ctx.executionClaim;
    if (!claim || !ctx.runId || claim.runId !== ctx.runId)
      throw new SandboxScopeDeniedError("The tool has no current server execution claim");
    return await deps.sandbox.withOperations(
      {
        orgId: ctx.orgId,
        deviceId,
        // a sub-agent is told when another holder rebuilt the shared instance (final review m5)
        holderConversationId: ctx.conversationId,
        // the run routes its network grants to a connected device (network ask-to-allow P-D3)
        actor: {
          accountId: ctx.accountId,
          conversationId: ctx.conversationId,
          ...(ctx.runId !== undefined && { runId: ctx.runId }),
        },
        // the run's tool call: the request-borne account it acts for
        authority: toolCallAuthority(ctx),
      },
      {
        claim,
        callId: ctx.callId,
        deadlineMs: Math.min(ctx.runDeadline ?? Infinity, Date.now() + 30000),
        contextEvidence: true,
        beforeUser: async (staging, info, sig) => {
          // the held instance's device paths, recorded before any preparation or user callback
          // no installed evidence to describe the held instance: unavailable, not stale
          // (a device or machine that is gone for good says so instead)
          if (!info.contextEvidence)
            throw (
              (ctx.runId !== undefined &&
                (await managed.goneFor?.(
                  {
                    orgId: ctx.orgId,
                    conversationId: ctx.conversationId,
                    runId: ctx.runId,
                    accountId: ctx.accountId,
                  },
                  deviceId,
                ))) ||
              new ManagedDeviceContextUnavailable()
            );
          // B-18: the review judged the call against a root (the workspace included);
          // held evidence of another root is stale, refused before anything is recorded
          // or run
          const against = ctx.reviewedAgainstRoot ?? reviewed;
          if (
            against !== undefined &&
            canonicalRoot(against) !== canonicalRoot(info.contextEvidence.workingRoot)
          )
            throw new ManagedDeviceContextStale();
          await recordManagedDevicePaths(
            { managedDeviceContext: managed },
            ctx,
            info.contextEvidence,
            sig,
          );
          if (stage)
            await staging.prepare(stage.purpose, stage.roots(info.roots), (p, signal) =>
              stage.run({ deviceId, roots: info.roots, p, signal }),
            );
          sig.throwIfAborted();
        },
      },
      async (h, p, info, signal) => {
        // the held evidence the callback was admitted with (beforeUser refuses without it)
        const evidence = info.contextEvidence;
        if (!evidence) throw new ManagedDeviceContextUnavailable();
        const notices: string[] = [];
        const s: SandboxSession = {
          notices,
          deviceId,
          h,
          roots: info.roots,
          // a managed call runs in the working root its device context recorded (admission's),
          // which a reviewed call's root equals (checked before the callback, B-18)
          workingRoot: evidence.workingRoot,
          p,
          signal,
        };
        if (info.filesReset) notices.push(sandboxFilesResetNotice(info.roots));
        else if (info.restarted) notices.push(SANDBOX_RESTARTED_NOTICE);
        else if (info.fresh) notices.push(sandboxStartedNotice(info.roots, s.workingRoot));
        return { value: await fn(s), notices };
      },
      ctx.signal,
    );
  } catch (e) {
    throw mapSandboxError(e, deps.log);
  }
}

/**
 * Records the managed device paths of the held instance `held` into the calling conversation (a
 * sub-agent: its own log) for this call's run and actor: a thin delegator to the managed writer,
 * which owns the transaction and all validation (permission context replay spec B3).
 */
export async function recordManagedDevicePaths(
  deps: { managedDeviceContext: ManagedDeviceContextPort },
  ctx: BuiltinCallContext,
  held: Readonly<HeldDeviceContextEvidence>,
  signal: AbortSignal,
): Promise<void> {
  if (ctx.runId === undefined) throw new ManagedDeviceContextFailed("refused");
  await deps.managedDeviceContext.record(
    {
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      accountId: ctx.accountId,
    },
    held,
    signal,
  );
}

/**
 * The conversation whose device a call uses (sub-agents spec §10.1, agent map spec §6): the tree
 * root for a sub-agent's call at any depth, the conversation itself otherwise.
 */
export const sandboxConversationOf = (ctx: BuiltinCallContext): string => ctx.rootConversationId;

/**
 * Runs `fn` under the per-path lease of `path` in the session's device (spec §10.4: the
 * kernel's own read-modify-write of one file never loses another holder's update, from any
 * conversation sharing the device). `fn` gets `signal` combined with the path lease's: pass
 * it to every provider call, so a lost path lease stops the write. Without `pathLease` (test
 * stubs) it just runs `fn` with `signal`.
 */
export async function withPathLease<T>(
  deps: Pick<SandboxToolDeps, "sandbox">,
  s: Pick<SandboxSession, "deviceId">,
  path: string,
  signal: AbortSignal,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!deps.sandbox.pathLease) return fn(signal);
  const lease = await deps.sandbox.pathLease(s.deviceId, path, signal);
  try {
    // abort-any(short): roots are the tool call's signal and a per-path lease
    return await fn(AbortSignal.any([signal, lease.signal]));
  } finally {
    await lease.release().catch(() => {});
  }
}

/**
 * This module's request-borne owner authority: a run's sandbox tool call, under the run's live execution claim. Its calls are pinned by
 * `device-call-authority-callers.test.ts`; a job never calls it (jobs pass `WORKER_AUTHORITY`).
 */
function toolCallAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}
