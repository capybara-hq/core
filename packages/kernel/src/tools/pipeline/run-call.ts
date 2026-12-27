import { parseToolKey, ToolError } from "@capybara-hq/plugin-sdk";
import type { ReviewRecord, ToolView } from "../../conversations/events.js";
import {
  fireObserve,
  type HookRunner,
  hookDeniedAudit,
  hookDeniedEvent,
  hookScope,
} from "../../runtime/hook-calls.js";
import type { WaitingFor } from "../../runtime/loop.js";
import { RunExecution } from "../../runtime/run-execution.js";
import type { MessageOutcome } from "../../runtime/subagents/messages.js";
import { permissionScopeHash } from "../../sandbox/permission-facts.js";
import { isEscalatedCall } from "../../sandbox/review/permission-candidate.js";
import type { ApprovalRecord } from "../approvals.service.js";
import { BUILTIN, SEND_MESSAGE, SUBAGENT_HANDBACK, TOOL_SEARCH } from "../builtin-names.js";
import { AGENT_TOOL, AgentToolInput } from "../builtins/agent.js";
import { HandbackInput } from "../builtins/handback.js";
import { SendMessageInput } from "../builtins/send-message.js";
import { isAlwaysLoaded, notLoadedText } from "../builtins/tool-search.js";
import { resolveOutputRefs } from "../outputs.js";
import type { QuestionCarried } from "../questions.service.js";
import type { BuiltinCallContext, CallPolicy, ResolvedTool } from "../registry.js";
import { validateInput } from "../validate.js";
import { finalizeCallOutcome, type HookBasePayload } from "./finalize-call.js";
import {
  approvalAuthorization,
  idem,
  isOperationScoped,
  resolvedPermissionInputHash,
} from "./helpers.js";
import {
  deniedText,
  hookDeniedText,
  RUN_STOPPED_TEXT,
  unavailableText,
  unknownToolText,
} from "./messages.js";
import {
  type AutoDecision,
  evaluatePolicyAndApproval,
  withOrgToolAdmission,
} from "./policy-approval.js";
import { writeToolResult } from "./presentation.js";
import { isolatedToolUnavailable, sentTools } from "./recovery.js";
import { reviewCall } from "./review-command.js";
import { siteRetryAllowed } from "./site-access.js";
import {
  type Authorization,
  type CallRerunOptions,
  OrgToolDenied,
  OrgToolPolicyChanged,
  type PipelineRuntime,
  type Resolved,
  type ReviewedRoots,
  type ReviewOutcome,
  type ToolCall,
  type ToolResume,
  type ToolStepContext,
} from "./types.js";

type FailFn = (content: string, key?: string, view?: ToolView) => Promise<undefined>;

async function resolveToolForCall(
  runtime: PipelineRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  resolved: Resolved,
  fail: FailFn,
): Promise<ResolvedTool | undefined> {
  const tool = resolved.tools.find((t) => t.key === call.name);
  if (!tool) {
    // A hidden `<prefix>__*` ref covers every tool of that source (a disabled or needs_config
    // connector), so a call of one of them gets the reason, not "unknown tool".
    const covers = (ref: string) =>
      ref === call.name || (ref.endsWith("__*") && call.name.startsWith(ref.slice(0, -1)));
    const why =
      resolved.unavailable.find((u) => u.ref === call.name) ??
      resolved.hidden?.find((u) => covers(u.ref));
    if (why) return fail(unavailableText(call.name, why.reason));
    const parsed = parseToolKey(call.name);
    if (
      runtime.replicas &&
      parsed?.kind === "extension" &&
      (await sentTools(runtime, ctx, true))?.has(call.name)
    ) {
      const isolation = await isolatedToolUnavailable(
        runtime,
        ctx,
        call.name,
        parsed.plugin,
        parsed.tool,
      );
      if (isolation !== undefined) return fail(isolation);
    }
    let keys = resolved.tools.map((t) => t.key);
    // In ToolSearch mode, only list always-loaded builtins and tools sent in this step's request.
    if (resolved.toolSearch === true) {
      const sent = await sentTools(runtime, ctx);
      if (sent !== null) keys = keys.filter((k) => isAlwaysLoaded(k) || sent.has(k));
    }
    keys.sort();
    // In ToolSearch mode an unloaded name is the protocol asking the model to search, not a failure.
    return fail(
      unknownToolText(call.name, keys, keys.includes(TOOL_SEARCH)),
      call.name,
      resolved.toolSearch === true ? { kind: "not_loaded" } : undefined,
    );
  }
  // In ToolSearch mode, the model may only call tools whose full definitions were sent in this
  // step's request (no auto-loading; spec 5.5 / 6.3).
  if (resolved.toolSearch === true && !isAlwaysLoaded(tool.key)) {
    const sent = await sentTools(runtime, ctx);
    if (sent !== null && !sent.has(tool.key)) {
      return fail(notLoadedText(tool.key), tool.key, { kind: "not_loaded" });
    }
  }
  return tool;
}

