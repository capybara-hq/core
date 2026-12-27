import type { ContentBlock } from "@capybara-hq/plugin-sdk";
import type { UnavailableTool } from "../../tools/registry.js";
import { toolSetChange } from "../context/tool-changes.js";
import { hookScope } from "../hook-calls.js";
import { maybeCompact } from "./compaction.js";
import {
  appendCounted,
  appendLocal,
  budgetUsedUpAfterCompaction,
  findExisting,
  lastToolsReminder,
  logOverlongProjectSkills,
  readAllEvents,
  stickyModelDenial,
} from "./events.js";
import { ladder } from "./ladder.js";
import { resolveAgentTools, stepToolsOf } from "./request.js";
import {
  BUDGET_STOP,
  BudgetUsedUp,
  idem,
  type ModelStepDeps,
  type ModelStepInput,
  type ModelStepResult,
  modelDeniedText,
  RunError,
  StepAborted,
  type StepTools,
  TOOLS_AVAILABLE_AGAIN,
  toolsUnavailableReminder,
  type WrapUpReason,
} from "./types.js";

/**
 * One model step: idempotency check -> read event log -> compaction -> trailing reminders ->
 * request build -> streaming (with idle watchdog) -> degradation ladder -> persist events.
 * Everything model-visible is logged first (`model_call` / `reminder` / `compaction_summary`), so
 * every request can be reconstructed from the log.
 */
export function runModelStep(deps: ModelStepDeps, input: ModelStepInput): Promise<ModelStepResult> {
  return runStep(deps, input, null);
}

/**
 * Single final wrap-up turn called when the run reaches its step limit. Writes a trailing wrap-up
 * `reminder`; keeps the resolved tool declarations (some providers require declared tools when
 * history contains tool calls, and it preserves the prompt cache prefix) with `toolChoice: "none"`
 * so the model can only reply with text. Shares idempotency, fallback, and abort handling with
 * {@link runModelStep}.
 *
 * `reason: "budget"`: a sub-agent whose tree used its token budget makes this one call to hand back
 * what it found (sub-agents spec §8.3); it is not stopped by the budget again (one call over).
 */
export function runFinalWrapUp(
  deps: ModelStepDeps,
  input: ModelStepInput,
  reason: WrapUpReason = "max_steps",
): Promise<ModelStepResult> {
  return runStep(deps, input, reason);
}

function resolveToolsAvailabilityReminder(
  wrapUp: boolean,
  unavailable: readonly UnavailableTool[],
  last: string | null,
): string | null {
  // List unavailable tools when any are missing; if previously listed and now recovered, state
  // recovery so stale unavailability is not left as the latest reminder (skipped on wrap-up turns).
  if (wrapUp) return null;
  if (unavailable.length > 0) return toolsUnavailableReminder(unavailable);
  if (last !== null) return TOOLS_AVAILABLE_AGAIN;
  return null;
}

