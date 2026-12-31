import {
  connectionGrantKey,
  UNATTENDED_CONNECTION_ERROR,
  UNATTENDED_QUESTION_ERROR,
  unattendedFails,
} from "../../automations/unattended.js";
import type { AppendEvent } from "../../conversations/event-log.js";
import type { ReviewRecord } from "../../conversations/events.js";
import { fireObserve, type HookRunner } from "../../runtime/hook-calls.js";
import type { WaitingFor } from "../../runtime/loop.js";
import { browserDestination } from "../../sandbox/private-destination.js";
import { isEscalatedCall } from "../../sandbox/review/permission-candidate.js";
import { serviceHostKey } from "../call-scope.js";
import { denialHintFor, type ReportedHost, withNetworkNotes } from "../network-asks.js";
import { renderResult, spillIfLarge } from "../outputs.js";
import type { QuestionCarried } from "../questions.service.js";
import type { ResolvedTool } from "../registry.js";
import { storeResultImages } from "../result-images.js";
import { idem, privateAccessAudits, withCarried } from "./helpers.js";
import { askToolInput } from "./input-request.js";
import { handleLoopbackBlocked } from "./loopback-blocked.js";
import {
  cardOf,
  denialHintOf,
  deviceCodeEvent,
  displayOf,
  loadedFrom,
  loginCodeOf,
  mediaFrom,
  networkReportOf,
  openOf,
  storeResultImage,
  surfaceConnectInRoot,
  viewForContent,
  viewOf,
  withoutPreview,
  writeToolResult,
} from "./presentation.js";
import { admittedOutsideSandbox, ownDeviceReport } from "./recovery.js";
import { handleSiteAccess } from "./site-access.js";
import type {
  Authorization,
  CallAudit,
  CallRerunOptions,
  ExecOutcome,
  PipelineRuntime,
  Resolved,
  ReviewedRoots,
  ServiceBlocked,
  ToolCall,
  ToolResume,
  ToolStepContext,
} from "./types.js";

export interface HookBasePayload {
  orgId: string;
  conversationId: string;
  runId: string;
  accountId: string;
  agentId: string;
  agentVersion: number;
  parent?: { conversationId: string; runId: string; callId: string };
  step: number;
  callId: string;
  toolKey: string;
  specHash: string;
  input: unknown;
}

export interface FinalizeCallParams {
  ctx: ToolStepContext;
  call: ToolCall;
  tool: ResolvedTool;
  outKey: string;
  input: unknown;
  resolved: Resolved;
  attempt: number;
  resume: ToolResume | undefined;
  carried: QuestionCarried;
  rerun: CallRerunOptions;
  authorization: Authorization;
  reviewedRoots: ReviewedRoots;
  review: ReviewRecord | undefined;
  outcome: ExecOutcome;
  durationMs: number;
  hooks: HookRunner | undefined;
  hookBase: HookBasePayload | null;
}

function firePostExecute(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  hooks: HookRunner | undefined,
  hookBase: HookBasePayload | null,
  isError: boolean,
  content: string,
  durationMs: number,
): void {
  if (!hooks || !hookBase) return;
  fireObserve(
    hooks,
    "tool.postExecute",
    { ...hookBase, isError, content, durationMs },
    ctx.signal,
    runtime.deps.log,
  );
}

async function applyUnattendedFailMode(
  runtime: Pick<PipelineRuntime, "recordMissingGrant">,
  ctx: ToolStepContext,
  outcome: ExecOutcome,
): Promise<ExecOutcome> {
  if (!unattendedFails(ctx.unattended) || ctx.unattended == null) return outcome;
  // A watched wait needs nobody: it stays allowed (browser long waits spec §5.2, R8).
  if (outcome.kind === "input_required" && outcome.watch === undefined) {
    return {
      kind: "error",
      message: UNATTENDED_QUESTION_ERROR,
      ...(outcome.blocked !== undefined && { blocked: outcome.blocked }),
      ...(outcome.review !== undefined && { review: outcome.review }),
    };
  }
  if (outcome.kind === "connection_required") {
    await runtime.recordMissingGrant(
      ctx.unattended.taskRunId,
      connectionGrantKey(outcome.connectorSlug),
    );
    return { kind: "error", message: UNATTENDED_CONNECTION_ERROR(outcome.connectorName) };
  }
  return outcome;
}

