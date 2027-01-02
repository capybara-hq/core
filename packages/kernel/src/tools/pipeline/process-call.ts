import {
  allowsDispatch,
  isAutomationDispatch,
  onlyRevokes,
} from "../../automations/computer-policy.js";
import { unattendedRunOf } from "../../automations/unattended.js";
import type { AppendEvent } from "../../conversations/event-log.js";
import type { ConversationEvent } from "../../conversations/events.js";
import { COMPUTER_UNAVAILABLE, deviceRoot } from "../../devices/conversation-policy.js";
import { requiresComputer } from "../../platform/availability.js";
import { UNKNOWN_RESULT_TEXT } from "../../runtime/context/pairing.js";
import type { WaitingFor } from "../../runtime/loop.js";
import { assistantIdemKey } from "../../runtime/model-call.js";
import { RunExecution } from "../../runtime/run-execution.js";
import type { LoopbackGrantRow } from "../../sandbox/loopback-grants.js";
import { skillLoadOfferedIn } from "../../skills/catalog.js";
import type { ApprovalRecord } from "../approvals.service.js";
import { SANDBOX_TOOL_NAMES } from "../builtin-names.js";
import { hereTarget } from "../builtins/automations/targets.js";
import { loopbackGrantedNote } from "../loopback-asks.js";
import { settledNetworkNotes, withNetworkNotes } from "../network-asks.js";
import type { QuestionRecord } from "../questions.service.js";
import {
  approvalAuthorization,
  approvalHours,
  approvalWait,
  approvedSiteAsk,
  asksPerAttempt,
  carriedOf,
  historicalPublicRetryAfter,
  idem,
  inputWait,
  loopbackAskRerunAfter,
  personAllowRecord,
  rerunPoints,
  serviceRerunAfter,
} from "./helpers.js";
import { loopbackGrantOf, readyLoopbackRerunOf } from "./loopback-blocked.js";
import { INPUT_CANCELLED_TEXT, RUN_STOPPED_TEXT, skippedResult } from "./messages.js";
import { deviceCodeEvent, keptExtras, validLoginCode, writeToolResult } from "./presentation.js";
import { recoverBash } from "./recovery.js";
import { siteRerunOf } from "./site-access.js";
import type {
  CallRerunOptions,
  PipelineRuntime,
  Resolved,
  SiteRerun,
  ToolCall,
  ToolResume,
  ToolStepContext,
  ToolStepOutcome,
} from "./types.js";

type ProcessCallRuntime = Pick<
  PipelineRuntime,
  "deps" | "config" | "sandboxes" | "loopbackGrants" | "writeResultIn" | "runCall"
>;

function buildResumeFromLast(last: QuestionRecord | undefined): ToolResume | undefined {
  if (!last) return undefined;
  let outcome: ToolResume["outcome"];
  if (last.status === "answered") outcome = "answered";
  else if (last.status === "woken") outcome = "woken";
  else outcome = "expired";
  return {
    state: last.state,
    answer: last.status === "answered" ? last.answer : null,
    outcome,
  };
}

function computeNextAttempt(
  rounds: readonly QuestionRecord[],
  reruns: ReadonlySet<number>,
): number {
  let attempt = rounds.length + 1;
  // Each time the call ran again (after a network ask, browser use spec §7.1, or a loopback
  // grant or ask) took one attempt more: input rounds asked after a re-run come after it, so
  // every re-run point the count has passed adds one, in order.
  if (rounds.length > 0) {
    for (const p of [...reruns].sort((a, b) => a - b)) {
      if (attempt > p) attempt += 1;
    }
  }
  // A worker may have asked for input during a retry that is no longer permitted.
  // Only resumable rounds remain here. The recorded attempt sets the lower bound,
  // independent of whether an answer, a watcher or expiry settled the question.
  const last = rounds.at(-1);
  if (last) attempt = Math.max(attempt, last.attempt + 1);
  return attempt;
}

function doesAttemptRerun(
  askedHere: boolean,
  ask: ApprovalRecord | null,
  grant: LoopbackGrantRow | null,
  siteRerunHere: boolean,
  attempt: number,
): boolean {
  if (!askedHere) return true;
  if (ask?.detail?.kind === "service") return serviceRerunAfter(ask) !== null;
  return loopbackAskRerunAfter(ask) !== null || siteRerunHere || grant?.attempt === attempt;
}

function buildRerunOptions(
  siteRerunHere: boolean,
  site: SiteRerun | null,
  askedHere: boolean,
  ask: ApprovalRecord | null,
  notes: readonly string[],
): CallRerunOptions {
  if (siteRerunHere && site !== null) return { site };
  const loopback = !askedHere || ask?.detail?.kind === "loopback";
  if (loopback) return { notes, loopbackRerun: true };
  return {};
}