async function runStep(
  deps: ModelStepDeps,
  input: ModelStepInput,
  /** The final call's reason, or null for an ordinary step. */
  wrapUpReason: WrapUpReason | null,
): Promise<ModelStepResult> {
  const wrapUp = wrapUpReason !== null;
  const { conversationId, runId, step, signal, sink } = input;
  const existing = await findExisting(deps.eventLog, conversationId, runId, step);
  if (existing) {
    // a crash between the assistant_message and clearing its draft leaves one behind
    sink({ kind: "step_end", runId, step });
    return existing;
  }

  const runtime = deps.config.get().runtime;
  /** Text already streamed in the current attempt; written into the aborted assistant_message on abort. */
  const streamed = { text: "" };
  try {
    if (signal.aborted) throw new StepAborted();
    let events = await readAllEvents(deps.eventLog, conversationId);
    // an earlier execution of this run already sent this step (it streamed, then crashed or was
    // handed over): this one starts at offset 0, so viewers drop that attempt's draft first
    if (
      events.some((e) => e.type === "model_call" && e.runId === runId && e.payload.step === step)
    ) {
      sink({ kind: "step_reset", runId, step });
    }
    logOverlongProjectSkills(deps, input, events);
    // sticky (M-4): a model.request denial already logged for this step (any attempt, e.g. a crash
    // after recording it) is final: fail the same way, before compaction or any model call. Read from
    // the events just loaded, so it costs no query (M-2).
    if (hookScope(deps.hooks, input)) {
      const prior = stickyModelDenial(events, runId, step);
      if (prior) {
        throw new RunError(
          "run.hook_denied",
          modelDeniedText(prior.payload.plugin, prior.payload.reason),
        );
      }
    }
    // Resolve live on every step (connector/plugin state can change between steps) and record the
    // result in model_call; wrap-up calls carry tools as well. A skills catalog snapshot (Ruling
    // M17, even empty) or a user skill invocation in the log offers `Skill` (see skillLoadOffered).
    const resolved = await resolveAgentTools(deps, input, events);
    const tools: StepTools = stepToolsOf(resolved, input, deps);
    const beforeCompaction = events.length;
    // the org's effective compaction and prompt cache settings, once for this step (org >
    // platform > built-in)
    const { compaction, promptCache } = await deps.compactionSettings.resolveStep(input.orgId);
    events = await maybeCompact(deps, input, events, runtime, compaction, tools);
    // a sub-agent checks its budget again after a compaction call, so the step's own request is
    // not a second call over the cap (review M5; the loop checks before each step); the budget
    // wrap-up is the one call allowed over it
    if (
      events.length !== beforeCompaction &&
      (await budgetUsedUpAfterCompaction(deps, input, wrapUpReason))
    ) {
      return BUDGET_STOP;
    }

    // the tool set changed since the previous request (an extension switched on, a sub-agent
    // roster added): tell the model before this request (tool naming spec §9.1). Keyed by the new
    // set, so a retried step finds it in the log (previousToolSet applies it) and writes nothing
    const toolKeys = resolved.tools.map((t) => t.key);
    const change = toolSetChange(events, toolKeys);
    if (change !== null) {
      events = await appendLocal(deps.eventLog, conversationId, events, {
        type: "tools_changed",
        runId,
        idemKey: idem.toolsChanged(runId, step, toolKeys),
        payload: { step, ...change },
      });
    }

    const last = lastToolsReminder(events, runId);
    const text = resolveToolsAvailabilityReminder(wrapUp, resolved.unavailable, last);
    if (text !== null && last !== text) {
      // Skip writing when the latest visible reminder of this kind in the run has identical text.
      events = await appendLocal(deps.eventLog, conversationId, events, {
        type: "reminder",
        runId,
        idemKey: idem.toolsUnavailable(runId, step),
        payload: { step, text },
      });
    }

    let laddered: Awaited<ReturnType<typeof ladder>>;
    try {
      laddered = await ladder(
        deps,
        input,
        events,
        runtime,
        compaction,
        promptCache.longTtl,
        tools,
        wrapUpReason,
        streamed,
      );
    } catch (e) {
      // a forced compaction inside the ladder used up a sub-agent's budget (the same check as
      // after the proactive compaction above)
      if (e instanceof BudgetUsedUp) return BUDGET_STOP;
      throw e;
    }
    const { outcome, ref } = laddered;
    // assistant_message and usage in one append = one transaction, which also owes the usage's
    // usage.report delivery (transactional outbox spec §8.1)
    await appendCounted(deps, input, [
      {
        type: "assistant_message",
        runId,
        idemKey: idem.assistant(runId, step),
        payload: { step, content: outcome.content, stopReason: outcome.stopReason },
      },
      {
        type: "usage",
        runId,
        idemKey: idem.usage(runId, step),
        payload: { step, provider: ref.provider, model: ref.model, ...outcome.usage },
      },
    ]);
    sink({ kind: "step_end", runId, step });
    return {
      content: outcome.content,
      stopReason: outcome.stopReason,
      reused: false,
      aborted: false,
      usage: outcome.usage,
    };
  } catch (e) {
    if (!(e instanceof StepAborted)) throw e;
    // Aborted: persist already-streamed text as an aborted message; when nothing was streamed,
    // persist content as [] (omitted when rebuilding subsequent requests).
    const content: ContentBlock[] =
      streamed.text === "" ? [] : [{ type: "text", text: streamed.text }];
    await deps.eventLog.append(conversationId, [
      {
        type: "assistant_message",
        runId,
        idemKey: idem.assistant(runId, step),
        payload: { step, content, stopReason: "aborted" },
      },
    ]);
    sink({ kind: "step_end", runId, step });
    return { content, stopReason: "aborted", reused: false, aborted: true, usage: null };
  }
}
