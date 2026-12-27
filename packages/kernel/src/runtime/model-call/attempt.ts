import type { ModelInfo, ModelRequest } from "@capybara-hq/plugin-sdk";
import type { ModelRef } from "../../agents/definition.js";
import type { ConversationEvent } from "../../conversations/events.js";
import type { CompactionSettings } from "../compaction-settings.service.js";
import type { ModelCallMeta } from "../context/build.js";
import { selectCacheTtl } from "../context/cache-ttl.js";
import {
  applyFit,
  estimateAfterFit,
  type FitPlan,
  planFit,
  planningBounds,
  planReactiveTrim,
  planSqueezedFit,
  sentOutputCap,
} from "../context/fit.js";
import { TOOLS_UNSUPPORTED_REMINDER } from "../context/reminders.js";
import { fireObserve, recordHookDenial } from "../hook-calls.js";
import { type BoundProvider, ModelRequestDenied, prepareModelStream } from "../providers.js";
import { maybeCompact } from "./compaction.js";
import { appendLocal, budgetUsedUpAfterCompaction, permissionContextBoundary } from "./events.js";
import { attemptParams, buildRequest, loadMedia, mediaLimits } from "./request.js";
import { baseWatcher, consumeModelStream } from "./stream.js";
import {
  BudgetUsedUp,
  contextTooLargeText,
  type Failure,
  idem,
  type ModelHookScope,
  type ModelStepDeps,
  type ModelStepInput,
  modelDeniedText,
  NoReactiveTrim,
  RunError,
  type Runtime,
  StepAborted,
  type StepTools,
  type StreamOutcome,
  type WrapUpReason,
} from "./types.js";

export interface LadderRung {
  ref: ModelRef;
  fallback: boolean;
}

export interface LadderState {
  evs: ConversationEvent[];
  last: Failure | undefined;
  /** The agent's model did not resolve (`agent.model_unavailable`): only the fallback is left. */
  mainUnavailable: boolean;
  /** A reactive overflow used up this step's fix-ups: only the fallback (a different window) is left. */
  skipToFallback: boolean;
  attempt: number;
}

/** Reactive `model.context_overflow` fix-up state, at most one of each per rung (spec §4.4). */
export interface RungFixupState {
  mediaFixup: boolean;
  compactFixup: boolean;
  trimFixup: boolean;
  /** Force a compaction call before this rung's next attempt. */
  forceCompact: boolean;
  /** Apply the progressive reactive trim to this rung's next attempt. */
  trimPending: boolean;
  /** This attempt is a same-rung overflow fix-up (no same-model retry delay). */
  sameRung: boolean;
}

export interface AttemptTracking {
  /** Whether this attempt resolved its model (a failure before it is a resolve failure). */
  resolved: boolean;
  /** When the request went out (`model.response` fires only for sent requests). */
  sentAt: number | undefined;
  /** Attachments whose bytes the last sent request carried (a provider rejection excludes them). */
  sentMedia: string[];
}

export interface PreparedAttemptRequest {
  sentRequest: ModelRequest;
  meta: ModelCallMeta;
  maxOutputTokens: number;
  droppedParams: string[];
  planned: FitPlan | null;
  sentEstimate: number;
  sentMedia: string[];
}

export async function runForcedRungCompaction(
  deps: ModelStepDeps,
  input: ModelStepInput,
  state: LadderState,
  runtime: Runtime,
  compaction: CompactionSettings,
  tools: StepTools,
  rung: LadderRung,
  wrapUpReason: WrapUpReason | null,
): Promise<boolean> {
  // the rung's model, not the agent's: a fallback may have a smaller window (spec §4.4)
  const before = state.evs;
  state.evs = await maybeCompact(deps, input, state.evs, runtime, compaction, tools, {
    force: true,
    ref: rung.ref,
    fallback: rung.fallback,
    transcriptOnly: true,
  });
  if (state.evs === before) return false;
  if (await budgetUsedUpAfterCompaction(deps, input, wrapUpReason)) {
    throw new BudgetUsedUp();
  }
  return true;
}

export async function appendAttemptReminders(
  deps: ModelStepDeps,
  input: ModelStepInput,
  evs: ConversationEvent[],
  tools: StepTools,
  info: ModelInfo,
  turnReminder: string | null,
): Promise<ConversationEvent[]> {
  const { conversationId, runId, step } = input;
  let next = evs;
  if (tools.list.length > 0 && !info.capabilities.tools) {
    next = await appendLocal(deps.eventLog, conversationId, next, {
      type: "reminder",
      runId,
      idemKey: idem.toolsUnsupported(runId, step),
      payload: { step, text: TOOLS_UNSUPPORTED_REMINDER },
    });
  }
  if (turnReminder !== null) {
    next = await appendLocal(deps.eventLog, conversationId, next, {
      type: "reminder",
      runId,
      idemKey: idem.reminder(runId, step),
      payload: { step, text: turnReminder },
    });
  }
  return next;
}

