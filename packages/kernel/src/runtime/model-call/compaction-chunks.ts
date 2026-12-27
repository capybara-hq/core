import type { ModelRequest, ModelUsage, ParamValue } from "@capybara-hq/plugin-sdk";
import { ModelBudgetRefused } from "../../models/budget-admission.js";
import type { CompactionProgress } from "../compaction-progress.js";
import type { CompactionSettings } from "../compaction-settings.service.js";
import {
  acceptSummary,
  buildCompactionRequest,
  chunkTranscript,
  compactionChunkSize,
  compactionInputBudget,
  compactionRequestOverhead,
  extractSummary,
  MIN_COMPACTION_CHUNK_TOKENS,
  nextTranscriptChunk,
} from "../context/compaction.js";
import { fireObserve, type HookDenial } from "../hook-calls.js";
import { ModelRequestDenied, prepareModelStream } from "../providers.js";
import { classify } from "./classify.js";
import type { InContextSummary, PreparedCompaction } from "./compaction-prepare.js";
import { textTokens } from "./request.js";
import { consumeModelStream } from "./stream.js";
import {
  type ModelHookScope,
  type ModelStepDeps,
  type ModelStepInput,
  type Runtime,
  StepAborted,
  type StreamOutcome,
} from "./types.js";

export interface CompactionUsageEntry {
  chunk: number | undefined;
  retry: boolean;
  usage: ModelUsage;
}

export type CompactionHookBase = NonNullable<ModelHookScope> & {
  purpose: "compaction";
  step: number;
  attempt: number;
  provider: string;
  model: string;
};

export interface CompactionExecContext {
  deps: ModelStepDeps;
  input: ModelStepInput;
  runtime: Runtime;
  prepared: PreparedCompaction;
  ic: InContextSummary | null;
  scope: ModelHookScope;
  hookBase: CompactionHookBase | null;
  startedAt: number;
  chunked: boolean;
  progressOf: (progress: CompactionProgress) => void;
}

export interface ChunkRunOutcome {
  failure: string | null;
  budgetRefusal: ModelBudgetRefused | undefined;
  failedChunk: number | null;
  denial: { verdict: HookDenial; chunk: number } | null;
  summary: string;
  multiChunk: boolean;
  attempted: number;
  usages: CompactionUsageEntry[];
}

type ChunkAttemptResult =
  | { kind: "ok"; summary: string }
  | { kind: "retry" }
  | { kind: "failed"; failure: string; failedChunk: number | null }
  | { kind: "denied"; verdict: HookDenial; chunk: number }
  | { kind: "budget_refused"; error: ModelBudgetRefused };

type OpenStreamResult =
  | { kind: "stream"; stream: Awaited<ReturnType<typeof prepareModelStream>> }
  | { kind: "denied"; verdict: HookDenial; chunk: number }
  | { kind: "budget_refused"; error: ModelBudgetRefused };

function compactionChunkRequest(
  ic: InContextSummary | null,
  retry: boolean,
  callInput: string,
  modelId: string,
  summaryCap: number,
  params: Record<string, ParamValue>,
): ModelRequest {
  if (ic !== null) return retry ? ic.retryRequest : ic.request;
  return buildCompactionRequest(callInput, modelId, summaryCap, { retry, params });
}

async function openCompactionStream(
  ctx: CompactionExecContext,
  request: ModelRequest,
  chunkNo: number,
  retry: boolean,
): Promise<OpenStreamResult> {
  const { deps, input, prepared, scope } = ctx;
  const { runId, step, signal, conversationId } = input;
  const { provider, ref } = prepared.summarizer;
  try {
    const stream = await prepareModelStream(
      provider,
      request,
      {
        ...ref,
        orgId: input.orgId,
        purpose: input.conversationKind === "eval" ? "eval" : "compaction",
        budgetSite: { conversationId, runId },
        scope,
        step,
        attempt: retry ? 2 : 1,
        hooks: deps.modelRequestHooks ?? deps.hooks,
      },
      signal,
      deps.log,
    );
    return { kind: "stream", stream };
  } catch (err) {
    if (signal.aborted) {
      deps.compactionProgress?.clear(runId);
      throw new StepAborted();
    }
    if (err instanceof ModelBudgetRefused) return { kind: "budget_refused", error: err };
    if (!(err instanceof ModelRequestDenied)) throw err;
    return { kind: "denied", verdict: err.verdict, chunk: chunkNo };
  }
}