async function settleInputRequiredOutcome(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  attempt: number,
  outcome: ExecOutcome,
): Promise<
  | { kind: "wait"; wait: WaitingFor }
  | { kind: "continue"; outcome: Exclude<ExecOutcome, { kind: "input_required" }> }
> {
  if (outcome.kind !== "input_required") return { kind: "continue", outcome };
  const open =
    tool.source.kind === "plugin" && outcome.open !== undefined
      ? openOf(runtime.deps, outcome.open, tool.source.plugin, tool.key)
      : undefined;
  const { open: _raw, ...asking } = outcome;
  const asked = await askToolInput(runtime, ctx, call.id, tool.key, attempt, {
    ...asking,
    ...(open !== undefined && { open }),
    source: tool.source,
  });
  if (typeof asked !== "string") return { kind: "wait", wait: asked };
  return {
    kind: "continue",
    outcome: {
      kind: "error",
      message: asked,
      ...(outcome.blocked !== undefined && { blocked: outcome.blocked }),
      ...(outcome.review !== undefined && { review: outcome.review }),
    },
  };
}

function buildServiceNetworkReport(
  tool: ResolvedTool,
  commandReport: { deviceId: string; blocked: ReportedHost[] } | undefined,
  scoped: (ServiceBlocked & { deviceId: string }) | undefined,
  serviceHosts: ServiceBlocked["hosts"] | undefined,
): { deviceId: string; blocked: ReportedHost[] } | undefined {
  if (commandReport !== undefined) return commandReport;
  if (scoped === undefined || serviceHosts === undefined || serviceHosts.length === 0) {
    return undefined;
  }
  const destination = scoped.privateDestination;
  const proposal =
    destination &&
    tool.source.kind === "plugin" &&
    tool.source.plugin === "browser" &&
    browserDestination({
      host: destination.host,
      port: destination.port,
      layer: "address",
      class: "private",
    });
  return {
    deviceId: scoped.deviceId,
    // Browser reports are untrusted. Only a validated exact destination can prompt.
    blocked: serviceHosts.map(({ host, layer }) =>
      proposal && layer === "address" && host === proposal.host
        ? { host: proposal.destination, port: proposal.port, layer: "private" as const }
        : { host, layer, port: 443 },
    ),
  };
}

async function renderAndPrepareOutput(
  runtime: Pick<PipelineRuntime, "deps" | "config" | "resultImages">,
  ctx: ToolStepContext,
  call: ToolCall,
  tool: ResolvedTool,
  resolved: Resolved,
  outcome: Exclude<ExecOutcome, { kind: "input_required" }>,
) {
  const images =
    outcome.kind === "result"
      ? await storeResultImages(
          outcome.result,
          tool.key,
          storeResultImage(runtime, ctx),
          (err) =>
            runtime.deps.log.warn("cannot store an image of a tool result", {
              toolKey: tool.key,
              error: err instanceof Error ? err.message : String(err),
            }),
          ctx.signal,
        )
      : undefined;
  const rendered =
    outcome.kind === "result"
      ? renderResult(outcome.result, images?.texts)
      : { text: outcome.message, contentTypes: [], isError: true };
  const isBuiltinResult = outcome.kind === "result" && tool.source.kind === "builtin";
  const loadedTools = isBuiltinResult ? loadedFrom(outcome.result, resolved.tools) : [];
  const builtinMedia = isBuiltinResult ? mediaFrom(outcome.result) : undefined;
  const allMedia = [...(builtinMedia ?? []), ...(images?.media ?? [])];
  const media = allMedia.length > 0 ? allMedia : undefined;
  const display =
    outcome.kind === "result" && (tool.source.kind !== "connector" || tool.source.resources)
      ? displayOf(runtime.deps, outcome.result, tool.key)
      : undefined;
  const view = isBuiltinResult
    ? viewOf(runtime.deps, outcome.result, tool.key, rendered.text)
    : undefined;
  const card =
    outcome.kind === "result" && tool.source.kind === "plugin"
      ? cardOf(runtime.deps, outcome.result, tool.source.plugin, tool.key)
      : undefined;
  const loginCode = isBuiltinResult ? loginCodeOf(outcome.result) : undefined;
  const cfg = runtime.config.get().tools;
  const spilled = await spillIfLarge(
    rendered.text,
    {
      spillChars: Math.min(cfg.outputSpillChars, tool.spillChars ?? Number.POSITIVE_INFINITY),
      previewChars: cfg.outputPreviewChars,
    },
    (content) =>
      runtime.deps.outputs.save({
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        callId: call.id,
        ...(tool.key === "Bash" && tool.source.kind === "builtin" && { bashRunId: ctx.runId }),
        content,
      }),
  );
  const pre: AppendEvent[] =
    outcome.kind === "connection_required"
      ? [
          {
            type: "connection_required",
            runId: ctx.runId,
            idemKey: idem.connection(ctx.runId, call.id),
            payload: {
              step: ctx.step,
              callId: call.id,
              appId: outcome.connectorId,
              appName: outcome.connectorName,
              ...(outcome.reconnect && { reconnect: true as const }),
            },
          },
        ]
      : [];
  if (
    loginCode !== undefined &&
    !(await runtime.deps.eventLog.deviceCodeShown(ctx.conversationId, loginCode.code))
  ) {
    pre.push(deviceCodeEvent(ctx.runId, ctx.step, call.id, loginCode));
  }
  const reported = isBuiltinResult ? networkReportOf(outcome.result) : undefined;
  const denialHint = isBuiltinResult ? denialHintOf(outcome.result) : undefined;
  return {
    rendered,
    spilled,
    loadedTools,
    media,
    display,
    view,
    card,
    loginCode,
    pre,
    reported,
    denialHint,
  };
}