async function handleSettledAttempt(
  runtime: ProcessCallRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  resolve: () => Promise<Resolved>,
  rounds: readonly QuestionRecord[],
  attempt: number,
  resume: ToolResume | undefined,
  ask: ApprovalRecord | null,
  grant: LoopbackGrantRow | null,
  readyRerun: number | null,
  site: SiteRerun | null,
): Promise<
  | { kind: "done"; wait: WaitingFor | undefined }
  | { kind: "lost"; started: Extract<ConversationEvent, { type: "tool_call_started" }> }
  | { kind: "none" }
> {
  const askedHere =
    ask !== null &&
    (!asksPerAttempt(ask) ||
      (ask.detail as { attempt?: number } | null | undefined)?.attempt === attempt);
  const grantedHere = !askedHere && grant !== null && grant.attempt === attempt;
  const readyRerunHere = !askedHere && !grantedHere && readyRerun === attempt;
  const siteRerunHere = site !== null && site.attempt === attempt;
  if (!askedHere && !grantedHere && !readyRerunHere && !siteRerunHere) return { kind: "none" };

  let notes: string[] | null;
  if (askedHere && ask !== null) {
    notes = settledNetworkNotes(ask, approvalHours(ask));
  } else if (grantedHere && grant !== null) {
    notes = [loopbackGrantedNote(grant.port)];
  } else {
    notes = [];
  }
  if (notes === null) return { kind: "done", wait: approvalWait(ask as ApprovalRecord) };

  const rerunsHere = doesAttemptRerun(askedHere, ask, grant, siteRerunHere, attempt);
  if (askedHere && ask !== null && !rerunsHere) {
    const kept = ask.detail?.result;
    // The device code the command printed is carried in the kept result: write its display-only
    // event here too (a crash before the ask's first write, or an older kept result).
    const keptCode = validLoginCode(kept?.loginCode);
    const pre: AppendEvent[] =
      keptCode !== undefined &&
      !(await runtime.deps.eventLog.deviceCodeShown(ctx.conversationId, keptCode.code))
        ? [deviceCodeEvent(ctx.runId, ctx.step, call.id, keptCode)]
        : [];
    await writeToolResult(
      runtime,
      ctx,
      call.id,
      call.name,
      {
        ...keptExtras(kept),
        content: withNetworkNotes(kept?.content ?? UNKNOWN_RESULT_TEXT, notes),
        isError: kept?.isError ?? true,
        ...(kept?.review !== undefined && { review: kept.review }),
      },
      pre,
    );
    return { kind: "done", wait: undefined };
  }
  const rerun = await runtime.deps.eventLog.findByIdem(
    ctx.conversationId,
    idem.started(ctx.runId, call.id, attempt + 1),
  );
  if (rerun?.type !== "tool_call_started") {
    // The asked hosts are settled: only an earlier round's launch review is carried; a granted
    // loopback port's note goes with the re-run's result.
    const { review: carriedReview } = carriedOf(rounds);
    const wait = await runtime.runCall(
      ctx,
      call,
      await resolve(),
      attempt + 1,
      resume,
      { ...(carriedReview !== undefined && { review: carriedReview }) },
      buildRerunOptions(siteRerunHere, site, askedHere, ask, notes),
    );
    return { kind: "done", wait };
  }
  // The re-run started and its result was lost: the result is unknown, handled below.
  return { kind: "lost", started: rerun };
}

async function writeInterruptedStartedResult(
  runtime: ProcessCallRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  started: Extract<ConversationEvent, { type: "tool_call_started" }>,
  resolve: () => Promise<Resolved>,
): Promise<void> {
  // Actually started executing: still audit `tool.called` (unknown duration), crediting only an
  // approval that matched the executed spec hash (or an approved command ask).
  const key = started.payload.toolKey;
  const approval = await runtime.deps.approvals.forCall(ctx.runId, call.id);
  const approved =
    approval?.status === "approved" && approval.specHash === started.payload.specHash
      ? approval
      : null;
  // A command that ran under the person's `command` approval: its review record and
  // authorization survive the lost result too (the ask is the whole truth on a resume).
  const commandAsk = await runtime.deps.approvals.commandForCall(ctx.runId, call.id);
  const command = commandAsk?.status === "approved" ? commandAsk : null;
  let authorization: ReturnType<typeof approvalAuthorization> | null = null;
  if (approved !== null) authorization = approvalAuthorization(approved);
  else if (command !== null) authorization = approvalAuthorization(command);

  const recovered = key === "Bash" ? await recoverBash(runtime, ctx, call) : undefined;
  const source =
    approved || recovered ? null : (await resolve()).tools.find((t) => t.key === key)?.source;
  let connectorId: string | null = null;
  if (approved) connectorId = approved.connectorId;
  else if (source?.kind === "connector") connectorId = source.connectorId;

  await writeToolResult(
    runtime,
    ctx,
    call.id,
    key,
    {
      ...(recovered ?? { content: UNKNOWN_RESULT_TEXT, isError: true }),
      ...(command !== null && { review: personAllowRecord(command) }),
    },
    [],
    {
      durationMs: null,
      connectorId,
      ...(authorization !== null && { authorization }),
    },
  );
}