async function resolveAndValidateInput(
  runtime: PipelineRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  outKey: string,
  fail: FailFn,
): Promise<{ ok: true; input: unknown; callPolicy: CallPolicy | null } | { ok: false }> {
  let input: unknown;
  try {
    input = await resolveOutputRefs(call.input, (id) =>
      runtime.deps.outputs.load({ orgId: ctx.orgId, conversationId: ctx.conversationId }, id),
    );
  } catch (e) {
    if (e instanceof ToolError) {
      await fail(e.message, outKey);
      return { ok: false };
    }
    throw e;
  }
  // Connector and isolated extension tool schemas are untrusted: strip risky keywords and bound size.
  const invalid = validateInput(tool.key, tool.spec, input, {
    untrusted: tool.source.kind === "connector" || tool.untrustedSchema === true,
    log: runtime.deps.log,
  });
  if (invalid !== null) {
    await fail(invalid, outKey);
    return { ok: false };
  }
  // Per-call policy key (Platform tool spec §6.2): key and summary come from resolved input.
  const callPolicy: CallPolicy | null =
    (await tool.callPolicy?.(input, {
      orgId: ctx.orgId,
      accountId: ctx.accountId,
      agentId: ctx.agentId,
      conversationId: ctx.conversationId,
      rootConversationId: ctx.parent?.rootConversationId ?? ctx.conversationId,
      runId: ctx.runId,
      callId: call.id,
      rawInput: call.input,
      signal: ctx.signal,
    })) ?? null;
  return { ok: true, input, callPolicy };
}

async function runPreExecuteHooks(
  runtime: PipelineRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  outKey: string,
  input: unknown,
  review: ReviewRecord | undefined,
  fail: FailFn,
): Promise<{
  blocked: boolean;
  hooks: HookRunner | undefined;
  hookBase: HookBasePayload | null;
}> {
  const hooks = runtime.deps.pluginHooks;
  const scope = hookScope(hooks, ctx);
  if (scope && hooks?.has("tool.preExecute")) {
    // Sticky: a denial already logged for this call (e.g. a crash right after it) is final.
    const prior = await runtime.deps.eventLog.findByIdem(
      ctx.conversationId,
      idem.hookDenied(ctx.runId, call.id),
    );
    if (prior?.type === "hook_denied") {
      await fail(hookDeniedText(prior.payload.plugin, prior.payload.reason), outKey);
      return { blocked: true, hooks, hookBase: null };
    }
  }
  // Payload only built when a tool hook is registered (zero overhead otherwise).
  const hookBase: HookBasePayload | null =
    scope && hooks && (hooks.has("tool.preExecute") || hooks.has("tool.postExecute"))
      ? {
          ...scope,
          step: ctx.step,
          callId: call.id,
          toolKey: tool.key,
          specHash: tool.specHash,
          input,
        }
      : null;
  if (!hooks || !hookBase || !hooks.has("tool.preExecute")) {
    return { blocked: false, hooks, hookBase };
  }
  let verdict: Awaited<ReturnType<HookRunner["run"]>>;
  try {
    verdict = await hooks.run("tool.preExecute", hookBase, ctx.signal);
  } catch (e) {
    // `run()` rejects only when the run's signal aborted: an abort, never a deny.
    if (ctx.signal.aborted) {
      await fail(RUN_STOPPED_TEXT, outKey);
      return { blocked: true, hooks, hookBase };
    }
    throw e;
  }
  if (!verdict.allowed) {
    // `hook_denied`, its audit entry, and `tool_result` in one transaction.
    const site = {
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      accountId: ctx.accountId,
      agentId: ctx.agentId,
      idemKey: idem.hookDenied(ctx.runId, call.id),
    };
    const event = hookDeniedEvent(site, "tool.preExecute", verdict, {
      step: ctx.step,
      callId: call.id,
    });
    await writeToolResult(
      runtime,
      ctx,
      call.id,
      outKey,
      {
        content: hookDeniedText(verdict.plugin, verdict.reason),
        isError: true,
        ...(review !== undefined && { review }),
      },
      [event],
      undefined,
      [hookDeniedAudit(site, event.payload, verdict)],
    );
    return { blocked: true, hooks, hookBase };
  }
  return { blocked: false, hooks, hookBase };
}

