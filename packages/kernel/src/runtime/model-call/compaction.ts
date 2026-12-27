import type { AppendEvent } from "../../conversations/event-log.js";
import type { ConversationEvent } from "../../conversations/events.js";
import type { CompactionProgress } from "../compaction-progress.js";
import type { CompactionSettings } from "../compaction-settings.service.js";
import {
  compactionChunkSize,
  compactionInputBudget,
  compactionPlan,
  MIN_COMPACTION_CHUNK_TOKENS,
  manualOpeningSeqs,
  openingSeqs,
  summarySavedTokens,
  turnsSinceSummary,
} from "../context/compaction.js";
import { type HookDenial, hookDeniedAudit, hookDeniedEvent, hookScope } from "../hook-calls.js";
import {
  type ChunkRunOutcome,
  type CompactionHookBase,
  runCompactionChunks,
} from "./compaction-chunks.js";
import {
  type CompactionOutcome,
  type CompactionPrepareSkip,
  type CompactOptions,
  type InContextSummary,
  type PreparedCompaction,
  prepareCompaction,
} from "./compaction-prepare.js";
import {
  appendCounted,
  compactionOrdinal,
  consecutiveCompactionFailures,
  mergeWritten,
} from "./events.js";
import { textTokens } from "./request.js";
import {
  idem,
  type ModelStepDeps,
  type ModelStepInput,
  RunError,
  type Runtime,
  StepAborted,
  type StepTools,
} from "./types.js";

function skippedOutcome(events: ConversationEvent[]): CompactionOutcome {
  return { events, summarySeq: null, failed: false };
}

/** The chunk a failure stopped at, for the reason (empty when the compaction was not chunked). */
const chunkNote = (chunk: number | null): string => (chunk === null ? "" : ` (chunk ${chunk})`);

async function handleSkippedPreparation(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  prepared: CompactionPrepareSkip,
  opts: CompactOptions,
): Promise<CompactionOutcome> {
  if (prepared.skipped === "unavailable") {
    // A manual compact run's early end that automatic paths keep silent is recorded as
    // `compaction_failed` with a fixed reason; automatic paths simply skip.
    if (opts.manual !== true) return skippedOutcome(events);
    const written = await appendCounted(deps, input, [
      {
        type: "compaction_failed",
        runId: input.runId,
        idemKey: idem.compactionFailed(
          input.runId,
          input.step,
          compactionOrdinal(events, input.runId, input.step),
        ),
        payload: {
          attempt: consecutiveCompactionFailures(events) + 1,
          step: input.step,
          reason: prepared.reason,
        },
      },
    ]);
    const merged = await mergeWritten(deps.eventLog, input.conversationId, events, written);
    return { events: merged, summarySeq: null, failed: true };
  }
  // an idle run in compaction-model mode without the compaction model: nothing written
  if (prepared.skipped === "no_compaction_model") return skippedOutcome(events);
  if (prepared.skipped !== "no_plan" || opts.manual !== true) return skippedOutcome(events);
  // a manual compaction that finds nothing to summarize says so (display only, never
  // model-visible): nothing precedes the kept tail
  const written = await appendCounted(deps, input, [
    {
      type: "compaction_skipped",
      runId: input.runId,
      idemKey: idem.compactionSkipped(input.runId),
      payload: {
        reason: "nothing_to_summarize",
        turns: turnsSinceSummary(events),
        step: input.step,
      },
    },
  ]);
  return {
    events: await mergeWritten(deps.eventLog, input.conversationId, events, written),
    summarySeq: null,
    failed: false,
  };
}

