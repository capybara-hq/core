import {
  type Logger,
  ModelError,
  type ModelStreamEvent,
  type ModelUsage,
  validateCacheWriteByTtl,
} from "@capybara-hq/plugin-sdk";
import { writeBaseViewOf, writeBaseWatcher } from "../write-base.js";
import {
  type ModelStepDeps,
  type ModelStepInput,
  StepAborted,
  type StepTools,
  type StreamOutcome,
} from "./types.js";

/**
 * The `Write` base watcher of one stream attempt (streaming tool input spec §4.1), or none: only a
 * chat or sub-agent run with a reader gets one (an eval replay never reads a device). Its reads
 * stop when `stop` fires or the run aborts; a base found in time goes out as `tool_base`.
 */
export function baseWatcher(
  deps: Pick<ModelStepDeps, "writeBase" | "writeBaseSettleMs" | "log">,
  input: Pick<
    ModelStepInput,
    "conversationId" | "runId" | "step" | "signal" | "sink" | "conversationKind"
  >,
  tools: Pick<StepTools, "list">,
  stop: AbortSignal,
  model: { provider: string; model: string },
): ReturnType<typeof writeBaseWatcher> | undefined {
  const reader = deps.writeBase;
  const kind = input.conversationKind;
  if (reader === undefined || (kind !== "chat" && kind !== "subagent")) return undefined;
  const { conversationId, runId, step, sink } = input;
  // abort-any(short): roots are the run's signals and a per-attempt stop controller
  return writeBaseWatcher({
    reader,
    // the resolved tools carry their source (`ResolvedTool`): only the builtin Write reads
    inputViewOf: (name) => writeBaseViewOf(tools.list, name),
    emit: (callId, base) =>
      sink({
        kind: "tool_base",
        runId,
        step,
        callId,
        text: base.text,
        sha256: base.sha256,
        ...(base.guess !== undefined && { guess: base.guess }),
      }),
    verdict: (callId, confirmed) =>
      sink({ kind: "tool_base_verdict", runId, step, callId, confirmed }),
    conversationId,
    model: { provider: model.provider, model: model.model },
    signal: AbortSignal.any([input.signal, stop]),
    log: deps.log,
    ...(deps.writeBaseSettleMs !== undefined && { settleMs: deps.writeBaseSettleMs }),
  });
}

/** Abortable delay for an in-process model call timer (cleared on completion); abort throws StepAborted. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new StepAborted());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new StepAborted());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Characters one streamed delta carries, for the idle and size accounting of a stream. */
export function deltaChars(ev: Exclude<ModelStreamEvent, { type: "message_complete" }>): number {
  switch (ev.type) {
    case "text_delta":
    case "thinking_delta":
      return ev.text.length;
    case "tool_call_delta":
      return ev.input.length;
    case "tool_call_start":
      return 0;
  }
}

/**
 * The provider's usage as the kernel records it: a `cacheWriteByTtl` that fails
 * `validateCacheWriteByTtl` is dropped with a warn (the rest of the usage stays), so the `usage`
 * event's schema never rejects a call the model already answered.
 */
export function trustedUsage(
  usage: ModelUsage,
  model: string,
  log?: Pick<Logger, "warn">,
): ModelUsage {
  if (usage.cacheWriteByTtl === undefined) return usage;
  const problem = validateCacheWriteByTtl(usage);
  if (problem === null) return usage;
  log?.warn("invalid cacheWriteByTtl from the provider; dropped", { model, problem });
  const { cacheWriteByTtl: _dropped, ...rest } = usage;
  return rest;
}

/**
 * Consumes one model stream with an idle watchdog: exceeding `idleMs` between events aborts the
 * local signal and throws `ModelError("timeout")`. An external `signal` abort throws `StepAborted`.
 * Every `next()` races against the stop signal so an unresponsive provider cannot hang the step.
 * Shared by the runtime, single-step eval replays (`evals/step-replay.ts`), and eval judges.
 * Usage passes through {@link trustedUsage}, so a malformed `cacheWriteByTtl` never fails a call
 * after the model replied.
 */
export async function consumeModelStream(
  stream: (signal: AbortSignal) => AsyncIterable<ModelStreamEvent>,
  model: string,
  idleMs: number,
  signal: AbortSignal,
  onDelta: (ev: Exclude<ModelStreamEvent, { type: "message_complete" }>) => void,
  /** Where a dropped `cacheWriteByTtl` is reported. */
  log?: Pick<Logger, "warn">,
): Promise<StreamOutcome> {
  if (signal.aborted) throw new StepAborted();
  const local = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(new StepAborted());
  });
  stopped.catch(() => {});
  const halt = () => {
    if (local.signal.aborted) return;
    local.abort();
    stop();
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      halt();
    }, idleMs);
  };
  signal.addEventListener("abort", halt, { once: true });

  let it: AsyncIterator<ModelStreamEvent> | undefined;
  try {
    arm();
    it = stream(local.signal)[Symbol.asyncIterator]();
    for (;;) {
      const next = it.next();
      next.catch(() => {});
      const r = await Promise.race([next, stopped]);
      if (r.done) break;
      arm();
      const ev = r.value;
      if (ev.type === "message_complete") {
        return {
          content: ev.content,
          stopReason: ev.stopReason,
          usage: trustedUsage(ev.usage, model, log),
        };
      }
      onDelta(ev);
    }
    throw new ModelError("server", "Model stream ended without message_complete");
  } catch (err) {
    if (signal.aborted) throw new StepAborted();
    if (timedOut) {
      throw new ModelError("timeout", `Model stream idle for more than ${idleMs}ms`, {
        cause: err,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", halt);
    // Notify the generator to clean up on any early exit (complete, error, timeout, abort)
    // without awaiting, so an unresponsive provider cannot block teardown.
    it?.return?.()?.catch(() => {});
  }
}