export async function prepareFittedRequest(args: {
  deps: ModelStepDeps;
  input: ModelStepInput;
  state: LadderState;
  rung: LadderRung;
  info: ModelInfo;
  runtime: Runtime;
  compaction: CompactionSettings;
  longTtl: boolean;
  tools: StepTools;
  wrapUpReason: WrapUpReason | null;
  fixup: RungFixupState;
  trimForAttempt: boolean;
}): Promise<PreparedAttemptRequest> {
  const {
    deps,
    input,
    state,
    rung,
    info,
    runtime,
    compaction,
    longTtl,
    tools,
    wrapUpReason,
    fixup,
    trimForAttempt,
  } = args;
  const wrapUp = wrapUpReason !== null;
  const params = attemptParams(input.agent, info, rung.fallback);

  // the hard fit guard (context compaction spec §4.3): the target is `W - O_p - R_p` (the
  // planning bounds, §4.1), a request over it is trimmed deterministically, and only then is
  // the cap clamped from the input actually sent, keeping the reserve (`clamp(O, 1, W - input
  // - R_p)`). The plan is recorded and replayed byte-for-byte. The last resorts, in order
  // (§4.3 point 5): one forced compaction with this rung's model, the squeezed fit, then
  // `run.context_too_large` before any call.
  const fit = async () => {
    // the permission context boundary of this construction (spec B2): record (or feed) the
    // context, then build from the complete log read once after it; absent, `state.evs` stays
    const refreshed = await permissionContextBoundary(deps, input, state.attempt);
    if (refreshed !== undefined) state.evs = refreshed;
    const limits = mediaLimits(deps);
    await loadMedia(deps, limits, input, state.evs, info, tools);
    const built = buildRequest(
      limits,
      state.evs,
      input,
      info,
      params.value,
      runtime,
      tools,
      wrapUp,
      // the rung's own model decides the tier (a fallback may offer none)
      selectCacheTtl(info.cache, longTtl),
    );
    const { request, estimate } = built;
    const fitInput = {
      events: state.evs,
      request,
      model: info,
      maxOutputTokens: request.maxOutputTokens,
      reserveTokens: compaction.reserveTokens,
      estimate,
    };
    const { target } = planningBounds(
      info.contextWindow,
      request.maxOutputTokens,
      compaction.reserveTokens,
    );
    const planned = trimForAttempt ? planReactiveTrim(fitInput) : planFit(fitInput);
    const reached = planned === null || estimateAfterFit(request, estimate, planned) <= target;
    return { ...built, fitInput, target, planned, reached };
  };

  let fitted = await fit();
  // the reactive trim reaches none of its targets (or there is nothing to trim): no retry,
  // the overflow surfaces (spec §4.3 point 6)
  if (trimForAttempt && fitted.planned === null) throw new NoReactiveTrim();
  if (!trimForAttempt && !fitted.reached && !fixup.compactFixup) {
    // the strict plan cannot reach the target (a fallback rung with a smaller window, a huge
    // latest turn): compact once with this rung's model (a fallback's window may be smaller,
    // spec §4.4), rebuild and plan again within this attempt. It is the rung's compaction
    // fix-up, so a later context_overflow on this rung goes to the trim.
    fixup.compactFixup = true;
    const compacted = await runForcedRungCompaction(
      deps,
      input,
      state,
      runtime,
      compaction,
      tools,
      rung,
      wrapUpReason,
    );
    if (compacted) fitted = await fit();
  }
  const { request, meta, estimate, fitInput } = fitted;
  /** `O`: the configured cap (min of the agent's and the model's), before the clamp. */
  const output = request.maxOutputTokens;
  let target = fitted.target;
  let planned = fitted.planned;
  if (!trimForAttempt && !fitted.reached) {
    // still out of reach: plan against `W - 1 - R_p` (the output takes what is left, the
    // reserve stays); the cap sent is clamped after it like any other
    ({ plan: planned, target } = planSqueezedFit(fitInput));
  }
  let sentEstimate = estimate;
  if (planned !== null) {
    const after = estimateAfterFit(request, estimate, planned);
    // a reactive trim plan reached its target; the ordinary guard stays strict and fails
    // before any provider call
    if (!trimForAttempt && after > target) {
      throw new RunError("run.context_too_large", contextTooLargeText(info, target, after));
    }
    sentEstimate = after;
  }
  // O' = clamp(O, 1, W - inputAfterFit - R_p): recorded as the request's maxOutputTokens
  request.maxOutputTokens = sentOutputCap(
    info.contextWindow,
    output,
    sentEstimate,
    compaction.reserveTokens,
  );
  const sentRequest = planned === null ? request : applyFit(request, planned);
  const sentMedia = (meta.media ?? []).flatMap((m) =>
    m.outcome === "bytes" ? [m.attachmentId] : [],
  );
  return {
    sentRequest,
    meta,
    maxOutputTokens: request.maxOutputTokens,
    droppedParams: params.dropped,
    planned,
    sentEstimate,
    sentMedia,
  };
}