async function recordCompactionDenial(args: {
  deps: ModelStepDeps;
  input: ModelStepInput;
  events: ConversationEvent[];
  denial: { verdict: HookDenial; chunk: number };
  multiChunk: boolean;
  attemptNo: number;
  ordinal: number;
  writtenBy: { provider: string; model: string };
  usageEvents: () => AppendEvent[];
  hasUsages: boolean;
}): Promise<CompactionOutcome> {
  const {
    deps,
    input,
    events,
    denial,
    multiChunk,
    attemptNo,
    ordinal,
    writtenBy,
    usageEvents,
    hasUsages,
  } = args;
  const { runId, step, conversationId } = input;
  // compaction fails (generic reason in the log, raw detail only in the audit row, R12); the
  // step continues and its own request meets the hooks next
  const verdict = denial.verdict;
  const site = {
    orgId: input.orgId,
    conversationId,
    runId,
    ...(input.accountId !== undefined && { accountId: input.accountId }),
    ...(input.agentId !== undefined && { agentId: input.agentId }),
    idemKey: `hook_denied_compaction:${runId}:${step}:${ordinal}`,
  };
  const denied = hookDeniedEvent(site, "model.request", verdict, { step, attempt: 1 });
  const entry = hookDeniedAudit(site, denied.payload, verdict);
  entry.detail = {
    ...entry.detail,
    purpose: input.conversationKind === "eval" ? "eval" : "compaction",
  };
  const failed: AppendEvent = {
    type: "compaction_failed",
    runId,
    idemKey: idem.compactionFailed(runId, step, ordinal),
    payload: {
      attempt: attemptNo,
      step,
      reason: `compaction request blocked by the "${verdict.plugin}" policy hook (${verdict.cause})${chunkNote(multiChunk ? denial.chunk : null)}`,
      model: writtenBy,
    },
  };
  deps.log.warn("compaction blocked by a policy hook", {
    conversationId,
    plugin: verdict.plugin,
    cause: verdict.cause,
  });
  // the chunk calls that completed before the denial are still billed and reported
  const billed = hasUsages ? await appendCounted(deps, input, usageEvents()) : [];
  const written = await deps.stepLog.appendAudited(conversationId, [failed], entry);
  if (written.length > 0) {
    await deps.eventLog.notify(conversationId, Math.max(...written.map((e) => e.seq)));
  }
  const merged = await mergeWritten(deps.eventLog, conversationId, events, [...billed, ...written]);
  deps.compactionProgress?.clear(runId);
  return { events: merged, summarySeq: null, failed: true };
}

