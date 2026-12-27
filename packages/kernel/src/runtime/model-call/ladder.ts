import type { ModelRef } from "../../agents/definition.js";
import type { ConversationEvent } from "../../conversations/events.js";
import type { CompactionSettings } from "../compaction-settings.service.js";
import { turnLimitReminder } from "../context/reminders.js";
import { hookScope } from "../hook-calls.js";
import {
  type AttemptTracking,
  appendAttemptReminders,
  type LadderRung,
  type LadderState,
  openAttemptStream,
  prepareFittedRequest,
  type RungFixupState,
  recordAndStreamAttempt,
  runForcedRungCompaction,
} from "./attempt.js";
import { handleAttemptFailure } from "./attempt-failure.js";
import { DEFAULT_RETRY_DELAY_MS, retryAfterDecision } from "./classify.js";
import { abortableSleep } from "./stream.js";
import {
  BUDGET_WRAP_UP_REMINDER,
  type Failure,
  MAX_STEP_MODEL_CALLS,
  type ModelHookScope,
  type ModelStepDeps,
  type ModelStepInput,
  RunError,
  type Runtime,
  type StepTools,
  type StreamOutcome,
  WRAP_UP_REMINDER,
  type WrapUpReason,
} from "./types.js";

function resolveTurnReminder(
  wrapUpReason: WrapUpReason | null,
  step: number,
  maxSteps: number | undefined,
): string | null {
  if (wrapUpReason === "budget") return BUDGET_WRAP_UP_REMINDER;
  if (wrapUpReason !== null) return WRAP_UP_REMINDER;
  if (maxSteps === undefined) return null;
  return turnLimitReminder(step, maxSteps);
}

function canRetrySameModel(
  deps: Pick<ModelStepDeps, "log">,
  input: Pick<ModelStepInput, "conversationId" | "runId" | "step" | "deadline">,
  last: Failure,
): boolean {
  const d = retryAfterDecision(last.retryAfterMs, input.deadline);
  if (d.fits) return true;
  deps.log.warn("model retry skipped: suggested wait exceeds the limit", {
    conversationId: input.conversationId,
    runId: input.runId,
    step: input.step,
    retryAfterMs: last.retryAfterMs,
    limit: d.limit,
    ...(d.remainingMs !== undefined && { remainingMs: d.remainingMs }),
  });
  return false;
}

async function runRungAttempts(args: {
  deps: ModelStepDeps;
  input: ModelStepInput;
  state: LadderState;
  rung: LadderRung;
  runtime: Runtime;
  compaction: CompactionSettings;
  longTtl: boolean;
  tools: StepTools;
  wrapUpReason: WrapUpReason | null;
  turnReminder: string | null;
  scope: ModelHookScope;
  streamed: { text: string };
}): Promise<{ outcome: StreamOutcome; ref: ModelRef } | null> {
  const {
    deps,
    input,
    state,
    rung,
    runtime,
    compaction,
    longTtl,
    tools,
    wrapUpReason,
    turnReminder,
    scope,
    streamed,
  } = args;
  const { runId, step, signal, sink } = input;
  const fixup: RungFixupState = {
    mediaFixup: false,
    compactFixup: false,
    trimFixup: false,
    forceCompact: false,
    trimPending: false,
    sameRung: false,
  };
  for (;;) {
    // a step writes at most MAX_STEP_MODEL_CALLS model_call rows, then stops: never a loop
    if (state.attempt >= MAX_STEP_MODEL_CALLS) return null;
    state.attempt++;
    if (state.last) {
      sink({ kind: "step_reset", runId, step });
      streamed.text = "";
      if (!rung.fallback && !fixup.sameRung) {
        await abortableSleep(state.last.retryAfterMs ?? DEFAULT_RETRY_DELAY_MS, signal);
      }
    }
    fixup.sameRung = false;
    /** Whether this attempt applies the reactive trim. */
    const trimForAttempt = fixup.trimPending;
    fixup.trimPending = false;
    const tracking: AttemptTracking = { resolved: false, sentAt: undefined, sentMedia: [] };
    try {
      const { provider, info } = await deps.registry.resolve(input.orgId, rung.ref);
      tracking.resolved = true;
      if (fixup.forceCompact) {
        fixup.forceCompact = false;
        await runForcedRungCompaction(
          deps,
          input,
          state,
          runtime,
          compaction,
          tools,
          rung,
          wrapUpReason,
        );
      }
      state.evs = await appendAttemptReminders(deps, input, state.evs, tools, info, turnReminder);
      const prepared = await prepareFittedRequest({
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
      });
      tracking.sentMedia = prepared.sentMedia;
      // Record the request only after policy allowed it, before opening the provider stream.
      const stream = await openAttemptStream(
        deps,
        input,
        provider,
        prepared.sentRequest,
        rung,
        scope,
        state.attempt,
      );
      const outcome = await recordAndStreamAttempt({
        deps,
        input,
        tools,
        runtime,
        info,
        rung,
        attempt: state.attempt,
        scope,
        prepared,
        stream,
        streamed,
        tracking,
      });
      return { outcome, ref: rung.ref };
    } catch (err) {
      const action = await handleAttemptFailure(
        deps,
        input,
        state,
        rung,
        fixup,
        tracking,
        scope,
        err,
      );
      if (action === "continue") continue;
      return null;
    }
  }
}

