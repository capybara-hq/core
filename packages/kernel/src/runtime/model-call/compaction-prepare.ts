import type { ModelInfo, ModelRequest } from "@capybara-hq/plugin-sdk";
import type { ModelRef } from "../../agents/definition.js";
import type { ConversationEvent } from "../../conversations/events.js";
import type { IdleMode } from "../../db/kernel-schema.js";
import type { CaseSnapshot } from "../../evals/snapshot.js";
import { chooseSummarizer, type Summarizer } from "../compaction-model.js";
import type { CompactionSettings } from "../compaction-settings.service.js";
import {
  compactionBackoff,
  compactionPlan,
  manualTailBudget,
  openingSeqs,
  shouldCompact,
} from "../context/compaction.js";
import { planningBounds } from "../context/fit.js";
import {
  buildInContextCompactionRequest,
  IN_CONTEXT_BOUNDARY_MODE,
  type InContextBoundary,
  type InContextSkip,
  inContextCoversUpToSeq,
  inContextSummaryAllowed,
  latestModelCall,
  unansweredAfterReply,
  unansweredOpeners,
  withInContextRetryNote,
} from "../context/in-context-compaction.js";
import { calibrate, estimateTokens } from "../context/tokens.js";
import type { BoundProvider } from "../providers.js";
import { lastActual } from "./events.js";
import { attemptParams, buildRequest, loadMedia, mediaLimits, textTokens } from "./request.js";
import {
  MediaUnavailableError,
  type ModelStepDeps,
  type ModelStepInput,
  type Runtime,
  type StepTools,
} from "./types.js";

/** Options of {@link runCompaction} and {@link prepareCompaction}. */
export interface CompactOptions {
  /**
   * The reactive path (context compaction spec §4.4): summarise regardless of the trigger,
   * `enabled: false` and the failure backoff. A proactive call leaves all of them in force.
   */
  force?: boolean;
  /**
   * The model to summarise with (default the agent's main model). The reactive path passes the rung
   * that overflowed: a fallback rung may have a smaller window and the summary must fit it.
   */
  ref?: ModelRef;
  /** Whether `ref` is the fallback rung (its saved params are `fallbackParams`). */
  fallback?: boolean;
  /**
   * A manual compact run (spec §4.7, with `force`): it plans with the manual rule (every turn before
   * the latest summarized, at most {@link manualTailBudget} of the latest turn kept; maintainer
   * decision 2026-11-28), which the reactive path (`force` alone) does not. An outcome the automatic
   * paths keep silent is recorded, so the person sees what their action did: nothing to summarize
   * writes `compaction_skipped`, a model or storage that cannot be reached right now writes
   * `compaction_failed`.
   */
  manual?: boolean;
  /**
   * Summarize the transcript, never the in-context request (idle compaction spec §9.4): the
   * reactive path sets it, since its last request is the one that overflowed.
   */
  transcriptOnly?: boolean;
  /**
   * The idle compact run's mode (idle compaction spec §4.3 check 9, compaction model spec §6.3).
   * `cache`: an in-context skip ends the compaction with nothing written; never the transcript
   * request (a compaction model mapped since arming skips the in-context build, so it writes
   * nothing either: spec issue C3). `compaction_model`: the summarizer must be the compaction
   * model, else the compaction ends with nothing written (`no_compaction_model`); never V. Implies
   * nothing about `manual` (ruling R13: a manual compaction is transcript-only, so the idle run
   * never sets it).
   */
  idle?: IdleMode;
}

/** What one compaction execution wrote: the events, the summary's seq and whether it failed. */
export interface CompactionOutcome {
  /** The step's event list with what the compaction wrote merged in (unchanged when it wrote none). */
  events: ConversationEvent[];
  /** The seq of the `compaction_summary` written; null when none was (skipped or failed). */
  summarySeq: number | null;
  /** Whether a `compaction_failed` was written (a failed call, a denial or a failed acceptance). */
  failed: boolean;
}

/**
 * Why a compaction summarizes the transcript instead of the in-context request (idle compaction
 * spec §9.4): the builder's skips, plus the runtime's own reasons. Logged as a `debug` line with
 * `context=Compaction`.
 */
export type InContextFallback =
  | InContextSkip
  /**
   * `CompactOptions.manual`: a manual compact run keeps the #990 plan on the transcript path
   * (ruling R13).
   */
  | "manual"
  /** `CompactOptions.transcriptOnly` (the reactive path: its last request overflowed). */
  | "transcript_only"
  /** The model is not in the quality-gate table ({@link inContextSummaryAllowed}). */
  | "quality_gate"
  /** No `ModelStepDeps.liveSnapshot` (eval replays). */
  | "no_snapshot"
  /** No agent id on the step input, or a last call without a run. */
  | "no_agent"
  | "snapshot_failed"
  /** The builder threw (a bug: it never throws for a snapshot's content). */
  | "build_failed"
  /** Boundary mode `all` would cover less than the plan: a covered message is not absorbed. */
  | "covers_unabsorbed"
  /**
   * Input the model has not answered follows the last reply (ruling R9, {@link
   * unansweredAfterReply}): a tool result, or an absorbed message other than a run opener.
   */
  | "pending_input"
  /**
   * A configured, usable, eligible compaction model summarizes instead (compaction model spec
   * §4.4, decision Q2): always the transcript.
   */
  | "compaction_model";