async function deniedDeviceCall(runtime: ProcessCallRuntime, ctx: ToolStepContext, call: ToolCall) {
  const input = call.input as { action?: unknown; operation?: unknown; params?: unknown } | null;
  const operation =
    call.name === "Platform" && input?.action === "call" && typeof input.operation === "string"
      ? input.operation
      : "";
  const builtin = call.name === "AutomationCreate" || call.name === "AutomationUpdate";
  const dispatch = builtin || isAutomationDispatch(operation);
  if (
    !dispatch &&
    !requiresComputer(operation) &&
    !SANDBOX_TOOL_NAMES.some((name) => name === call.name)
  )
    return false;
  const root = await deviceRoot(runtime.deps.db, ctx.orgId, ctx.conversationId);
  if (!root) return true;
  if (root.device_policy !== "none") return false;
  if (builtin) {
    const body = call.input as Record<string, unknown> | undefined;
    if (!body) return true;
    const create = call.name === "AutomationCreate";
    const target =
      body.mode === "here"
        ? await hereTarget(runtime.deps.db, ctx.orgId, ctx.accountId, ctx.conversationId)
        : {};
    const params = {
      ...body,
      ...target,
      automationId: body.id,
      ...(create && { agentId: ctx.agentId }),
    };
    if (!create && (await onlyRevokes(runtime.deps.db, ctx.orgId, ctx.accountId, body)))
      return false;
    return !(await allowsDispatch(
      runtime.deps.db,
      ctx.orgId,
      ctx.accountId,
      create ? "automations.create" : "automations.update",
      params,
    ));
  }
  return (
    !dispatch ||
    !(await allowsDispatch(runtime.deps.db, ctx.orgId, ctx.accountId, operation, input?.params))
  );
}

/**
 * Processes one tool call that has no recorded `tool_result` yet. Checks prior input rounds
 * first: pending -> keep waiting; skipped / cancelled -> write fixed result; otherwise resumes
 * with `attempt = rounds + 1` (adjusted for rerun attempts) and `ctx.resume`. If this attempt
 * already has a `tool_call_started` without a result, either settles its pending ask / rerun or
 * records unknown/recovered outcome (spec 4.3).
 */
