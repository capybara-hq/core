import {
  isDeviceRequestNotSent,
  isSandboxOperationOutcomeUnknownError,
  isSandboxScopeDeniedError,
  isSandboxWorkUnsettledError,
  outsideSandboxConsentOf,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import {
  backgroundMaxSeconds,
  managedStartedText,
  managedTaskArtifactPath,
  newTaskId,
  OUTSIDE_EXEC_MISMATCH_TEXT,
  OutsideExecSubjectMismatch,
} from "../../../../background/launch.js";
import { taskReasonText } from "../../../../background/render.js";
import type { BackgroundTaskRow } from "../../../../background/store.js";
import { isEscalationGrantMissing } from "../../../../sandbox/operation-authority-types.js";
import { launchRefusedText, operationIdFor } from "../../../../sandbox/operation-intents.js";
import { ESCALATION_RETRY_HINT } from "../../../../sandbox/review/permission-candidate.js";
import type { BuiltinCallContext, BuiltinResult } from "../../../registry.js";
import {
  admissionUnavailableText,
  clip,
  display,
  ESCALATION_GRANT_MISSING_LAUNCH_WHY,
  inSandboxOperations,
  outsideSandboxConsentText,
  PermissionAdmissionUnavailable,
  type SandboxSession,
  type SandboxToolDeps,
  sandboxConversationOf,
  WORK_UNSETTLED_TOOL_TEXT,
  withNotices,
} from "../common.js";
import { type BashInput, backgroundTimeoutMs } from "./format.js";

/** The most output a background start keeps (the device acknowledges it with a typed ref). */
const LAUNCH_MAX_OUTPUT_BYTES = 64 * 1024;

/** How a managed launch ended (permission runtime cutover phase 8.2). */
type ManagedLaunch =
  | { kind: "full" }
  /** The same call reserved before with another command or working root. */
  | { kind: "changed" }
  /** Acknowledged, cancel-pending, or settled: the row as persisted after the start. */
  | { kind: "launched"; task: BackgroundTaskRow }
  /** Dispatched, outcome unknown: reconciled later under the same identity, never relaunched. */
  | { kind: "unknown"; task: BackgroundTaskRow }
  /** Refused before any effect (the reservation is settled as failed). */
  | { kind: "refused"; task: BackgroundTaskRow; why: string; text: string | undefined };

/**
 * The result of a start the kernel sent but could not confirm: the same error text the model got
 * as a thrown `ToolError`, plus the display-only `launch_unconfirmed` view, so the thread shows the
 * row as reconciling until the task settles (never in a request).
 */
function launchUnconfirmed(taskId: string, text: string): BuiltinResult {
  return {
    content: [{ type: "text", text }],
    isError: true,
    view: { kind: "launch_unconfirmed", taskId },
  };
}

/**
 * Why a managed start was refused, in the kernel's own words (never the provider's message):
 * `why` is the clause recorded after `launch refused: `; `text`, the complete sentence for the
 * model when the device cannot run any work, whatever the call (admission's cause, unsettled
 * earlier work).
 */
function launchRefusedWhy(e: unknown): { why: string; text?: string } {
  if (e instanceof OutsideExecSubjectMismatch)
    return { why: OUTSIDE_EXEC_MISMATCH_TEXT, text: OUTSIDE_EXEC_MISMATCH_TEXT };
  if (isEscalationGrantMissing(e)) return { why: ESCALATION_GRANT_MISSING_LAUNCH_WHY };
  if (e instanceof PermissionAdmissionUnavailable) {
    const text = admissionUnavailableText(e.cause);
    return { why: text, text };
  }
  if (isSandboxWorkUnsettledError(e))
    return { why: WORK_UNSETTLED_TOOL_TEXT, text: WORK_UNSETTLED_TOOL_TEXT };
  // the machine's owner has not allowed running it outside the sandbox (yet)
  const consent = outsideSandboxConsentOf(e);
  if (consent) {
    const text = outsideSandboxConsentText(consent);
    return { why: text, text };
  }
  let code: "not_sent" | "denied" | "failed" | undefined;
  if (isDeviceRequestNotSent(e)) code = "not_sent";
  else if (isSandboxScopeDeniedError(e)) code = "denied";
  else if (e instanceof ToolError) code = "failed";
  return { why: launchRefusedText(code) };
}

/**
 * A typed refusal: the provider or admission proved the start had no effect, or the provider
 * answered that it failed (a `ToolError`, recorded as a definite failure: #903).
 */
const isRefusal = (e: unknown): boolean =>
  !isSandboxOperationOutcomeUnknownError(e) &&
  (isSandboxScopeDeniedError(e) || e instanceof ToolError);

async function handleStartFailure(
  deps: SandboxToolDeps,
  background: NonNullable<SandboxToolDeps["background"]>,
  failManagedPreEffect: NonNullable<
    NonNullable<SandboxToolDeps["background"]>["failManagedPreEffect"]
  >,
  task: BackgroundTaskRow,
  executionId: string,
  err: unknown,
): Promise<ManagedLaunch> {
  // kernel-written text only: the provider's message is logged, never shown to the model
  const { why, text } = launchRefusedWhy(err);
  deps.log?.warn("managed background start failed", { taskId: task.id, err });
  // a reservation that never dispatched is settled; a dispatched one never is here
  if (await failManagedPreEffect(task.id, `launch refused: ${why}`, executionId)) {
    return {
      kind: "refused",
      task: (await background.get(task.id)) ?? task,
      why,
      text,
    };
  }
  const now = (await background.get(task.id)) ?? task;
  if (now.launchState === "dispatched" && !isRefusal(err)) return { kind: "unknown", task: now };
  // a dispatched start the provider refused was settled with it: the kernel's reason
  if (now.launchState === "terminal" && isRefusal(err))
    return { kind: "refused", task: now, why, text };
  return { kind: "launched", task: now };
}

interface StartParams {
  deps: SandboxToolDeps;
  ctx: BuiltinCallContext;
  input: BashInput;
  background: NonNullable<SandboxToolDeps["background"]>;
  reserveManaged: NonNullable<NonNullable<SandboxToolDeps["background"]>["reserveManaged"]>;
  failManagedPreEffect: NonNullable<
    NonNullable<SandboxToolDeps["background"]>["failManagedPreEffect"]
  >;
  executionId: string;
  root: string;
  maxTasks: number;
  seconds: number;
  outputRetentionDays: number;
  description: string;
  operationId: string;
}

async function executeManagedStart(s: SandboxSession, params: StartParams): Promise<ManagedLaunch> {
  const { deps, ctx, input, background, reserveManaged, failManagedPreEffect } = params;
  const start = s.p.backgroundStart?.bind(s.p);
  if (!start) {
    throw new ToolError(
      "Background tasks are not available on this device; call Bash without run_in_background.",
    );
  }
  const reviewedExec = ctx.outsideExec;
  const id = reviewedExec?.background?.taskId ?? newTaskId();
  const startedAt = new Date();
  const deadlineAt = new Date(startedAt.getTime() + params.seconds * 1000);
  const reserved = await reserveManaged(
    {
      id,
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      sandboxConversationId: params.root,
      deviceId: s.deviceId,
      runId: ctx.runId as string,
      callId: ctx.callId,
      triggerAccountId: ctx.accountId,
      description: params.description,
      command: input.command,
      operationId: params.operationId,
      workingRoot: s.workingRoot,
      outputPath:
        reviewedExec?.background?.outputPath ?? managedTaskArtifactPath(s.workingRoot, id),
      startedAt,
      deadlineAt,
      retainUntil: new Date(
        reviewedExec?.background?.retainUntilMs ??
          deadlineAt.getTime() + params.outputRetentionDays * 86_400_000,
      ),
    },
    params.maxTasks,
  );
  if (reserved.kind === "full") return { kind: "full" };
  const task = reserved.row;
  if (
    task.command !== input.command ||
    task.workingRoot !== s.workingRoot ||
    task.operationId !== params.operationId
  )
    return { kind: "changed" };
  if (task.launchState === "terminal" || task.retainUntil === null || task.workingRoot === null)
    return { kind: "launched", task };
  try {
    await start(s.h, {
      command: reviewedExec?.command ?? input.command,
      cwd: reviewedExec?.cwd ?? task.workingRoot,
      ...(reviewedExec?.env !== undefined && { env: reviewedExec.env }),
      timeoutMs: task.deadlineAt.getTime() - task.startedAt.getTime(),
      maxOutputBytes: LAUNCH_MAX_OUTPUT_BYTES,
      taskId: task.id,
      outputPath: task.outputPath,
      retainUntilMs: task.retainUntil.getTime(),
      signal: s.signal,
    });
  } catch (e) {
    return handleStartFailure(deps, background, failManagedPreEffect, task, params.executionId, e);
  }
  return { kind: "launched", task: (await background.get(task.id)) ?? task };
}

function handleUnstartedLaunch(
  launch: Extract<ManagedLaunch, { kind: "launched" | "refused" }>,
  ctx: BuiltinCallContext,
  description: string,
): BuiltinResult {
  const { task } = launch;
  if (launch.kind !== "refused" && task.status === "lost") {
    // revoked or given up before its start was confirmed: the process may have started, and its
    // exact revoke (owed with the revocation) stops it; never claim that nothing ran
    const how = task.lostReason === "launch_unknown" ? "given up" : "revoked";
    throw new ToolError(
      `Background task ${task.id} ("${description}") may have started before its launch was ${how} (${taskReasonText(task)}); any process it started is being stopped and will not keep running, but it may already have had effects. Check them before calling Bash again as a new call.`,
    );
  }
  // the device cannot run any work (admission's cause, unsettled earlier work): its own sentence,
  // since running the command without run_in_background is refused the same way
  if (launch.kind === "refused" && launch.text) {
    throw new ToolError(
      `The background task was not started. Calling Bash without run_in_background is refused the same way, so do not retry it that way. ${launch.text}`,
    );
  }
  if (launch.kind === "refused" || task.launchState === "terminal") {
    // the recorded reason may hold a provider's words: the model gets kernel text only
    const why =
      launch.kind === "refused" ? launch.why : "it was stopped or refused before it started";
    // a scope refusal where running outside the sandbox is allowed: say the call may escalate
    const hint =
      launch.kind === "refused" &&
      ctx.sandboxEscalation === "available" &&
      why === launchRefusedText("denied")
        ? ESCALATION_RETRY_HINT
        : "";
    throw new ToolError(
      `The background task was not started: ${why}. Nothing runs; fix the cause, or call Bash without run_in_background.${hint}`,
    );
  }
  if (task.launchState === "cancel-pending" && task.executionRef !== null) {
    // the device acknowledged the start; a stop, while or after it started, is being applied
    throw new ToolError(
      `Background task ${task.id} ("${description}") is being stopped: a stop was asked for while or after it started, and its cancellation is in progress. Call TaskOutput to see when it has ended, or call Bash again as a new call if it is still needed.`,
    );
  }
  if (task.launchState === "cancel-pending") {
    throw new ToolError(
      `Background task ${task.id} ("${description}") was stopped while it was starting; its cancellation is in progress. Call Bash again if it is still needed.`,
    );
  }
  if (task.launchState === "dispatched") {
    return launchUnconfirmed(
      task.id,
      `Background task ${task.id} ("${description}") may have started, but its start was not confirmed; it will not be started again. Check TaskList before starting it again.`,
    );
  }
  throw new ToolError(
    `Background task ${task.id} ("${description}") may have started, but its start was not confirmed; it will not be started again. Check TaskList before starting it again.`,
    { kind: "unavailable" },
  );
}

/**
 * Managed `Bash` background launch (permission runtime cutover phase 8.2): the tool's only
 * background path (the SID launch is gone, permission activation W5-P2).
 *
 * Inside the held operation session it reserves the task (or, for a retry of the same run call,
 * reuses the reservation it persisted before: the same task id, artifact, deadline and
 * retention, so the start input and its hash are unchanged), with its artifact at
 * `${workingRoot}/.capybara/tasks/${taskId}.out` under the trusted working root. The start then
 * goes through the operation facade: admitted, bound to the reservation and dispatched under the
 * stable operation id, and acknowledged with its exact typed ref. The output path is told to the
 * model only after the acknowledgement. A refusal before dispatch settles the reservation; an
 * unknown outcome leaves it dispatched for reconciliation under the same identity.
 */
export async function runInBackgroundManaged(
  deps: SandboxToolDeps,
  ctx: BuiltinCallContext,
  input: BashInput,
): Promise<BuiltinResult> {
  const { background } = deps;
  const claim = ctx.executionClaim;
  if (!background?.reserveManaged || !background.failManagedPreEffect || !claim || !ctx.runId) {
    throw new ToolError(
      "Background tasks are not available here; call Bash without run_in_background.",
    );
  }
  const reserveManaged = background.reserveManaged.bind(background);
  const failManagedPreEffect = background.failManagedPreEffect.bind(background);
  const cfg = deps.config.get();
  const maxMs = backgroundMaxSeconds(cfg) * 1000;
  const requested = input.timeout;
  const seconds = (ctx.outsideExec?.timeoutMs ?? backgroundTimeoutMs(input, cfg)) / 1000;
  const root = sandboxConversationOf(ctx);
  const maxTasks = cfg.sandbox.background.maxTasks;
  const description = input.description ?? clip(input.command, 120);
  // The facade derives the same id from this call's first dispatched method.
  const operationId = operationIdFor({ claim, callId: ctx.callId, ordinal: 0 });
  const { value: launch, notices } = await inSandboxOperations(deps, ctx, (s) =>
    executeManagedStart(s, {
      deps,
      ctx,
      input,
      background,
      reserveManaged,
      failManagedPreEffect,
      executionId: claim.executionId,
      root,
      maxTasks,
      seconds,
      outputRetentionDays: cfg.tools.outputRetentionDays,
      description,
      operationId,
    }),
  );
  if (launch.kind === "full") {
    throw new ToolError(
      `${maxTasks} background tasks are already running; stop one with TaskStop or wait for one to finish, then retry`,
    );
  }
  if (launch.kind === "changed") {
    throw new ToolError(
      "This call already reserved a background task with a different command or working directory; it cannot be reused with changed input. Call Bash again as a new call.",
    );
  }
  if (deps.eventLog.publishChanged) {
    for (const c of new Set([ctx.conversationId, root])) {
      await deps.eventLog.publishChanged(c, "background");
    }
  }
  if (launch.kind === "unknown") {
    return launchUnconfirmed(
      launch.task.id,
      `Background task ${launch.task.id} ("${description}") may have started, but its start was not confirmed; it is being reconciled under its original identity and will not be started again. Check TaskList before starting it again.`,
    );
  }
  const { task } = launch;
  // a retry of a call whose acknowledged task has since ended reports the start it made; a ref
  // attached to an owed cancellation (a task stopped by its operation revoke before the ref was
  // known) is a stop still being applied, not a start
  const started =
    task.executionRef !== null &&
    (task.launchState === "acknowledged" ||
      (task.status !== "running" && task.launchState !== "cancel-pending"));
  if (!started) return handleUnstartedLaunch(launch, ctx, description);
  const lowered =
    requested !== undefined && requested > maxMs
      ? `\n[timeout ${requested} ms is over the background task maximum; it was lowered to ${maxMs} ms.]`
      : "";
  const shown = clip(input.command, 120);
  return {
    content: [
      {
        type: "text",
        text: withNotices(
          notices,
          managedStartedText(task.id, description, task.outputPath) + lowered,
        ),
      },
    ],
    isError: false,
    view: { kind: "command", description, exitCode: null, timedOut: false },
    display: display(`后台运行命令：${shown}`, `Started in the background: ${shown}`),
  };
}
