import { DeviceAccessError, type SiteAccessApproval, ToolError } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { isExtensionEnabled } from "../../extensions/enabled.js";
import {
  ExtensionUnloadedError,
  PLUGIN_UNLOADED_TOOL_ERROR,
  PLUGIN_WITHDRAWN_TOOL_ERROR,
  RegistrationWithdrawnError,
} from "../../extensions/inflight.js";
import { currentExecutionClaim, RunExecution } from "../../runtime/run-execution.js";
import { attachCallScope, type CallScope, stillStartingUnsent } from "../call-scope.js";
import type { BuiltinCallContext, ResolvedTool } from "../registry.js";
import { runBounded } from "./bounded.js";
import {
  errName,
  extensionCallContext,
  extensionCallGate,
  isInputRequired,
  withBlocked,
} from "./helpers.js";
import {
  deviceStartingTimeoutText,
  failedText,
  RUN_STOPPED_DURING_TEXT,
  SILENT_REFUSAL_TEXT,
  timeoutText,
} from "./messages.js";
import { isolatedToolUnavailable } from "./recovery.js";
import type {
  ExecOutcome,
  PipelineRuntime,
  ReviewedRoots,
  ToolResume,
  ToolStepContext,
} from "./types.js";

const MODEL_DENY_API_CODES: ReadonlySet<string> = new Set([
  "model.hook_denied",
  "model.budget_exceeded",
  "model.budget_currency_mismatch",
  "model.budget_unavailable",
]);

/**
 * Turns a thrown error into a model-visible outcome: `ToolError` and `DeviceAccessError` messages
 * are passed through verbatim (actionable English); other errors only report the error class name.
 */
export function formatThrownError(
  runtime: Pick<PipelineRuntime, "deps">,
  key: string,
  e: unknown,
): ExecOutcome {
  if (e instanceof ToolError) return { kind: "error", message: e.message };
  // A `ctx.deviceAccess` refusal the handler let through: its message is actionable English.
  if (e instanceof DeviceAccessError) return { kind: "error", message: e.message };
  // An extension tool's `ctx.models.embed` denied by a policy hook (spec B §5.4): the model sees
  // the deny text (sanitized reason), as for a denied tool call, not a generic failure.
  if (e instanceof ApiError && MODEL_DENY_API_CODES.has(e.code)) {
    return { kind: "error", message: e.message };
  }
  // The permission of the tool's registration was revoked mid-call (plan task 1.5c).
  if (e instanceof RegistrationWithdrawnError) {
    runtime.deps.log.warn("tool call aborted: registration withdrawn", {
      toolKey: key,
      plugin: e.plugin,
    });
    return { kind: "error", message: PLUGIN_WITHDRAWN_TOOL_ERROR };
  }
  // The plugin instance providing the tool was unloaded (disabled/upgraded) after drain (C17).
  if (e instanceof ExtensionUnloadedError) {
    runtime.deps.log.warn("tool call aborted: plugin unloaded", { toolKey: key, plugin: e.plugin });
    return { kind: "error", message: PLUGIN_UNLOADED_TOOL_ERROR };
  }
  // Never log arguments or results; error details are redacted by the logger.
  runtime.deps.log.warn("tool call failed", { toolKey: key, err: e });
  return { kind: "error", message: failedText(key, errName(e)) };
}

function buildBuiltinExtras(
  ctx: ToolStepContext,
  stepTools: readonly ResolvedTool[] | undefined,
  reviewed: ReviewedRoots | undefined,
  approvalEvidence: Pick<BuiltinCallContext, "approvalId" | "personallyConfirmed"> | undefined,
  decision: BuiltinCallContext["decision"] | undefined,
  secureInputId: string | undefined,
): Partial<Omit<BuiltinCallContext, "signal">> {
  const extras: Partial<Omit<BuiltinCallContext, "signal">> = {
    runId: ctx.runId,
    executionClaim: currentExecutionClaim(),
    step: ctx.step,
    agentVersion: ctx.agentVersion,
  };
  if (stepTools !== undefined) extras.tools = stepTools;
  if (ctx.deadline !== undefined) extras.runDeadline = ctx.deadline;
  if (approvalEvidence !== undefined) Object.assign(extras, approvalEvidence);
  if (reviewed?.reviewSkillDevice) extras.reviewSkillDevice = reviewed.reviewSkillDevice;
  if (reviewed?.projectWriteRefusal) extras.projectWriteRefusal = reviewed.projectWriteRefusal;
  if (reviewed?.outsideExec) extras.outsideExec = reviewed.outsideExec;
  if (decision !== undefined) extras.decision = decision;
  if (secureInputId !== undefined) extras.secureInputId = secureInputId;
  // A reviewed call runs in the working root its review judged (project root spec §4.3).
  if (reviewed?.workingRoot !== undefined) extras.reviewedWorkingRoot = reviewed.workingRoot;
  // And the root it was judged against, workspace included (B-18, the managed route).
  if (reviewed?.against !== undefined) extras.reviewedAgainstRoot = reviewed.against;
  if (reviewed?.escalation !== undefined) extras.sandboxEscalation = reviewed.escalation;
  if (reviewed?.escalationRefusal !== undefined) {
    extras.sandboxEscalationRefusal = reviewed.escalationRefusal;
  }
  if (ctx.parent !== undefined) {
    extras.parentRunId = ctx.parent.runId;
    if (ctx.parent.budgetRunId !== undefined) extras.budgetRunId = ctx.parent.budgetRunId;
    extras.parent = {
      conversationId: ctx.parent.conversationId,
      runId: ctx.parent.runId,
      callId: ctx.parent.callId,
    };
  }
  if (ctx.conversationKind !== undefined) extras.conversationKind = ctx.conversationKind;
  return extras;
}