export async function openAttemptStream(
  deps: ModelStepDeps,
  input: ModelStepInput,
  provider: BoundProvider,
  sentRequest: ModelRequest,
  rung: LadderRung,
  scope: ModelHookScope,
  attempt: number,
): Promise<Awaited<ReturnType<typeof prepareModelStream>>> {
  const { conversationId, runId, step, signal } = input;
  try {
    return await prepareModelStream(
      provider,
      sentRequest,
      {
        ...rung.ref,
        orgId: input.orgId,
        purpose: input.conversationKind === "eval" ? "eval" : "step",
        budgetSite: { conversationId, runId },
        scope,
        step,
        attempt,
        hooks: deps.modelRequestHooks ?? deps.hooks,
      },
      signal,
      deps.log,
    );
  } catch (err) {
    if (signal.aborted) throw new StepAborted();
    if (!(err instanceof ModelRequestDenied)) throw err;
    const { verdict } = err;
    await recordHookDenial(
      deps,
      {
        orgId: input.orgId,
        conversationId,
        runId,
        ...(input.accountId !== undefined && { accountId: input.accountId }),
        ...(input.agentId !== undefined && { agentId: input.agentId }),
        idemKey: idem.hookDenied(runId, step, attempt),
      },
      "model.request",
      verdict,
      { step, attempt, ...(input.conversationKind === "eval" && { purpose: "eval" }) },
    );
    throw new RunError("run.hook_denied", modelDeniedText(verdict.plugin, verdict.reason));
  }
}

export async function recordAndStreamAttempt(args: {
  deps: ModelStepDeps;
  input: ModelStepInput;
  tools: StepTools;
  runtime: Runtime;
  info: ModelInfo;
  rung: LadderRung;
  attempt: number;
  scope: ModelHookScope;
  prepared: PreparedAttemptRequest;
  stream: Awaited<ReturnType<typeof prepareModelStream>>;
  streamed: { text: string };
  tracking: AttemptTracking;
}): Promise<StreamOutcome> {
  const {
    deps,
    input,
    tools,
    runtime,
    info,
    rung,
    attempt,
    scope,
    prepared,
    stream,
    streamed,
    tracking,
  } = args;
  const { conversationId, runId, step, signal, sink } = input;
  const { sentRequest, meta, maxOutputTokens, droppedParams, planned, sentEstimate } = prepared;
  // Store tool definitions (including catalog entries) by specHash in tool_specs in the same
  // transaction as model_call so the request can be reconstructed from the log + tool_specs.
  const sent = new Set([...meta.tools, ...(meta.catalog ?? [])].map((t) => t.specHash));
  const written = await deps.stepLog.appendWithSpecs(
    conversationId,
    tools.list.filter((x) => sent.has(x.specHash)),
    [
      {
        type: "model_call",
        runId,
        idemKey: idem.modelCall(runId, step, attempt),
        payload: {
          step,
          attempt,
          provider: rung.ref.provider,
          model: rung.ref.model,
          fallback: rung.fallback,
          request: {
            ...meta,
            maxOutputTokens,
            ...(droppedParams.length > 0 && { droppedParams }),
            ...(planned !== null && { fit: planned }),
            // the request actually sent (post-fit): calibration and the trigger read this value
            estimatedInputTokens: sentEstimate,
          },
        },
      },
    ],
  );
  await deps.eventLog.notify(conversationId, Math.max(...written.map((e) => e.seq)));
  const sentAt = Date.now();
  tracking.sentAt = sentAt;
  // this attempt's pending base reads end with its stream (a reset, the end, an abort)
  const baseStop = new AbortController();
  const bases = baseWatcher(deps, input, tools, baseStop.signal, rung.ref);
  let outcome: StreamOutcome;
  try {
    outcome = await consumeModelStream(
      stream,
      sentRequest.model,
      info.streamIdleTimeoutMs ?? runtime.streamIdleMs,
      signal,
      (ev) => {
        if (ev.type === "text_delta") {
          streamed.text += ev.text;
          sink({ kind: "text", runId, step, text: ev.text });
        } else if (ev.type === "thinking_delta") {
          sink({ kind: "thinking", runId, step, text: ev.text });
        } else if (ev.type === "tool_call_start") {
          sink({ kind: "tool_start", runId, step, callId: ev.id, name: ev.name });
          bases?.onStart(ev.id, ev.name);
        } else {
          sink({ kind: "tool_input", runId, step, callId: ev.id, text: ev.input });
          bases?.onInput(ev.id, ev.input);
        }
      },
      deps.log,
    );
  } finally {
    // the attempt's base reads end with it: aborted, then waited for (the abort reaches
    // the lease and provider waits, so this is short), at most WRITE_BASE_SETTLE_MS
    baseStop.abort();
    await bases?.settle();
  }
  // the draft's last write, before the assistant_message is logged
  sink({ kind: "stream_end", runId, step });
  if (scope && deps.hooks) {
    fireObserve(
      deps.hooks,
      "model.response",
      {
        ...scope,
        purpose: "step",
        step,
        attempt,
        provider: rung.ref.provider,
        model: rung.ref.model,
        outcome: "ok",
        content: outcome.content,
        stopReason: outcome.stopReason,
        usage: outcome.usage,
        latencyMs: Date.now() - sentAt,
      },
      signal,
      deps.log,
    );
  }
  return outcome;
}