type PreparedOutput = Awaited<ReturnType<typeof renderAndPrepareOutput>>;

function buildKeptResult(prepared: PreparedOutput, review: ReviewRecord | undefined) {
  const { rendered, spilled, display, view, media, loginCode, denialHint } = prepared;
  return {
    text: rendered.text,
    content: spilled.content,
    isError: rendered.isError,
    ...(spilled.outputId !== undefined && { outputId: spilled.outputId }),
    ...(rendered.contentTypes.length > 0 && { contentTypes: rendered.contentTypes }),
    ...(display !== undefined && { display }),
    ...(view !== undefined && { view: withoutPreview(view) }),
    ...(media !== undefined && { media }),
    ...(review !== undefined && { review }),
    ...(loginCode !== undefined && { loginCode }),
    ...(denialHint !== undefined && { denialHint }),
  };
}

async function resolveFinalReview(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  callId: string,
  toolKey: string,
  input: unknown,
  initialReview: ReviewRecord | undefined,
  outcome: ExecOutcome,
): Promise<ReviewRecord | undefined> {
  let review = initialReview;
  if (review === undefined && outcome.kind !== "connection_required") review = outcome.review;
  // The record says a call ran outside the sandbox only when admission gave it that scope.
  if (review !== undefined && isEscalatedCall(toolKey, input)) {
    const { sandbox: _asked, ...rest } = review;
    review = (await admittedOutsideSandbox(runtime, ctx.runId, callId))
      ? { ...rest, sandbox: "escalated" }
      : rest;
  }
  return review;
}

async function handleSiteAccessStep(
  runtime: PipelineRuntime,
  params: FinalizeCallParams,
  outcome: Exclude<ExecOutcome, { kind: "input_required" }>,
  keptResult: ReturnType<typeof buildKeptResult>,
  pre: AppendEvent[],
  callAudit: CallAudit,
): Promise<{ handled: true; wait: WaitingFor | undefined } | { handled: false }> {
  const site =
    outcome.kind === "result" || outcome.kind === "error" ? outcome.siteAccess : undefined;
  if (site === undefined) return { handled: false };
  const { ctx, call, tool, outKey, input, resolved, attempt, resume, carried, rerun } = params;
  const handled = await handleSiteAccess(
    runtime,
    ctx,
    call,
    tool,
    input,
    site,
    attempt,
    keptResult,
    pre,
    callAudit,
    rerun.site,
  );
  if (handled.kind === "wait") return { handled: true, wait: handled.wait };
  if (handled.kind === "rerun") {
    const wait = await runtime.runCall(ctx, call, resolved, attempt + 1, resume, carried, {
      site: handled.site,
    });
    return { handled: true, wait };
  }
  await writeToolResult(
    runtime,
    ctx,
    call.id,
    outKey,
    {
      ...keptResult,
      content: withNetworkNotes(keptResult.content, [handled.note]),
      isError: true,
    },
    pre,
    callAudit,
  );
  return { handled: true, wait: undefined };
}