function observeCompactionResponse(
  ctx: CompactionExecContext,
  retry: boolean,
  sentAt: number,
  result: { ok: true; out: StreamOutcome } | { ok: false; err: unknown },
): void {
  const { deps, input, hookBase } = ctx;
  if (!hookBase || !deps.hooks) return;
  const base = {
    ...hookBase,
    attempt: retry ? 2 : 1,
    latencyMs: Date.now() - sentAt,
  };
  if (result.ok) {
    fireObserve(
      deps.hooks,
      "model.response",
      {
        ...base,
        outcome: "ok",
        content: result.out.content,
        stopReason: result.out.stopReason,
        usage: result.out.usage,
      },
      input.signal,
      deps.log,
    );
    return;
  }
  fireObserve(
    deps.hooks,
    "model.response",
    {
      ...base,
      outcome: "failed",
      content: [],
      stopReason: null,
      usage: null,
      errorCode: classify(result.err).code,
    },
    input.signal,
    deps.log,
  );
}

function evaluateCompactionReply(
  deps: Pick<ModelStepDeps, "log">,
  args: {
    conversationId: string;
    out: StreamOutcome;
    partial: string;
    retry: boolean;
    summaryCap: number;
    isLastChunk: boolean;
    multiChunk: boolean;
    chunkNo: number;
    transcript: string;
  },
): ChunkAttemptResult {
  const {
    conversationId,
    out,
    partial,
    retry,
    summaryCap,
    isLastChunk,
    multiChunk,
    chunkNo,
    transcript,
  } = args;
  const failedChunk = multiChunk ? chunkNo : null;
  // the in-context request declares the conversation's tools under toolChoice "none": a
  // reply that calls one anyway is no summary (idle compaction spec §9.4)
  if (out.content.some((b) => b.type === "tool_call")) {
    return { kind: "failed", failure: "summary reply called a tool", failedChunk };
  }
  if (out.stopReason === "max_tokens") {
    if (!retry) {
      deps.log.warn("compaction summary cut off at the output token limit; asking again", {
        conversationId,
        ...(multiChunk ? { chunk: chunkNo } : {}),
      });
      return { kind: "retry" };
    }
    return {
      kind: "failed",
      failure: `summary cut off at the output token limit (${summaryCap} tokens), also when asked again for a shorter one`,
      failedChunk,
    };
  }
  const final = out.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  // store only the <summary> block: the <analysis> scratchpad must not enter later requests
  const summary = extractSummary(final || partial);
  // an intermediate call with nothing to carry forward would silently drop every chunk before
  // it: fail the compaction instead (spec §4.5), no partial summary
  if (!isLastChunk && summary === "") {
    return { kind: "failed", failure: "a chunk produced no summary", failedChunk };
  }
  // the last call's text is the summary, accepted against the full transcript (spec §4.5)
  if (isLastChunk && !acceptSummary(summary, transcript)) {
    return { kind: "failed", failure: `summary too short (${summary.length} chars)`, failedChunk };
  }
  return { kind: "ok", summary };
}