export async function processCall(
  runtime: ProcessCallRuntime,
  ctx: ToolStepContext,
  call: ToolCall,
  resolve: () => Promise<Resolved>,
): Promise<WaitingFor | undefined> {
  if (call.name.startsWith("plugin__memory__")) {
    const root = await deviceRoot(runtime.deps.db, ctx.orgId, ctx.conversationId);
    if (!root || root.is_direct) {
      await writeToolResult(runtime, ctx, call.id, call.name, {
        isError: true,
        content: "Memory is unavailable in this conversation. Use only the current conversation.",
      });
      return;
    }
  }
  if (await deniedDeviceCall(runtime, ctx, call)) {
    await writeToolResult(runtime, ctx, call.id, call.name, {
      isError: true,
      content: COMPUTER_UNAVAILABLE["policy-none"],
      deviceRefusal: { reason: "device_policy_none", action: "start_new_chat_with_device" },
    });
    return;
  }
  const rounds = await runtime.deps.questions.forCall(ctx.runId, call.id);
  const last = rounds.at(-1);
  if (last?.status === "pending") return inputWait(last);
  // Skipped by the starter's message: the kernel writes the result; the tool is not called again
  // (spec D6: an extension would only see `answer: null`, an MCP call would be re-sent).
  if (last?.status === "skipped") {
    await writeToolResult(
      runtime,
      ctx,
      call.id,
      last.toolKey,
      skippedResult(last.toolKey, last.watch === true),
    );
    return undefined;
  }
  // A cancelled round is cancelled only by its run's stop, which writes the stopped result
  // itself: it never resumes (browser long waits spec §5.1, R24).
  if (last?.status === "cancelled") {
    runtime.deps.log.error("a cancelled input round reached a resume; writing the stopped result", {
      runId: ctx.runId,
      callId: call.id,
      questionId: last.id,
    });
    await writeToolResult(runtime, ctx, call.id, last.toolKey, {
      content: INPUT_CANCELLED_TEXT,
      isError: true,
    });
    return undefined;
  }
  // The call's network ask (one per call) and its live loopback port grant.
  const ask = await runtime.deps.approvals.networkForCall(ctx.runId, call.id);
  const grant = await loopbackGrantOf(runtime, ctx.runId, call.id);
  const readyRerun = await readyLoopbackRerunOf(runtime, ctx.conversationId, ctx.runId, call.id);
  const site = approvedSiteAsk(ask) ?? (await siteRerunOf(runtime, ctx, call.id));
  const reruns = rerunPoints(ask, grant, readyRerun, site);
  let attempt = computeNextAttempt(rounds, reruns);
  const resume = buildResumeFromLast(last);

  let started = await runtime.deps.eventLog.findByIdem(
    ctx.conversationId,
    idem.started(ctx.runId, call.id, attempt),
  );
  // A call that ran again (after a loopback grant or an approved ask) is looked at in its latest
  // attempt: a re-run that asked a network ask of its own resumes from that ask.
  const historicalRetry = historicalPublicRetryAfter(ask);
  while (
    started?.type === "tool_call_started" &&
    (reruns.has(attempt) || historicalRetry === attempt)
  ) {
    const next = await runtime.deps.eventLog.findByIdem(
      ctx.conversationId,
      idem.started(ctx.runId, call.id, attempt + 1),
    );
    if (next?.type !== "tool_call_started") break;
    attempt += 1;
    started = next;
  }
  if (started?.type === "tool_call_started") {
    const settled = await handleSettledAttempt(
      runtime,
      ctx,
      call,
      resolve,
      rounds,
      attempt,
      resume,
      ask,
      grant,
      readyRerun,
      site,
    );
    if (settled.kind === "done") return settled.wait;
    if (settled.kind === "lost") started = settled.started;
    await writeInterruptedStartedResult(runtime, ctx, call, started, resolve);
    return undefined;
  }
  if (ctx.signal.aborted) {
    await writeToolResult(runtime, ctx, call.id, call.name, {
      content: RUN_STOPPED_TEXT,
      isError: true,
    });
    return undefined;
  }
  return runtime.runCall(ctx, call, await resolve(), attempt, resume, carriedOf(rounds));
}

/**
 * Tools node step driver: processes every `tool_call` in this step's assistant message in order,
 * skipping calls that already have a `tool_result` and suspending on the first wait.
 */
export async function runPipelineStep(
  runtime: ProcessCallRuntime,
  given: ToolStepContext,
): Promise<ToolStepOutcome> {
  await RunExecution.assertClaim();
  let ctx = given;
  const { eventLog } = runtime.deps;
  const msg = await eventLog.findByIdem(ctx.conversationId, assistantIdemKey(ctx.runId, ctx.step));
  if (msg?.type !== "assistant_message") return { kind: "done" };
  const calls = msg.payload.content.flatMap((b) =>
    b.type === "tool_call" ? [{ id: b.id, name: b.name, input: b.input }] : [],
  );
  // Scheduled tasks spec §7: read live for each step (a person's message absorbed since makes
  // the rest of the run attended).
  if (calls.length > 0 && ctx.unattended === undefined) {
    ctx = {
      ...ctx,
      unattended: await unattendedRunOf(runtime.deps.db, runtime.config, ctx.orgId, ctx.runId),
    };
  }
  let resolved: Resolved | undefined;
  const resolve = async (): Promise<Resolved> => {
    // Resolve tools live per step (connector / extension status may change after model call).
    if (!resolved) {
      const skillLoad = await skillLoadOfferedIn(
        runtime.deps.db,
        runtime.deps.eventLog,
        ctx.conversationId,
      );
      resolved = await runtime.deps.registry.forAgent(ctx.orgId, {
        disabledTools: ctx.agent.disabledTools,
        subagentTools: ctx.agent.subagentTools,
        skillLoad,
        subagents: ctx.agent.subagents,
        child: ctx.parent !== undefined,
        forkChild: ctx.parent?.forSkill === true,
        sandboxConversationId: ctx.conversationId,
        replay: ctx.conversationKind === "eval",
        source: ctx.source,
      });
    }
    return resolved;
  };
  for (const call of calls) {
    if (await eventLog.findByIdem(ctx.conversationId, idem.result(ctx.runId, call.id))) continue;
    const waitingFor = await processCall(runtime, ctx, call, resolve);
    if (waitingFor) return { kind: "suspended", waitingFor };
  }
  return { kind: "done" };
}