async function handleLoopbackStep(
  runtime: PipelineRuntime,
  params: FinalizeCallParams,
  scoped: (ServiceBlocked & { deviceId: string }) | undefined,
  keptResult: ReturnType<typeof buildKeptResult>,
  pre: AppendEvent[],
  callAudit: CallAudit,
  isError: boolean,
): Promise<
  | { kind: "done"; wait: WaitingFor | undefined }
  | {
      kind: "continue";
      serviceHosts: ServiceBlocked["hosts"] | undefined;
      notes: readonly string[];
    }
> {
  if (scoped?.loopback === undefined) {
    return { kind: "continue", serviceHosts: scoped?.hosts, notes: [] };
  }
  const {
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
    durationMs,
    hooks,
    hookBase,
  } = params;
  const lb = scoped.loopback;
  const otherHosts = scoped.hosts.filter((h) => serviceHostKey(h.host) !== serviceHostKey(lb.host));
  const handled = await handleLoopbackBlocked(
    runtime,
    ctx,
    call,
    tool,
    input,
    outKey,
    { deviceId: scoped.deviceId, loopback: lb, url: scoped.url, otherHosts },
    attempt,
    keptResult,
    rerun.loopbackRerun === true,
    pre,
    callAudit,
  );
  if (handled.kind === "none") {
    return { kind: "continue", serviceHosts: scoped.hosts, notes: [] };
  }
  if (handled.kind === "wait") {
    firePostExecute(runtime, ctx, hooks, hookBase, isError, handled.content, durationMs);
    return { kind: "done", wait: handled.wait };
  }
  if (handled.kind === "rerun") {
    const wait = await runtime.runCall(
      ctx,
      call,
      resolved,
      attempt + 1,
      resume,
      { ...(carried.review !== undefined && { review: carried.review }) },
      { notes: handled.notes, loopbackRerun: true },
    );
    return { kind: "done", wait };
  }
  return { kind: "continue", serviceHosts: otherHosts, notes: handled.notes };
}

async function handleNetworkReportStep(
  runtime: PipelineRuntime,
  params: FinalizeCallParams,
  prepared: PreparedOutput,
  scoped: (ServiceBlocked & { deviceId: string }) | undefined,
  serviceHosts: ServiceBlocked["hosts"] | undefined,
  loopbackNotes: readonly string[],
  keptResult: ReturnType<typeof buildKeptResult>,
  callAudit: CallAudit,
): Promise<{ kind: "wait"; wait: WaitingFor } | { kind: "content"; content: string }> {
  const { ctx, call, tool, outKey, input, attempt, reviewedRoots, durationMs, hooks, hookBase } =
    params;
  const { rendered, spilled, pre, reported, denialHint } = prepared;
  const commandReport =
    reported !== undefined && reported.blocked.length > 0
      ? { deviceId: reported.deviceId, blocked: reported.blocked }
      : undefined;
  const report = buildServiceNetworkReport(tool, commandReport, scoped, serviceHosts);
  if (report === undefined) {
    return {
      kind: "content",
      content:
        withNetworkNotes(spilled.content, loopbackNotes) + denialHintFor(denialHint, undefined),
    };
  }
  const handled = await runtime.networkBlocked(
    ctx,
    call.id,
    outKey,
    input,
    report,
    pre,
    callAudit,
    loopbackNotes.length === 0
      ? keptResult
      : { ...keptResult, content: withNetworkNotes(keptResult.content, loopbackNotes) },
    reviewedRoots.escalation,
    reviewedRoots.escalationRefusal,
    scoped === undefined
      ? undefined
      : {
          name: tool.source.kind === "plugin" ? tool.source.plugin : tool.key,
          attempt,
          url: scoped.url,
        },
  );
  if (handled.kind === "wait") {
    firePostExecute(runtime, ctx, hooks, hookBase, rendered.isError, handled.content, durationMs);
    return { kind: "wait", wait: handled.wait };
  }
  if (handled.event !== null) pre.push(handled.event);
  return {
    kind: "content",
    content: withNetworkNotes(
      withNetworkNotes(spilled.content, loopbackNotes) +
        denialHintFor(denialHint, handled.addressNote),
      handled.notes,
    ),
  };
}