/** The in-context summary call of one compaction. */
export interface InContextSummary {
  request: ModelRequest;
  /** The same request with the retry note, sent after a reply cut off at the output limit. */
  retryRequest: ModelRequest;
  /** What the summary covers (boundary mode `all`: every event the request includes). */
  coversUpToSeq: number;
  /** The unanswered run openers re-rendered after the summary ({@link unansweredOpeners}). */
  opening: number[];
}

/**
 * What {@link prepareCompaction} decided and built for one compaction, written nowhere: the call
 * part of `runCompaction` sends it, `CompactionService.probeIdle` only reads it (idle
 * compaction spec §4.3 checks 8 and 9).
 */
export interface PreparedCompaction {
  /** The conversation model V: what the next request is built for (`opts.ref` or the agent's). */
  info: ModelInfo;
  /** V's ref (`opts.ref` or the agent's main model): the estimate, the plan and the fit use it. */
  ref: ModelRef;
  /**
   * Who writes the summary (compaction model spec §3): the compaction model C, or V. The call
   * part uses only it (request, hooks, usage, stream, chunk budget).
   */
  summarizer: Summarizer;
  /** The calibrated estimate of the next step's request (what the trigger compares). */
  estimate: number;
  /** V's context window. */
  window: number;
  /** The estimated tokens of the plan's transcript: what no summary covers yet. */
  growthTokens: number;
  plan: { coversUpToSeq: number; transcript: string };
  /** Whether the manual rule planned it (`opts.manual`). */
  manual: boolean;
  /** The summary call's output cap (context compaction spec §4.8): `summarizer.cap`. */
  summaryCap: number;
  /** The in-context summary request, or why the compaction would summarize the transcript. */
  inContext: InContextSummary | { skip: InContextFallback };
}

/** Why {@link prepareCompaction} found no compaction to run. */
export type CompactionPrepareSkip =
  /** Below the proactive trigger (never with `force`). */
  | { skipped: "trigger" }
  /** The failure backoff holds a proactive attempt (never with `force`). */
  | { skipped: "backoff" }
  /** Nothing precedes the kept tail. */
  | { skipped: "no_plan"; estimate: number; window: number }
  /** The model or the attachment storage cannot be reached right now. */
  | { skipped: "unavailable"; reason: string }
  /**
   * `opts.idle === "compaction_model"` and the summarizer is not the compaction model (unmapped,
   * unavailable or too small now): the idle run never falls back to V (compaction model spec §6.3).
   */
  | { skipped: "no_compaction_model" };

function resolveInContextBoundary(
  events: ConversationEvent[],
  absorbedUpToSeq: number,
  planCoversUpToSeq: number,
): { boundary: InContextBoundary; coversUpToSeq: number } | { skip: InContextFallback } {
  if (IN_CONTEXT_BOUNDARY_MODE === "all") {
    const coversUpToSeq = inContextCoversUpToSeq(events, absorbedUpToSeq);
    if (coversUpToSeq < planCoversUpToSeq) return { skip: "covers_unabsorbed" };
    return { boundary: { mode: "all" }, coversUpToSeq };
  }
  const kept = events.find((e) => e.type === "user_message" && e.seq > planCoversUpToSeq);
  if (kept === undefined) return { skip: "boundary_ambiguous" };
  return {
    boundary: { mode: "marked", firstKeptSeq: kept.seq },
    coversUpToSeq: planCoversUpToSeq,
  };
}

/**
 * The in-context summary request of a compaction (idle compaction spec §9.4), or why the
 * compaction summarizes the transcript: a manual compact run (ruling R13: it keeps the #990 plan),
 * the reactive path's `transcriptOnly`, a model the quality gate does not list, a compaction model
 * other than the last call's, no live snapshot, or a skip of
 * {@link buildInContextCompactionRequest}. Media come from the step's own media cache (what the
 * next step would send). Never throws.
 */
