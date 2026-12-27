import { type InputForm, validateInputForm } from "@capybara-hq/plugin-sdk";
import type { ReviewRecord } from "../../conversations/events.js";
import type { WaitingFor } from "../../runtime/loop.js";
import {
  type QuestionAskInput,
  type QuestionRecord,
  TooManyWatchedWaitsError,
} from "../questions.service.js";
import type { ResolvedTool } from "../registry.js";
import { inputWait } from "./helpers.js";
import {
  invalidFormText,
  MAX_INPUT_ROUNDS,
  MAX_INPUT_STATE_BYTES,
  stateTooLargeText,
  TOO_MANY_INPUT_REQUESTS_TEXT,
  TOO_MANY_WATCHED_WAITS_TEXT,
  watchWithoutWatcherText,
} from "./messages.js";
import type { PipelineRuntime, ServiceBlocked, ToolStepContext } from "./types.js";

/**
 * A handler returned `input_required`: past the round limit, an invalid form
 * (`validateInputForm`), or an oversized state is an error text for the model; otherwise an
 * input request is made (writing `question_asked`) and its wait returned.
 */
export async function askToolInput(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  callId: string,
  toolKey: string,
  attempt: number,
  req: {
    form: InputForm;
    state: unknown;
    blocked?: ServiceBlocked;
    review?: ReviewRecord;
    open?: { plugin: string; contribution: string; item?: string };
    /** A plugin tool's `InputRequired.watch`, unchecked. */
    watch?: unknown;
    /** The asking tool's source (a watched wait needs its registered watcher). */
    source?: ResolvedTool["source"];
  },
): Promise<WaitingFor | string> {
  if (attempt > MAX_INPUT_ROUNDS) return TOO_MANY_INPUT_REQUESTS_TEXT;
  const problems = validateInputForm(req.form);
  if (problems.length > 0) return invalidFormText(toolKey, problems);
  const watch = validateWatchInput(runtime, ctx, toolKey, req.watch, req.source);
  if (typeof watch === "string") return watch;

  const stateJson = serializeInputState(req.state);
  if (stateJson === undefined) return `Tool ${toolKey} returned input state that is not JSON.`;
  if (Buffer.byteLength(stateJson, "utf8") > MAX_INPUT_STATE_BYTES) {
    return stateTooLargeText(toolKey);
  }
  let q: QuestionRecord;
  try {
    q = await runtime.deps.questions.ask({
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      step: ctx.step,
      callId,
      attempt,
      toolKey,
      form: req.form,
      state: JSON.parse(stateJson) as unknown,
      ...(req.open !== undefined && { open: req.open }),
      // Kept for the call's result, which a later round writes.
      ...((req.review !== undefined || req.blocked !== undefined) && {
        carried: {
          ...(req.review !== undefined && { review: req.review }),
          ...(req.blocked !== undefined && { blocked: req.blocked }),
        },
      }),
      ...(watch !== undefined && { watch }),
    });
  } catch (e) {
    if (e instanceof TooManyWatchedWaitsError) return TOO_MANY_WATCHED_WAITS_TEXT;
    throw e;
  }
  return inputWait(q);
}

function validateWatchInput(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  toolKey: string,
  rawWatch: unknown,
  source: ResolvedTool["source"] | undefined,
): QuestionAskInput["watch"] | string {
  if (rawWatch === undefined) return undefined;
  if (source === undefined || runtime.deps.registry.watcher(source) === undefined) {
    return watchWithoutWatcherText(toolKey);
  }
  const deadlineMs = (rawWatch as { deadlineMs?: unknown } | null)?.deadlineMs;
  if (typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
    return invalidFormText(toolKey, [
      "watch.deadlineMs must be a positive integer number of milliseconds",
    ]);
  }
  return {
    deadlineMs,
    accountId: ctx.accountId,
    // Fixed for the wait: each poll builds the watcher's context with them.
    facts: {
      role: ctx.role,
      rootConversationId: ctx.parent?.rootConversationId ?? ctx.conversationId,
      unattended: ctx.unattended != null,
    },
  };
}

function serializeInputState(state: unknown): string | undefined {
  try {
    return JSON.stringify(state ?? null);
  } catch {
    return undefined;
  }
}