async function runSingleCompactionAttempt(
  ctx: CompactionExecContext,
  chunk: {
    chunkNo: number;
    plannedChunks: number;
    callInput: string;
    isLastChunk: boolean;
    multiChunk: boolean;
    retry: boolean;
  },
  usages: CompactionUsageEntry[],
): Promise<ChunkAttemptResult> {
  const { deps, input, runtime, prepared, ic, startedAt, chunked, progressOf } = ctx;
  const { runId, step, signal, conversationId } = input;
  const { summarizer, plan, summaryCap } = prepared;
  const { chunkNo, plannedChunks, callInput, isLastChunk, multiChunk, retry } = chunk;
  const request = compactionChunkRequest(
    ic,
    retry,
    callInput,
    summarizer.info.id,
    summaryCap,
    summarizer.params,
  );
  const opened = await openCompactionStream(ctx, request, chunkNo, retry);
  if (opened.kind !== "stream") return opened;

  const sentAt = Date.now();
  try {
    let partial = "";
    const out = await consumeModelStream(
      opened.stream,
      request.model,
      summarizer.info.streamIdleTimeoutMs ?? runtime.streamIdleMs,
      signal,
      (ev) => {
        if (ev.type !== "text_delta") return;
        partial += ev.text;
        // throttled by the sink (<= once per 200 ms); real characters, never a percentage
        progressOf({
          phase: "summarizing",
          step,
          startedAt,
          ...(chunked ? { chunk: chunkNo, chunks: plannedChunks } : {}),
          chars: partial.length,
        });
      },
      deps.log,
    );
    usages.push({ chunk: multiChunk ? chunkNo : undefined, retry, usage: out.usage });
    observeCompactionResponse(ctx, retry, sentAt, { ok: true, out });
    return evaluateCompactionReply(deps, {
      conversationId,
      out,
      partial,
      retry,
      summaryCap,
      isLastChunk,
      multiChunk,
      chunkNo,
      transcript: plan.transcript,
    });
  } catch (err) {
    if (err instanceof StepAborted) {
      // aborted mid-call: clear the progress key here (the success and failure paths clear at
      // the end; the abort path throws past them)
      deps.compactionProgress?.clear(runId);
      throw err;
    }
    observeCompactionResponse(ctx, retry, sentAt, { ok: false, err });
    return {
      kind: "failed",
      failure: err instanceof Error ? err.message : String(err),
      failedChunk: multiChunk ? chunkNo : null,
    };
  }
}

async function runCompactionChunk(
  ctx: CompactionExecContext,
  chunk: {
    chunkNo: number;
    plannedChunks: number;
    callInput: string;
    isLastChunk: boolean;
    multiChunk: boolean;
  },
  usages: CompactionUsageEntry[],
): Promise<Exclude<ChunkAttemptResult, { kind: "retry" }>> {
  // A call that stops at the output token limit returns a cut-off summary that extractSummary
  // would still pass on (an unclosed <analysis> or a dangling <summary> is stripped): it is a
  // failed attempt, asked once more for a shorter summary from the start; a second cut-off fails
  // the compaction (spec §4.5, issue #959)
  let retry = false;
  for (;;) {
    const result = await runSingleCompactionAttempt(ctx, { ...chunk, retry }, usages);
    if (result.kind === "retry") {
      retry = true;
      continue;
    }
    return result;
  }
}

interface ChunkSliceState {
  remaining: string | null;
  plannedChunks: number;
  lastChunkSize: number;
  multiChunk: boolean;
}

type NextSlice =
  | { kind: "chunk"; text: string }
  | { kind: "done" }
  | { kind: "failed"; failure: string; failedChunk: number };

function takeNextChunkSlice(
  slice: ChunkSliceState,
  transcript: string,
  summary: string,
  attempted: number,
  limits: { budget: number; overhead: number; allowance: number; baseChunkSize: number },
): NextSlice {
  if (slice.remaining === null) return { kind: "chunk", text: transcript };
  // this call's chunk: the previous call's summary may be longer than the allowance, so
  // reserve its real estimate (the allowance is only the floor)
  const held = Math.max(
    limits.allowance,
    summary === "" ? 0 : textTokens(`[Earlier summary]\n${summary}\n\n`),
  );
  const size = Math.min(limits.baseChunkSize, limits.budget - limits.overhead - held);
  // A chunk below the floor would make nextTranscriptChunk clamp to one token: fail with a
  // clear reason instead of a call storm (context compaction spec §4.5).
  if (size < MIN_COMPACTION_CHUNK_TOKENS) {
    return {
      kind: "failed",
      failure: `the running summary leaves too little room for a chunk (${Math.max(0, size)} tokens, at least ${MIN_COMPACTION_CHUNK_TOKENS} needed)`,
      failedChunk: attempted + 1,
    };
  }
  const next = nextTranscriptChunk(slice.remaining, size);
  if (next === null) return { kind: "done" };
  slice.remaining = next.rest.length === 0 ? null : next.rest;
  if (slice.remaining !== null) slice.multiChunk = true;
  // the real total, recomputed only when the running summary shrank this call's chunk
  if (size !== slice.lastChunkSize) {
    slice.lastChunkSize = size;
    slice.plannedChunks =
      attempted +
      1 +
      (slice.remaining === null ? 0 : chunkTranscript(slice.remaining, size).length);
  }
  return { kind: "chunk", text: next.chunk };
}