function resolveLocalTimeoutMs(
  tool: ResolvedTool,
  input: unknown,
  toolsCfg: { timeoutMs: number; maxTimeoutMs: number },
): number {
  // Builtin tools may set their own limit from input (e.g. sandbox bash command timeout + margin).
  const ownMs = tool.timeoutMs?.(input);
  if (ownMs === undefined) return toolsCfg.timeoutMs;
  // An extension tool's declared limit never exceeds the deployment's ceiling.
  if (tool.source.kind === "plugin") return Math.min(ownMs, toolsCfg.maxTimeoutMs);
  return ownMs;
}

async function resolveToolHandler(
  runtime: Pick<PipelineRuntime, "deps" | "replicas">,
  tool: ResolvedTool,
  ctx: ToolStepContext,
  silentGeneration: number | undefined,
) {
  // Resolve the handler after the last await. Its generation and confirmed grant are
  // checked in the same turn that enters the handler.
  let handler = runtime.deps.registry.handler(tool.source, silentGeneration);
  // A silent call whose lease is no longer confirmed at the current grant epoch (another
  // grant change advanced it since the policy decision, or the poll lags) confirms once
  // more; the handler is then resolved in the same turn as that confirmation, so it runs
  // on the state just confirmed. A lease still confirmed takes the line above, no await.
  if (!handler && silentGeneration !== undefined && tool.silentDefault !== undefined) {
    if (await tool.silentDefault.confirm()) {
      handler = runtime.deps.registry.handler(tool.source, silentGeneration);
    }
  }
  if (!handler && silentGeneration !== undefined) {
    const refusal = runtime.deps.registry.silentRefusal?.(tool.source, silentGeneration);
    if (refusal !== undefined) {
      throw new ToolError(SILENT_REFUSAL_TEXT[refusal](tool.key), {
        kind: refusal === "unconfirmed" ? "unavailable" : "error",
      });
    }
  }
  if (!handler) {
    const isolation =
      tool.source.kind === "plugin"
        ? await isolatedToolUnavailable(
            runtime,
            ctx,
            tool.key,
            tool.source.plugin,
            tool.source.name,
          )
        : undefined;
    throw new ToolError(isolation ?? `Tool ${tool.key} is no longer available.`, {
      kind: "unavailable",
    });
  }
  return handler;
}

function buildCallScopeOptions(
  tool: ResolvedTool,
  ctx: ToolStepContext,
  rootConversationId: string,
  callAttempt: number,
  deadlineAt: number,
) {
  return {
    toolKey: tool.key,
    callAttempt,
    runId: ctx.runId,
    step: ctx.step,
    rootConversationId,
    unattended: ctx.unattended != null,
    deadlineAt,
    agentVersion: ctx.agentVersion,
    ...(ctx.conversationKind !== undefined && { conversationKind: ctx.conversationKind }),
    ...(ctx.parent !== undefined && {
      parent: {
        conversationId: ctx.parent.conversationId,
        runId: ctx.parent.runId,
        callId: ctx.parent.callId,
        ...(ctx.parent.budgetRunId !== undefined && {
          budgetRunId: ctx.parent.budgetRunId,
        }),
      },
    }),
  };
}

function settleLocalBoundedResult(
  runtime: Pick<PipelineRuntime, "deps">,
  tool: ResolvedTool,
  r: { value: unknown } | "timeout" | "aborted",
  timeoutMs: number,
  scope: CallScope | undefined,
): ExecOutcome {
  if (r === "timeout") {
    const starting = stillStartingUnsent(scope);
    if (starting) {
      runtime.deps.log.info("tool call timed out while its device was still starting", {
        toolKey: tool.key,
        timeoutMs,
      });
    }
    const message = starting
      ? deviceStartingTimeoutText(tool.key, timeoutMs)
      : timeoutText(tool.key, timeoutMs);
    return withBlocked({ kind: "error", message }, scope);
  }
  // A launch reviewed before the call stopped or asked is kept with its result.
  if (r === "aborted") {
    return withBlocked({ kind: "error", message: RUN_STOPPED_DURING_TEXT }, scope);
  }
  if (isInputRequired(r.value)) {
    return withBlocked(
      {
        kind: "input_required",
        form: r.value.form,
        state: r.value.state ?? null,
        ...(r.value.open !== undefined && { open: r.value.open }),
        ...(tool.source.kind === "plugin" &&
          r.value.watch !== undefined && { watch: r.value.watch }),
      },
      scope,
    );
  }
  return withBlocked({ kind: "result", result: r.value }, scope);
}

