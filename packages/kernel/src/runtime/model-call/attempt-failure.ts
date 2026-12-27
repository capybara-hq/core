import { ApiError } from "../../errors.js";
import { ModelBudgetRefused } from "../../models/budget-admission.js";
import { fireObserve } from "../hook-calls.js";
import { ProviderListError } from "../providers.js";
import { ExecutionRevoked } from "../run-execution.js";
import type { AttemptTracking, LadderRung, LadderState, RungFixupState } from "./attempt.js";
import { classify, REJECTS_MEDIA } from "./classify.js";
import { excludeMedia, mergeWritten } from "./events.js";
import {
  BudgetUsedUp,
  type Failure,
  type ModelHookScope,
  type ModelStepDeps,
  type ModelStepInput,
  NoReactiveTrim,
  PermissionContextBeforeRequestError,
  RunError,
  StepAborted,
} from "./types.js";

async function handleContextOverflow(
  deps: ModelStepDeps,
  input: ModelStepInput,
  state: LadderState,
  rung: LadderRung,
  fixup: RungFixupState,
  sentMedia: string[],
  f: Failure,
): Promise<"continue" | "break"> {
  const { conversationId, runId, step, agent } = input;
  // reactive fix-ups, one of each per rung (context compaction spec §4.4). Each retries this
  // rung in the same step, so it consumes one attempt.
  if (sentMedia.length > 0 && !fixup.mediaFixup) {
    fixup.mediaFixup = true;
    // record the rejection and merge it in: the retry rebuilds from the log and the bytes
    // become "rejected" placeholders. A failed write cannot change the log, so retrying
    // the same bytes would overflow again: skip the media retry and fall through to the
    // forced compaction instead.
    let recorded = false;
    try {
      state.evs = await mergeWritten(
        deps.eventLog,
        conversationId,
        state.evs,
        await excludeMedia(deps, input, state.attempt, sentMedia),
      );
      recorded = true;
    } catch (e) {
      deps.log.warn("cannot record media_excluded", { conversationId, runId, step, err: e });
    }
    if (recorded) {
      state.last = f;
      fixup.sameRung = true;
      return "continue";
    }
  }
  if (!fixup.compactFixup) {
    fixup.compactFixup = true;
    fixup.forceCompact = true;
    state.last = f;
    fixup.sameRung = true;
    return "continue";
  }
  if (!fixup.trimFixup) {
    fixup.trimFixup = true;
    fixup.trimPending = true;
    state.last = f;
    fixup.sameRung = true;
    return "continue";
  }
  // exhausted: a fallback model (a different window) is the only rung worth trying
  if (!rung.fallback && agent.fallback) {
    state.skipToFallback = true;
    state.last = f;
    return "break";
  }
  throw new RunError(f.code, f.message);
}

/**
 * Handles a failed model-call attempt inside the ladder, returning `"continue"` to retry the same
 * rung immediately (reactive overflow fix-up), `"break"` to advance to the next rung, or throwing
 * terminal / abort / revocation errors.
 */
export async function handleAttemptFailure(
  deps: ModelStepDeps,
  input: ModelStepInput,
  state: LadderState,
  rung: LadderRung,
  fixup: RungFixupState,
  tracking: AttemptTracking,
  scope: ModelHookScope,
  err: unknown,
): Promise<"continue" | "break"> {
  const { conversationId, runId, step, signal, agent } = input;
  // a revoked or replaced execution reaches the worker as the identical object, before the
  // abort and any classification (it must never write a stale terminal event)
  if (err instanceof ExecutionRevoked) throw err;
  if (err instanceof StepAborted) throw err;
  if (signal.aborted) throw new StepAborted();
  // the permission context boundary sent nothing: its named run error, no provider fallback
  if (err instanceof PermissionContextBeforeRequestError) throw err.toRunError();
  // a hook denial is final (not retried, not reclassified)
  if (err instanceof RunError) throw err;
  if (err instanceof ModelBudgetRefused)
    throw new RunError(err.code, err.message, err.budgetDetail);
  if (err instanceof BudgetUsedUp) throw err;
  if (err instanceof NoReactiveTrim) {
    // nothing was sent for this attempt: it takes no number, and the overflow that asked for
    // the trim is what the rung ends with (a fallback model, a different window, may remain)
    state.attempt--;
    if (!rung.fallback && agent.fallback) {
      state.skipToFallback = true;
      return "break";
    }
    const f = state.last as Failure;
    throw new RunError(f.code, f.message);
  }
  const f = classify(err);
  if (scope && deps.hooks && tracking.sentAt !== undefined) {
    fireObserve(
      deps.hooks,
      "model.response",
      {
        ...scope,
        purpose: "step",
        step,
        attempt: state.attempt,
        provider: rung.ref.provider,
        model: rung.ref.model,
        outcome: "failed",
        content: [],
        stopReason: null,
        usage: null,
        latencyMs: Date.now() - tracking.sentAt,
        errorCode: f.code,
      },
      signal,
      deps.log,
    );
  }
  deps.log.warn("model call attempt failed", {
    conversationId,
    runId,
    step,
    attempt: state.attempt,
    code: f.code,
    retryable: f.retryable,
    error: f.message,
  });
  // Only resolution failures can skip to the fallback here. If the provider was paused
  // after resolution, the invocation guard refuses the selected attempt without a fallback.
  if (
    !tracking.resolved &&
    !rung.fallback &&
    agent.fallback &&
    err instanceof ApiError &&
    !(err instanceof ProviderListError) &&
    err.code === "agent.model_unavailable"
  ) {
    state.mainUnavailable = true;
    state.last = f;
    return "break";
  }
  if (f.code === "model.context_overflow") {
    return handleContextOverflow(deps, input, state, rung, fixup, tracking.sentMedia, f);
  }
  if (!f.retryable) {
    if (REJECTS_MEDIA.has(f.code) && tracking.sentMedia.length > 0) {
      // recording the failure must not hide the original code: log only, and fail the run
      // with the original error as before
      try {
        await excludeMedia(deps, input, state.attempt, tracking.sentMedia);
      } catch (e) {
        deps.log.warn("cannot record media_excluded", { conversationId, runId, step, err: e });
      }
    }
    throw new RunError(f.code, f.message);
  }
  state.last = f;
  return "break";
}