function buildApprovalEvidence(
  ctx: ToolStepContext,
  callId: string,
  approval: ApprovalRecord | null,
  approvedHere: boolean,
  auto: AutoDecision | undefined,
): Pick<BuiltinCallContext, "approvalId" | "personallyConfirmed"> | undefined {
  if (approval?.status !== "approved" || !approvedHere) return undefined;
  const personallyConfirmed =
    approval.sessionConfirmed &&
    approval.decidedBy === ctx.accountId &&
    approval.requestedFor === ctx.accountId &&
    approval.runId === ctx.runId &&
    approval.callId === callId &&
    approval.scope === "once" &&
    auto === undefined;
  return {
    approvalId: approval.id,
    ...(personallyConfirmed && { personallyConfirmed: true as const }),
  };
}

function buildReviewedRoots(
  runtime: PipelineRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  deferSkill: boolean,
  reviewed: Extract<ReviewOutcome, { kind: "continue" }>,
  setReview: (r: ReviewRecord | undefined) => void,
): ReviewedRoots {
  return {
    ...(deferSkill && {
      reviewSkillDevice: async (signal: AbortSignal) => {
        const checked = await reviewCall(runtime, { ...ctx, signal }, call, tool, input);
        if (checked.kind === "wait") throw new ToolError("Skill cannot request command approval.");
        setReview(checked.review);
        if (checked.kind === "result") throw new ToolError(checked.content);
        return {
          ...(checked.workingRoot !== undefined && { reviewedWorkingRoot: checked.workingRoot }),
          ...(checked.reviewedAgainst !== undefined && {
            reviewedAgainstRoot: checked.reviewedAgainst,
          }),
        };
      },
    }),
    workingRoot: reviewed.workingRoot,
    against: reviewed.reviewedAgainst,
    ...(reviewed.sandboxEscalation !== undefined && { escalation: reviewed.sandboxEscalation }),
    ...(reviewed.projectWriteRefusal && { projectWriteRefusal: reviewed.projectWriteRefusal }),
    ...(reviewed.outsideExec && { outsideExec: reviewed.outsideExec }),
    ...(reviewed.commandAsk?.command?.outsideExec && {
      outsideExec: reviewed.commandAsk.command.outsideExec,
    }),
    ...(reviewed.sandboxEscalationRefusal !== undefined && {
      escalationRefusal: reviewed.sandboxEscalationRefusal,
    }),
  };
}

interface SpecialBuiltinContext {
  ctx: ToolStepContext;
  call: ToolCall;
  tool: ResolvedTool;
  outKey: string;
  input: unknown;
  authorization: Authorization;
  admit: <T>(commit: () => Promise<T>) => Promise<T>;
  admissionError: (error: unknown) => OrgToolDenied | OrgToolPolicyChanged;
  changedPolicy: (error: unknown) => Promise<WaitingFor | undefined>;
  fail: FailFn;
  hooks: HookRunner | undefined;
  hookBase: HookBasePayload | null;
}

async function handleAgentToolCall(
  runtime: PipelineRuntime,
  sc: SpecialBuiltinContext,
): Promise<{ handled: true; wait: WaitingFor | undefined } | { handled: false }> {
  const dispatcher = runtime.deps.subagents;
  if (sc.tool.source.kind !== "builtin" || sc.tool.key !== AGENT_TOOL || !dispatcher) {
    return { handled: false };
  }
  const parsed = AgentToolInput.safeParse(sc.input);
  if (!parsed.success) {
    await sc.fail(
      "Invalid agent call: pass description and prompt, and optionally subagent_type and model.",
      sc.outKey,
    );
    return { handled: true, wait: undefined };
  }
  await RunExecution.assertClaim();
  const r = await dispatcher
    .dispatch({
      ctx: sc.ctx,
      callId: sc.call.id,
      input: parsed.data,
      call: { toolKey: sc.outKey, authorization: sc.authorization, startedAt: Date.now() },
      admit: sc.admit,
    })
    .catch(sc.admissionError);
  if (r instanceof Error) return { handled: true, wait: await sc.changedPolicy(r) };
  if (r.kind === "refused") {
    await sc.fail(r.content, sc.outKey);
    return { handled: true, wait: undefined };
  }
  if (sc.hooks && sc.hookBase) {
    fireObserve(
      sc.hooks,
      "tool.postExecute",
      { ...sc.hookBase, isError: false, content: r.content, durationMs: 0 },
      sc.ctx.signal,
      runtime.deps.log,
    );
  }
  return { handled: true, wait: undefined };
}