async function resolvePluginToolConfig(
  runtime: Pick<PipelineRuntime, "deps" | "replicas">,
  tool: ResolvedTool,
  ctx: ToolStepContext,
): Promise<{ ok: true; config: { config?: unknown } } | { ok: false; outcome: ExecOutcome }> {
  if (tool.source.kind !== "plugin") return { ok: true, config: {} };
  // Organization enablement may have changed since the step resolved its tools.
  const gate = await extensionCallGate(runtime.deps, ctx.orgId, tool.key, tool.source, {
    checkEnabled: (orgId, plugin) => isExtensionEnabled(runtime.deps.db, orgId, plugin),
  });
  if (!gate.ok) {
    const isolation = gate.transient
      ? await isolatedToolUnavailable(runtime, ctx, tool.key, tool.source.plugin, tool.source.name)
      : undefined;
    return { ok: false, outcome: { kind: "error", message: isolation ?? gate.message } };
  }
  return { ok: true, config: { config: gate.config } };
}

/**
 * Executes a builtin or extension tool directly with timeout and abort racing.
 */
export async function executeLocalTool(
  runtime: Pick<PipelineRuntime, "deps" | "config" | "extensions" | "replicas">,
  tool: ResolvedTool,
  input: unknown,
  ctx: ToolStepContext,
  callId: string,
  resume?: ToolResume,
  stepTools?: readonly ResolvedTool[],
  reviewed?: ReviewedRoots,
  approvalEvidence?: Pick<BuiltinCallContext, "approvalId" | "personallyConfirmed">,
  decision?: BuiltinCallContext["decision"],
  secureInputId?: string,
  siteAccess?: SiteAccessApproval,
  silentGeneration?: number,
  callAttempt = 1,
): Promise<ExecOutcome> {
  if (
    siteAccess !== undefined &&
    (tool.source.kind !== "plugin" ||
      runtime.extensions?.current(tool.source.plugin)?.manifest.permissions?.deviceAccess
        ?.siteAccess !== true)
  ) {
    return {
      kind: "error",
      message: "This site approval is no longer valid. The action did not run.",
    };
  }
  // An extension handler gets only the SDK ToolCallContext; a builtin also gets the step's
  // resolved tools (ToolSearch) and internal review/sandbox context fields.
  const rootConversationId = ctx.parent?.rootConversationId ?? ctx.conversationId;
  const base: Omit<BuiltinCallContext, "signal"> = {
    ...extensionCallContext({
      orgId: ctx.orgId,
      accountId: ctx.accountId,
      agentId: ctx.agentId,
      conversationId: ctx.conversationId,
      rootConversationId,
      runId: ctx.runId,
      callId,
      source: ctx.source,
      ownerAccountId: ctx.ownerAccountId,
      role: ctx.role,
    }),
    ...(resume !== undefined && { resume }),
    ...(siteAccess !== undefined && { siteAccess }),
    ...(tool.source.kind === "builtin"
      ? buildBuiltinExtras(ctx, stepTools, reviewed, approvalEvidence, decision, secureInputId)
      : {}),
  };
  const timeoutMs = resolveLocalTimeoutMs(tool, input, runtime.config.get().tools);
  let scope: CallScope | undefined;
  try {
    // A plugin tool runs with the extension's effective config for the org, never without it
    // (layering spec A §6): one read per call, cached by EffectiveConfigs.
    const gated = await resolvePluginToolConfig(runtime, tool, ctx);
    if (!gated.ok) return gated.outcome;
    const deadlineAt =
      performance.now() + Math.min(timeoutMs, (ctx.deadline ?? Infinity) - Date.now());
    const r = await runBounded(
      ctx.signal,
      async (signal) => {
        await RunExecution.assertClaim();
        signal.throwIfAborted();
        // The call scope lives on this call's own context object (never a module map).
        const call = { ...base, ...gated.config, signal };
        scope = attachCallScope(
          call,
          buildCallScopeOptions(tool, ctx, rootConversationId, callAttempt, deadlineAt),
        );
        const handler = await resolveToolHandler(runtime, tool, ctx, silentGeneration);
        return await handler(input, call);
      },
      undefined,
      timeoutMs,
    );
    return settleLocalBoundedResult(runtime, tool, r, timeoutMs, scope);
  } catch (e) {
    return withBlocked(formatThrownError(runtime, tool.key, e), scope);
  }
}