async function finalizeCompaction(args: {
  deps: ModelStepDeps;
  input: ModelStepInput;
  events: ConversationEvent[];
  compaction: CompactionSettings;
  prepared: PreparedCompaction;
  ic: InContextSummary | null;
  coversUpToSeq: number;
  opening: number[];
  attemptNo: number;
  ordinal: number;
  startedAt: number;
  progressOf: (progress: CompactionProgress) => void;
  outcome: ChunkRunOutcome;
}): Promise<CompactionOutcome> {
  const {
    deps,
    input,
    events,
    compaction,
    prepared,
    ic,
    coversUpToSeq,
    opening,
    attemptNo,
    ordinal,
    startedAt,
    progressOf,
    outcome,
  } = args;
  const { runId, step, conversationId } = input;
  const { ref } = prepared.summarizer;
  /** The model a summary or a failed call names (compaction model spec §7.1; not model-visible). */
  const writtenBy = { provider: ref.provider, model: ref.model };
  const { failure, budgetRefusal, failedChunk, denial, summary, multiChunk, attempted, usages } =
    outcome;

  // only a compaction that still has something to write shows the writing phase: a failed or denied
  // one jumps straight to its failure event (folded review Minor)
  if (failure === null && denial === null && !budgetRefusal) {
    progressOf({ phase: "writing", step, startedAt });
  }

  /** One usage event per completed call (spec §4.5); a chunked call carries its chunk index. */
  const usageEvents = (): AppendEvent[] =>
    usages.map(({ chunk, retry, usage }) => ({
      type: "usage" as const,
      runId,
      idemKey: idem.compactionUsage(runId, step, ordinal, chunk, retry),
      payload: {
        step,
        provider: ref.provider,
        model: ref.model,
        ...usage,
        purpose: "compaction" as const,
        ...(chunk !== undefined ? { chunk, chunks: attempted } : {}),
      },
    }));

  if (budgetRefusal) {
    try {
      if (usages.length > 0) await appendCounted(deps, input, usageEvents());
    } finally {
      deps.compactionProgress?.clear(runId);
    }
    throw new RunError(budgetRefusal.code, budgetRefusal.message, budgetRefusal.budgetDetail);
  }

  if (denial !== null) {
    return recordCompactionDenial({
      deps,
      input,
      events,
      denial,
      multiChunk,
      attemptNo,
      ordinal,
      writtenBy,
      usageEvents,
      hasUsages: usages.length > 0,
    });
  }

  if (failure !== null) {
    deps.log.warn("compaction failed", { conversationId, reason: failure });
  }
  // review M4: an in-context summary (boundary mode all) covers more than the plan's transcript:
  // what it saved is estimated from the transcript of everything it covers
  const savedFrom =
    ic === null
      ? prepared.plan.transcript
      : (compactionPlan(
          events.filter((e) => e.seq <= coversUpToSeq),
          { ...compaction, keepRecentTurns: 0 },
          Number.POSITIVE_INFINITY,
        )?.transcript ?? prepared.plan.transcript);
  const event: AppendEvent =
    failure === null
      ? {
          type: "compaction_summary",
          runId,
          // the manual compact run's run id is in it; a crash-retried attempt writes nothing twice
          idemKey: idem.compactionSummary(runId, step, ordinal),
          payload: {
            coversUpToSeq,
            text: summary,
            // the run's opening messages the summary covers: request building re-renders them
            ...(opening.length > 0 && { openingSeqs: opening }),
            // what compaction saved: the estimated transcript input minus the stored summary
            // output (context compaction spec §4.9)
            savedTokens: summarySavedTokens(savedFrom, summary),
            method: ic !== null ? "in_context" : "transcript",
            step,
            model: writtenBy,
          },
        }
      : {
          type: "compaction_failed",
          runId,
          idemKey: idem.compactionFailed(runId, step, ordinal),
          payload: {
            attempt: attemptNo,
            step,
            reason: `${failure}${chunkNote(failedChunk)}`,
            model: writtenBy,
          },
        };
  // the compaction calls' usage (I-1): logged with the outcome in one append (one transaction),
  // marked `purpose: "compaction"` so step consumers (calibration, trajectory steps, replay plans)
  // skip it; a chunked compaction writes one per call, each keyed by its chunk
  const batch: AppendEvent[] = [event, ...usageEvents()];
  const written = await appendCounted(deps, input, batch);
  const merged = await mergeWritten(deps.eventLog, conversationId, events, written);
  deps.compactionProgress?.clear(runId);
  return {
    events: merged,
    summarySeq:
      failure === null ? (written.find((e) => e.type === "compaction_summary")?.seq ?? null) : null,
    failed: failure !== null,
  };
}

/**
 * Compaction: summarize the earlier conversation with the main model (consumed non-streaming) when
 * the calibrated estimate crosses the trigger (context compaction spec §4.1). The hard line
 * (`estimate + output > window`) ignores `enabled: false` and the failure backoff; the proactive
 * trigger respects both. Accepted -> `compaction_summary`; too short or an error ->
 * `compaction_failed` (attempt from 1, consecutive failures increment), and the step continues
 * unchanged. When the main model cannot be resolved right now, compaction is skipped and the
 * fallback ladder handles the step.
 *
 * `opts.force` (the reactive path, spec §4.4, and a manual compact run, spec §4.7) bypasses the
 * trigger, `enabled` and the backoff, and `opts.ref` makes it summarise with the rung's model rather
 * than the agent's main model. `opts.idle` (the idle compact run, idle compaction spec §4.3)
 * ends the compaction with nothing written when its summarizer does not apply: the in-context
 * summary in `cache` mode, the compaction model in `compaction_model` mode. The summary calls go
 * to the prepared summarizer (compaction model spec §3): the org's compaction model when one is
 * usable and eligible, else the conversation model; a failed or denied call on it is never
 * retried on the other (decision Q1).
 *
 * The one execution every path runs: the automatic step path through {@link maybeCompact} and a
 * compact run (manual or idle) through `CompactionService.force`. The preparation is
 * {@link prepareCompaction}; this adds the outcomes a manual run records and the call part.
 */