async function inContextSummary(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  ref: ModelRef,
  info: ModelInfo,
  tools: StepTools,
  settings: { reserveTokens: number; summaryCap: number },
  plan: { coversUpToSeq: number },
  opts: CompactOptions,
): Promise<InContextSummary | { skip: InContextFallback }> {
  // ruling R13: only automatic compactions summarize in context; conditioned on `manual`, never
  // on `force` (the reactive path forces too, and phase 2's idle compact run is not manual)
  if (opts.manual === true) return { skip: "manual" };
  if (opts.transcriptOnly) return { skip: "transcript_only" };
  if (!inContextSummaryAllowed(ref.provider, info.id)) return { skip: "quality_gate" };
  if (deps.liveSnapshot === undefined) return { skip: "no_snapshot" };
  const call = latestModelCall(events);
  if (call === undefined) return { skip: "no_model_call" };
  // The compaction's ref (provider + configured model name) against the last call's recorded one;
  // the builder compares the resolved `info.id` again. The two can differ only for an alias the
  // registry resolves to another id: either mismatch skips to the transcript, so it fails safe.
  if (call.payload.provider !== ref.provider || call.payload.model !== ref.model) {
    return { skip: "model_mismatch" };
  }
  // cheap checks before the snapshot read (the builder repeats this one)
  if (call.payload.request.fit !== undefined) return { skip: "fit_plan" };
  if (input.agentId === undefined || call.runId === null) return { skip: "no_agent" };

  const resolvedBoundary = resolveInContextBoundary(
    events,
    input.absorbedUpToSeq,
    plan.coversUpToSeq,
  );
  if ("skip" in resolvedBoundary) return resolvedBoundary;
  const { boundary, coversUpToSeq } = resolvedBoundary;

  // the openers the summary re-renders, and so the ones the settled-point check admits (what is
  // checked is what is re-rendered): only those after the reference call's reply, which the model
  // has not answered (a turn-start compaction's)
  const opening = unansweredOpeners(
    events,
    openingSeqs(events, input.runId, coversUpToSeq, input.absorbedUpToSeq),
  );
  // ruling R9: only at a settled point; a run opener is re-rendered after the summary (R9a)
  if (
    unansweredAfterReply(events, {
      coversUpToSeq,
      absorbedUpToSeq: input.absorbedUpToSeq,
      openers: opening,
    })
  ) {
    return { skip: "pending_input" };
  }
  // review M1: the request holds only what the summary covers, so no event after an unabsorbed
  // message is both summarized and kept in the tail
  const included = events.filter((e) => e.seq <= coversUpToSeq);

  let snapshot: CaseSnapshot;
  try {
    snapshot = await deps.liveSnapshot(
      input.orgId,
      input.conversationId,
      call.runId,
      input.agentId,
      events,
    );
  } catch (err) {
    deps.log.warn("in-context summary snapshot failed", {
      context: "Compaction",
      conversationId: input.conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { skip: "snapshot_failed" };
  }
  try {
    const built = buildInContextCompactionRequest({
      snapshot,
      events: included,
      absorbedUpToSeq: input.absorbedUpToSeq,
      model: info,
      mediaInfo: tools.media.info,
      media: tools.media.bytes,
      reserveTokens: settings.reserveTokens,
      summaryCap: settings.summaryCap,
      boundary,
      retry: false,
      // the fit check calibrates like the trigger does
      calibration: lastActual(events),
    });
    if ("skip" in built) return built;
    return {
      request: built.request,
      // review M2: built once; the retry form only appends the note (the fit check above did not
      // count its few tokens, which the reserve absorbs)
      retryRequest: withInContextRetryNote(built.request, settings.summaryCap),
      coversUpToSeq,
      opening,
    };
  } catch (err) {
    deps.log.warn("in-context summary request failed to build", {
      context: "Compaction",
      conversationId: input.conversationId,
      err,
    });
    return { skip: "build_failed" };
  }
}

/**
 * The preparation of one compaction (idle compaction spec §4.3): resolve the model, load the media,
 * build the next step's request and calibrate its estimate, apply the trigger and the backoff (unless
 * `opts.force`), plan, choose the summarizer ({@link chooseSummarizer}: the org's compaction model
 * when it is usable and eligible, else V), and build the in-context summary request
 * ({@link inContextSummary}; skipped when the compaction model summarizes). It writes nothing and
 * sends no model call; the outcomes a manual compaction records (`compaction_skipped`,
 * `compaction_failed` for an unavailable model) are `runCompaction`'s. `hooks.planned` runs
 * once the summarizer is chosen (an idle run in compaction-model mode without one ends before it),
 * before the in-context build reads the live snapshot.
 */
export async function prepareCompaction(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  runtime: Runtime,
  compaction: CompactionSettings,
  tools: StepTools,
  opts: CompactOptions = {},
  hooks: { planned?: () => void } = {},
): Promise<PreparedCompaction | CompactionPrepareSkip> {
  const modelRef = opts.ref ?? input.agent.model;
  let provider: BoundProvider;
  let info: ModelInfo;
  try {
    ({ provider, info } = await deps.registry.resolve(input.orgId, modelRef));
  } catch (err) {
    deps.log.warn("compaction skipped: model unavailable", { model: modelRef, err });
    return { skipped: "unavailable", reason: "the model is unavailable" };
  }
  const limits = mediaLimits(deps);
  try {
    await loadMedia(deps, limits, input, events, info, tools);
  } catch (err) {
    if (!(err instanceof MediaUnavailableError)) throw err;
    // storage is temporarily unavailable: skip compaction for this step and leave it to the
    // fallback ladder, which treats it as a retryable error
    deps.log.warn("compaction skipped: attachment storage unavailable", {
      conversationId: input.conversationId,
      err,
    });
    return { skipped: "unavailable", reason: "attachment storage is unavailable" };
  }
  const { request: built, estimate: raw } = buildRequest(
    limits,
    events,
    input,
    info,
    attemptParams(input.agent, info, opts.fallback === true).value,
    runtime,
    tools,
    false,
  );
  const estimate = calibrate(raw, lastActual(events));
  // The trigger's output cap is the step's own cap, min(agent max, model max) (spec §4.1), not the
  // settings' maxOutputTokens — that one caps the summary call (spec §4.8).
  const output = built.maxOutputTokens;
  // planned with the bounds every step request uses (spec §4.1): O_p and R_p
  const bounds = planningBounds(info.contextWindow, output, compaction.reserveTokens);
  // The hard line ignores both gates: enabled: false turns proactive early compaction off only,
  // and backoff only delays proactive attempts (context compaction spec §4.1). The reactive path
  // (`force`) ignores the trigger entirely (spec §4.4).
  if (!opts.force) {
    if (estimate + bounds.output <= info.contextWindow && compactionBackoff(events))
      return { skipped: "backoff" };
    if (!shouldCompact(estimate, info.contextWindow, { ...compaction, maxOutputTokens: output })) {
      return { skipped: "trigger" };
    }
  }
  // the input room left for the kept tail: the planning target `W - O_p - R_p`, minus the system
  // prompt and tool definitions every request carries
  const tailBudget = bounds.target - estimateTokens([], built.system, built.tools);
  // a manual compaction ignores keepRecentTurns and keeps at most about a fifth of the window of
  // the latest turn (spec §4.7, maintainer decision 2026-11-28); the reactive path (`force`
  // without `manual`) plans like the proactive one. A manual compaction always summarizes the
  // transcript with this plan (ruling R13); an automatic one may summarize in context below
  const manual = opts.manual === true;
  const plan = manual
    ? compactionPlan(events, compaction, manualTailBudget(info.contextWindow, tailBudget), {
        manual: true,
      })
    : compactionPlan(events, compaction, tailBudget);
  if (!plan) return { skipped: "no_plan", estimate, window: info.contextWindow };
  // compaction model spec §4.2: the purpose is read only now (the trigger passed, a plan exists),
  // so a step that does not compact pays nothing; the plan above is V's either way
  let summarizer: Summarizer;
  try {
    ({ summarizer } = await chooseSummarizer(
      deps,
      input.orgId,
      { ref: modelRef, provider, info },
      compaction,
    ));
  } catch (err) {
    // the purpose could not be read (not "unconfigured": that is V by today's rules): the
    // compaction ends as an unavailable model does, never on V, and the step continues
    deps.log.warn("compaction skipped: the compaction model is unavailable", {
      context: "Compaction",
      conversationId: input.conversationId,
      err,
    });
    return { skipped: "unavailable", reason: "the compaction model is unavailable" };
  }
  if (opts.idle === "compaction_model" && summarizer.source !== "compaction_model") {
    return { skipped: "no_compaction_model" };
  }
  hooks.planned?.();
  // the summary call's output cap: the org's effective setting, never above V's own cap nor, on
  // the compaction model, above its cap (context compaction spec §4.8, compaction model spec §5.1)
  const summaryCap = summarizer.cap;
  // idle compaction spec §9.4: an automatic compaction tries the summary from the conversation's
  // last request first (its cached prefix); a skip (always for a manual one, ruling R13)
  // summarizes the transcript exactly as before, or ends a cache-mode idle one. A compaction
  // model always summarizes the transcript (compaction model spec §4.4, Q2).
  const inContext: InContextSummary | { skip: InContextFallback } =
    summarizer.source === "compaction_model"
      ? { skip: "compaction_model" }
      : await inContextSummary(
          deps,
          input,
          events,
          modelRef,
          info,
          tools,
          { reserveTokens: compaction.reserveTokens, summaryCap },
          plan,
          opts,
        );
  return {
    info,
    ref: modelRef,
    summarizer,
    estimate,
    window: info.contextWindow,
    growthTokens: textTokens(plan.transcript),
    plan,
    manual,
    summaryCap,
    inContext,
  };
}