/**
 * The degradation ladder: the main model -> one retry of the main model (waiting
 * `retryAfterMs ?? 1000`, abortable) -> `agent.fallback` (when set). The same-model retry is
 * skipped when the suggested wait does not fit the run's remaining time or exceeds
 * `MAX_RETRY_AFTER_MS`. After each attempt resolves its model and before it writes `model_call`,
 * the step's trailing reminders are written (each idempotent per step, written once): the model has
 * no tool support while the step has tools -> `TOOLS_UNSUPPORTED_REMINDER`; then the turn
 * reminder or the wrap-up reminder (which therefore ends the request). Every real attempt writes
 * its own `model_call` (attempt counts up from 1, skipped ones not counted); a retry first sends
 * `step_reset` through the sink. A non-retryable failure or an exhausted ladder -> `RunError`;
 * except that the agent's own model failing to resolve as `agent.model_unavailable` (gone from the
 * list, disabled since the agent was saved, its provider not configured in the org: spec B §5.3)
 * goes straight to `agent.fallback` when there is one, without the same-model retry.
 */
export async function ladder(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  runtime: Runtime,
  compaction: CompactionSettings,
  /** `promptCache.longTtl` for the run's organization: each rung picks its model's tier from it. */
  longTtl: boolean,
  tools: StepTools,
  wrapUpReason: WrapUpReason | null,
  streamed: { text: string },
): Promise<{ outcome: StreamOutcome; ref: ModelRef }> {
  const { step, agent } = input;
  const turnReminder = resolveTurnReminder(wrapUpReason, step, input.maxSteps);
  const rungs: LadderRung[] = [
    { ref: agent.model, fallback: false },
    { ref: agent.model, fallback: false },
  ];
  if (agent.fallback) rungs.push({ ref: agent.fallback, fallback: true });

  const state: LadderState = {
    evs: events,
    last: undefined,
    mainUnavailable: false,
    skipToFallback: false,
    attempt: 0,
  };
  // hooks fire only for chat runs that have a registry (eval replays omit it, P-18)
  const scope = hookScope(deps.hooks, input);

  for (const rung of rungs) {
    if ((state.mainUnavailable || state.skipToFallback) && !rung.fallback) continue;
    if (state.last && !rung.fallback && !canRetrySameModel(deps, input, state.last)) continue;
    const result = await runRungAttempts({
      deps,
      input,
      state,
      rung,
      runtime,
      compaction,
      longTtl,
      tools,
      wrapUpReason,
      turnReminder,
      scope,
      streamed,
    });
    if (result !== null) return result;
  }
  const f = state.last as Failure;
  throw new RunError(f.code, f.message);
}