/**
 * Finalizes an executed tool call: merges carried state, handles unattended fail mode and
 * `input_required`, renders and spills output, processes site-access / loopback / network
 * refusals, writes `tool_result` + audit, surfaces sub-agent connect cards, and fires
 * `tool.postExecute`.
 */
export async function finalizeCallOutcome(
  runtime: PipelineRuntime,
  params: FinalizeCallParams,
): Promise<WaitingFor | undefined> {
  const { ctx, call, tool, outKey, input, resolved, attempt, carried, rerun, authorization } =
    params;
  const merged = withCarried(params.outcome, carried);
  const review = await resolveFinalReview(
    runtime,
    ctx,
    call.id,
    tool.key,
    input,
    params.review,
    merged,
  );
  const unattendedAdjusted = await applyUnattendedFailMode(runtime, ctx, merged);
  const settledInput = await settleInputRequiredOutcome(
    runtime,
    ctx,
    call,
    tool,
    attempt,
    unattendedAdjusted,
  );
  if (settledInput.kind === "wait") return settledInput.wait;
  const outcome = settledInput.outcome;

  const prepared = await renderAndPrepareOutput(runtime, ctx, call, tool, resolved, outcome);
  const { rendered, spilled, loadedTools, media, display, view, card, pre, reported } = prepared;
  const callAudit: CallAudit = {
    durationMs: params.durationMs,
    connectorId: tool.source.kind === "connector" ? tool.source.connectorId : null,
    authorization,
    ...(reported !== undefined &&
      reported.privateAccess.length > 0 && {
        audits: privateAccessAudits(ctx, call.id, reported.deviceId, reported.privateAccess),
      }),
  };
  const keptResult = buildKeptResult(prepared, review);

  const siteStep = await handleSiteAccessStep(runtime, params, outcome, keptResult, pre, callAudit);
  if (siteStep.handled) return siteStep.wait;

  const hasCommandBlocked = reported !== undefined && reported.blocked.length > 0;
  const scoped =
    !hasCommandBlocked && (outcome.kind === "result" || outcome.kind === "error")
      ? await ownDeviceReport(runtime, ctx, outKey, outcome.blocked)
      : undefined;

  const loopbackStep = await handleLoopbackStep(
    runtime,
    params,
    scoped,
    keptResult,
    pre,
    callAudit,
    rendered.isError,
  );
  if (loopbackStep.kind === "done") return loopbackStep.wait;

  const networkStep = await handleNetworkReportStep(
    runtime,
    params,
    prepared,
    scoped,
    loopbackStep.serviceHosts,
    loopbackStep.notes,
    keptResult,
    callAudit,
  );
  if (networkStep.kind === "wait") return networkStep.wait;
  // A re-run after a granted loopback port: its note after the result.
  const content = withNetworkNotes(networkStep.content, rerun.notes ?? []);

  await writeToolResult(
    runtime,
    ctx,
    call.id,
    outKey,
    {
      content,
      isError: rendered.isError,
      ...(spilled.outputId !== undefined && { outputId: spilled.outputId }),
      ...(rendered.contentTypes.length > 0 && { contentTypes: rendered.contentTypes }),
      ...(loadedTools.length > 0 && { loadedTools }),
      ...(media !== undefined && { media }),
      ...(display !== undefined && { display }),
      ...(view !== undefined && {
        view: viewForContent(view, rendered.text, content, spilled.outputId),
      }),
      ...(card !== undefined && { card }),
      ...(review !== undefined && { review }),
    },
    pre,
    callAudit,
  );
  if (outcome.kind === "connection_required" && ctx.parent !== undefined) {
    await surfaceConnectInRoot(runtime.deps, ctx, ctx.parent, call.id, tool.key).catch(
      (err: unknown) =>
        runtime.deps.log.warn(
          "cannot surface a sub-agent's connect card in its root conversation",
          {
            runId: ctx.runId,
            err,
          },
        ),
    );
  }
  firePostExecute(
    runtime,
    ctx,
    params.hooks,
    params.hookBase,
    rendered.isError,
    content,
    params.durationMs,
  );
  return undefined;
}