async function handleAgentMessageCall(
  runtime: PipelineRuntime,
  sc: SpecialBuiltinContext,
): Promise<{ handled: true; wait: WaitingFor | undefined } | { handled: false }> {
  const messenger = runtime.deps.messages;
  if (
    sc.tool.source.kind !== "builtin" ||
    (sc.tool.key !== SEND_MESSAGE && sc.tool.key !== SUBAGENT_HANDBACK) ||
    !messenger
  ) {
    return { handled: false };
  }
  const t0 = Date.now();
  let r: MessageOutcome | OrgToolDenied | OrgToolPolicyChanged;
  if (sc.tool.key === SEND_MESSAGE) {
    const parsed = SendMessageInput.safeParse(sc.input);
    if (!parsed.success) {
      await sc.fail("Invalid SendMessage call: pass to and message.", sc.outKey);
      return { handled: true, wait: undefined };
    }
    r = await messenger
      .toChild(sc.ctx, sc.call.id, parsed.data.to, parsed.data.message, {
        authorization: sc.authorization,
        admit: sc.admit,
      })
      .catch(sc.admissionError);
  } else {
    const parsed = HandbackInput.safeParse(sc.input);
    if (!parsed.success) {
      await sc.fail("Invalid SubagentHandback call: pass message.", sc.outKey);
      return { handled: true, wait: undefined };
    }
    r = await messenger
      .toParent(sc.ctx, "report", parsed.data.message, sc.call.id, sc.admit)
      .catch(sc.admissionError);
  }
  if (r instanceof Error) return { handled: true, wait: await sc.changedPolicy(r) };
  if (r.isError) {
    await sc.fail(r.content, sc.outKey);
    return { handled: true, wait: undefined };
  }
  const durationMs = Date.now() - t0;
  if (r.logged !== true) {
    await writeToolResult(
      runtime,
      sc.ctx,
      sc.call.id,
      sc.outKey,
      { content: r.content, isError: false },
      [],
      { durationMs, connectorId: null, authorization: sc.authorization },
    );
  }
  if (sc.hooks && sc.hookBase) {
    fireObserve(
      sc.hooks,
      "tool.postExecute",
      { ...sc.hookBase, isError: false, content: r.content, durationMs },
      sc.ctx.signal,
      runtime.deps.log,
    );
  }
  return { handled: true, wait: undefined };
}

function buildStartedPayload(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  input: unknown,
  outsideSubject: string | undefined,
) {
  const permissionInput = isOperationScoped(runtime.deps, tool, input)
    ? {
        callInputHash: permissionScopeHash(call.input),
        resolvedInputHash: resolvedPermissionInputHash(input, outsideSubject),
        ...(outsideSubject && { outsideSubject }),
        ...(isEscalatedCall(tool.key, input) ? { sandbox: "escalated" as const } : {}),
      }
    : undefined;
  return {
    step: ctx.step,
    callId: call.id,
    toolKey: tool.key,
    specHash: tool.specHash,
    ...(permissionInput !== undefined && { permissionInput }),
  };
}

/**
 * Runs a single tool call through all pipeline stages: tool resolution, `$output` ref resolution,
 * input validation, policy/approval/profile/secure-input evaluation, command/permission review,
 * `tool.preExecute` hooks, durable `tool_call_started` admission, execution, and result
 * finalization.
 */