/**
 * Executes single-call or chunked compaction summarization over the prepared transcript or
 * in-context request, collecting per-call usages and stopping on failure, denial, or budget refusal.
 */
export async function runCompactionChunks(
  ctx: CompactionExecContext,
  compaction: CompactionSettings,
): Promise<ChunkRunOutcome> {
  const { input, prepared, startedAt, chunked, progressOf } = ctx;
  const { step } = input;
  const { summarizer, plan, summaryCap } = prepared;
  // §4.5: one summary call's input room is B = Wc - Cmax - R. The room the running summary takes
  // in the next call (at least half of the output cap) and the request's fixed overhead (the
  // instruction and the transcript wrapper) are subtracted from it, leaving the chunk size. A
  // transcript over it is summarised chunk by chunk, each call sent the running summary before its
  // chunk; the actual running summary can be up to the full output cap, so each call after the
  // first shrinks its chunk to that estimate. A degenerate budget (a window smaller than the cap,
  // the reserve, the overhead and the allowance, or one that leaves less than a usable chunk)
  // leaves the single call as before: a chunk below the floor would fail the first call instead.
  const budget = compactionInputBudget(
    summarizer.info.contextWindow,
    summaryCap,
    compaction.reserveTokens,
  );
  const baseChunkSize = compactionChunkSize(budget, summaryCap);
  const limits = {
    budget,
    overhead: compactionRequestOverhead(),
    allowance: Math.ceil(summaryCap / 2),
    baseChunkSize,
  };
  const slice: ChunkSliceState = {
    remaining: chunked ? plan.transcript : null,
    plannedChunks: chunked ? chunkTranscript(plan.transcript, baseChunkSize).length : 0,
    lastChunkSize: baseChunkSize,
    multiChunk: false,
  };

  let failure: string | null = null;
  let budgetRefusal: ModelBudgetRefused | undefined;
  let failedChunk: number | null = null;
  let denial: { verdict: HookDenial; chunk: number } | null = null;
  let summary = "";
  let attempted = 0;
  const usages: CompactionUsageEntry[] = [];

  for (;;) {
    const next = takeNextChunkSlice(slice, plan.transcript, summary, attempted, limits);
    if (next.kind === "done") break;
    if (next.kind === "failed") {
      failure = next.failure;
      failedChunk = next.failedChunk;
      break;
    }
    attempted++;
    const chunkNo = attempted;
    progressOf({
      phase: "summarizing",
      step,
      startedAt,
      ...(chunked ? { chunk: chunkNo, chunks: slice.plannedChunks } : {}),
      chars: 0,
    });
    // call 1 summarises chunk 1; call i carries the running summary before its chunk, which the
    // instruction merges (compactionPlan formats a previous summary the same way)
    const callInput = summary === "" ? next.text : `[Earlier summary]\n${summary}\n\n${next.text}`;
    const result = await runCompactionChunk(
      ctx,
      {
        chunkNo,
        plannedChunks: slice.plannedChunks,
        callInput,
        isLastChunk: slice.remaining === null,
        multiChunk: slice.multiChunk,
      },
      usages,
    );
    if (result.kind === "budget_refused") {
      budgetRefusal = result.error;
      break;
    }
    if (result.kind === "denied") {
      denial = { verdict: result.verdict, chunk: result.chunk };
      break;
    }
    if (result.kind === "failed") {
      failure = result.failure;
      failedChunk = result.failedChunk;
      break;
    }
    summary = result.summary;
    // the whole transcript was this one call, or its last chunk is done
    if (slice.remaining === null) break;
  }

  return {
    failure,
    budgetRefusal,
    failedChunk,
    denial,
    summary,
    multiChunk: slice.multiChunk,
    attempted,
    usages,
  };
}