export async function runCompaction(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  runtime: Runtime,
  compaction: CompactionSettings,
  tools: StepTools,
  opts: CompactOptions = {},
): Promise<CompactionOutcome> {
  // §4.6 progress: from the plan on the compaction is certain, so the conversation may show a row.
  // It is display-only (Redis + a bus message, never the log); a lost update costs nothing. A
  // cache-mode idle compaction is certain only once its in-context request exists, so it shows the
  // row after it; a compaction-model one once its summarizer is chosen (the planned hook).
  let startedAt = 0;
  const progressOf = (progress: CompactionProgress): void => {
    deps.compactionProgress?.update({
      runId: input.runId,
      conversationId: input.conversationId,
      ...(input.agentId !== undefined && { agentId: input.agentId }),
      progress,
    });
  };
  const preparing = (): void => {
    startedAt = Date.now();
    progressOf({ phase: "preparing", step: input.step, startedAt });
  };
  const prepared = await prepareCompaction(deps, input, events, runtime, compaction, tools, opts, {
    planned: () => {
      if (opts.idle !== "cache") preparing();
    },
  });
  if ("skipped" in prepared) {
    return handleSkippedPreparation(deps, input, events, prepared, opts);
  }
  // the call part uses only the summarizer: the plan above was V's (compaction model spec §5.1)
  const { summarizer, plan, manual, summaryCap, inContext } = prepared;
  const ic = "skip" in inContext ? null : inContext;
  if ("skip" in inContext) {
    deps.log.debug?.("in-context summary skipped", {
      context: "Compaction",
      conversationId: input.conversationId,
      reason: inContext.skip,
    });
    // the cache-mode idle compact run never falls back to the transcript request (idle compaction
    // spec §4.3 check 9): it ends with nothing written
    if (opts.idle === "cache") return skippedOutcome(events);
  } else if (opts.idle === "cache") {
    preparing();
  }

  const { runId, step, signal } = input;
  // review M6: the preparation awaited the snapshot read; an abort meanwhile sends no call
  if (signal.aborted) {
    deps.compactionProgress?.clear(runId);
    throw new StepAborted();
  }
  const coversUpToSeq = ic?.coversUpToSeq ?? plan.coversUpToSeq;
  // decided now and recorded in the summary (spec §4.2): the request never depends on later events;
  // a manual compact run is started by no message: the turn it cuts into is the latest message run's
  const opening =
    ic?.opening ??
    (manual
      ? manualOpeningSeqs(events, coversUpToSeq, input.absorbedUpToSeq)
      : openingSeqs(events, input.runId, coversUpToSeq, input.absorbedUpToSeq));
  // the payload's attempt drives the backoff; the keys use the compaction's ordinal in the step
  const attemptNo = consecutiveCompactionFailures(events) + 1;
  const ordinal = compactionOrdinal(events, runId, step);
  // hooks see compaction calls like step attempts (I-1): same scope, chat runs only
  const scope = hookScope(deps.hooks, input);
  const hookBase: CompactionHookBase | null = scope && {
    ...scope,
    purpose: "compaction" as const,
    step,
    attempt: 1,
    provider: summarizer.ref.provider,
    model: summarizer.ref.model,
  };
  const budget = compactionInputBudget(
    summarizer.info.contextWindow,
    summaryCap,
    compaction.reserveTokens,
  );
  const baseChunkSize = compactionChunkSize(budget, summaryCap);
  // the whole transcript is one call unless it is over a usable base chunk size; the in-context
  // request is never chunked (spec §4.5): it is one request the model already accepted
  const chunked =
    ic === null &&
    baseChunkSize >= MIN_COMPACTION_CHUNK_TOKENS &&
    textTokens(plan.transcript) > baseChunkSize;
  const outcome = await runCompactionChunks(
    { deps, input, runtime, prepared, ic, scope, hookBase, startedAt, chunked, progressOf },
    compaction,
  );
  return finalizeCompaction({
    deps,
    input,
    events,
    compaction,
    prepared,
    ic,
    coversUpToSeq,
    opening,
    attemptNo,
    ordinal,
    startedAt,
    progressOf,
    outcome,
  });
}

/**
 * The automatic path's compaction: {@link runCompaction} under the trigger's gates, returning only
 * the step's event list (the step does not care whether a summary was written).
 */
export async function maybeCompact(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  runtime: Runtime,
  compaction: CompactionSettings,
  tools: StepTools,
  opts: CompactOptions = {},
): Promise<ConversationEvent[]> {
  return (await runCompaction(deps, input, events, runtime, compaction, tools, opts)).events;
}