export async function runPipelineCall(
  runtime: PipelineRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  resolved: Resolved,
  attempt: number,
  resume: ToolResume | undefined,
  carried: QuestionCarried = {},
  rerun: CallRerunOptions = {},
): Promise<WaitingFor | undefined> {
  let review: ReviewRecord | undefined;
  const fail: FailFn = async (content, key = call.name, view) => {
    await writeToolResult(runtime, ctx, call.id, key, {
      content,
      isError: true,
      ...(view !== undefined && { view }),
      ...(review !== undefined && { review }),
    });
    return undefined;
  };

  const tool = await resolveToolForCall(runtime, ctx, call, resolved, fail);
  if (!tool) return undefined;
  const outKey = tool.key;

  const validated = await resolveAndValidateInput(runtime, ctx, call, tool, outKey, fail);
  if (!validated.ok) return undefined;
  const { input, callPolicy } = validated;

  const policyOutcome = await evaluatePolicyAndApproval(
    runtime,
    ctx,
    call,
    tool,
    input,
    callPolicy,
  );
  if (policyOutcome.kind === "fail") return fail(policyOutcome.content, outKey);
  if (policyOutcome.kind === "wait") return policyOutcome.wait;
  const { policyKey, policyTool, decision, approval, approvedHere, auto, secureInputId } =
    policyOutcome;
  let { authorization } = policyOutcome;

  // Auto mode spec §5.1: command review after policy/approval, before hooks and `tool_call_started`.
  // Skill defers the device check until just before sandbox entry.
  const deferSkill = tool.source.kind === "builtin" && tool.key === BUILTIN.Skill;
  const reviewed: ReviewOutcome = deferSkill
    ? { kind: "continue" }
    : await reviewCall(runtime, ctx, call, tool, input);
  if (reviewed.kind === "wait") return reviewed.wait;
  if (reviewed.kind === "result") {
    review = reviewed.review;
    return fail(reviewed.content, outKey);
  }
  review = reviewed.review;
  const reviewedRoots = buildReviewedRoots(
    runtime,
    ctx,
    call,
    tool,
    input,
    deferSkill,
    reviewed,
    (r) => {
      review = r;
    },
  );
  if (reviewed.commandAsk !== undefined) authorization = approvalAuthorization(reviewed.commandAsk);

  const preHook = await runPreExecuteHooks(runtime, ctx, call, tool, outKey, input, review, fail);
  if (preHook.blocked) return undefined;
  const { hooks, hookBase } = preHook;

  const admit = <T>(commit: () => Promise<T>): Promise<T> =>
    withOrgToolAdmission(
      runtime,
      ctx,
      tool,
      policyKey,
      call.input,
      approvedHere ? approval : null,
      auto,
      commit,
    );
  const admissionError = (error: unknown): OrgToolDenied | OrgToolPolicyChanged => {
    if (error instanceof OrgToolDenied || error instanceof OrgToolPolicyChanged) return error;
    throw error;
  };
  const changedPolicy = (error: unknown): Promise<WaitingFor | undefined> => {
    if (error instanceof OrgToolDenied) return fail(deniedText(tool.key, callPolicy?.key), outKey);
    if (error instanceof OrgToolPolicyChanged) {
      return runtime.runCall(ctx, call, resolved, attempt, resume, carried, rerun);
    }
    throw error;
  };

  const specialCtx: SpecialBuiltinContext = {
    ctx,
    call,
    tool,
    outKey,
    input,
    authorization,
    admit,
    admissionError,
    changedPolicy,
    fail,
    hooks,
    hookBase,
  };
  const agentHandled = await handleAgentToolCall(runtime, specialCtx);
  if (agentHandled.handled) return agentHandled.wait;
  const messageHandled = await handleAgentMessageCall(runtime, specialCtx);
  if (messageHandled.handled) return messageHandled.wait;

  if (
    rerun.site !== undefined &&
    (rerun.site.toolSpecHash !== tool.specHash ||
      rerun.site.callInputHash !== permissionScopeHash(call.input) ||
      !(await siteRetryAllowed(runtime, ctx, call.id, tool, input, rerun.site)))
  ) {
    return fail("This site approval is no longer valid. The action did not run.", outKey);
  }

  try {
    const outsideSubject = reviewed.commandAsk?.command?.outsideSubject ?? reviewed.outsideSubject;
    const payload = buildStartedPayload(runtime, ctx, call, tool, input, outsideSubject);
    await admit(() =>
      runtime.deps.eventLog.append(ctx.conversationId, [
        {
          type: "tool_call_started",
          runId: ctx.runId,
          idemKey: idem.started(ctx.runId, call.id, attempt),
          payload,
        },
      ]),
    );
  } catch (error) {
    return changedPolicy(error);
  }

  const t0 = Date.now();
  await RunExecution.assertClaim();
  const silentGeneration =
    policyTool.defaultPolicy === "allow" && decision === "allow" && !approvedHere
      ? tool.silentDefault?.generation
      : undefined;
  const outcome = await runtime.execute(
    tool,
    input,
    ctx,
    call.id,
    resume,
    resolved.tools,
    reviewedRoots,
    buildApprovalEvidence(ctx, call.id, approval, approvedHere, auto),
    auto === undefined
      ? undefined
      : {
          source: auto.source,
          ...(auto.fileSha256 !== undefined && { fileSha256: auto.fileSha256 }),
        },
    secureInputId,
    rerun.site?.approval,
    silentGeneration,
    attempt,
  );
  const durationMs = Date.now() - t0;
  await runtime.deps.hooks?.afterExecute?.(ctx.runId, call.id);

  return finalizeCallOutcome(runtime, {
    ctx,
    call,
    tool,
    outKey,
    input,
    resolved,
    attempt,
    resume,
    carried,
    rerun,
    authorization,
    reviewedRoots,
    review,
    outcome,
    durationMs,
    hooks,
    hookBase,
  });
}
