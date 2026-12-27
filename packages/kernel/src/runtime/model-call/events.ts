import type { ContentBlock, ModelUsage } from "@capybara-hq/plugin-sdk";
import type { AppendEvent, EventLog } from "../../conversations/event-log.js";
import { type ConversationEvent, MEDIA_EXCLUDED_MAX_IDS } from "../../conversations/events.js";
import { latestSummary } from "../context/build.js";
import { overlongProjectSkills } from "../context/project-root.js";
import {
  permissionContextFailureKind,
  permissionContextKindOfCode,
} from "../permission-context-errors.js";
import { ExecutionRevoked } from "../run-execution.js";
import type { StepLog } from "../step-log.js";
import { budgetRunOf, subagentBudgetUsedUp } from "../subagents/limits.js";
import {
  idem,
  type ModelStepDeps,
  type ModelStepInput,
  type ModelStepResult,
  PermissionContextBeforeRequestError,
  READ_PAGE,
  RunError,
  TOOLS_AVAILABLE_AGAIN,
  TOOLS_UNAVAILABLE_PREFIX,
  type WrapUpReason,
} from "./types.js";

/**
 * The request boundary of one construction (spec B2): only when `deps.permissionContext` exists,
 * awaits its `beforeRequest` and returns the complete ordered log read once after it; undefined
 * without one (no call, no reread). A revoked execution keeps its identical `ExecutionRevoked`, an
 * abort its own error (the ladder turns it into `StepAborted`); every other failure of the
 * callback or the refresh is a {@link PermissionContextBeforeRequestError}.
 */
export async function permissionContextBoundary(
  deps: ModelStepDeps,
  input: ModelStepInput,
  attempt: number,
): Promise<ConversationEvent[] | undefined> {
  const port = deps.permissionContext;
  if (!port) return undefined;
  try {
    if (input.accountId === undefined) throw new PermissionContextBeforeRequestError("actor");
    await port.beforeRequest({
      orgId: input.orgId,
      conversationId: input.conversationId,
      runId: input.runId,
      accountId: input.accountId,
      step: input.step,
      signal: input.signal,
      attempt,
    });
    return await readAllEvents(deps.eventLog, input.conversationId);
  } catch (error) {
    if (error instanceof ExecutionRevoked || error instanceof PermissionContextBeforeRequestError)
      throw error;
    if (input.signal.aborted) throw error;
    const kind =
      error instanceof RunError
        ? (permissionContextKindOfCode(error.code) ?? "invalid")
        : permissionContextFailureKind(error);
    throw new PermissionContextBeforeRequestError(kind);
  }
}

/**
 * A sub-agent checks its budget again after a compaction call, so the step's own request is not a
 * second call over the cap (review M5; the loop checks before each step); the budget wrap-up is the
 * one call allowed over it.
 */
export async function budgetUsedUpAfterCompaction(
  deps: ModelStepDeps,
  input: ModelStepInput,
  wrapUpReason: WrapUpReason | null,
): Promise<boolean> {
  if (wrapUpReason === "budget" || input.parentRunId === undefined) return false;
  return subagentBudgetUsedUp(
    deps.db,
    deps.config,
    input.orgId,
    input.parent?.budgetRunId ?? (await budgetRunOf(deps.db, input.parentRunId)),
  );
}

/**
 * Project root spec §4.5: a project skill whose callable name `project:<name>` is longer than the
 * `Skill` schema takes is left out of the rendered list; said once, at the first step of the run
 * that recorded the `project_root` (the rendering itself is pure and logs nothing).
 */
export function logOverlongProjectSkills(
  deps: Pick<ModelStepDeps, "log">,
  input: Pick<ModelStepInput, "conversationId" | "runId">,
  events: readonly ConversationEvent[],
): void {
  const { conversationId, runId } = input;
  const recorded = events.findLast((e) => e.type === "project_root");
  if (recorded?.type !== "project_root" || recorded.runId !== runId) return;
  if (events.some((e) => e.type === "model_call" && e.runId === runId)) return;
  const names = overlongProjectSkills(recorded.payload);
  if (names.length === 0) return;
  deps.log.warn("project skills left out: their project:<name> is longer than Skill takes", {
    conversationId,
    runId,
    project: recorded.payload.project,
    skills: names,
  });
}

/**
 * Appends a model call's events (its reply or compaction outcome with its `usage`; also the usage
 * of a `WebFetch` extraction call, `tools/builtins/web/extract.ts`) in one transaction that also
 * owes the `usage.report` delivery of the usage events it newly wrote (transactional outbox spec
 * §8.1). For a sub-agent's run (`input.parentRunId`) that transaction also adds their tokens to the
 * budget run's `subagent_tokens_used` (sub-agents spec §8.3): a usage event already in the log (an
 * idempotent hit after a crash) adds nothing, so each call counts and is reported exactly once.
 */
export async function appendCounted(
  deps: {
    eventLog: Pick<EventLog, "notify">;
    stepLog: Pick<StepLog, "appendCounted" | "appendReported">;
  },
  input: {
    conversationId: string;
    parentRunId?: string | undefined;
    /** The run's budget window (agent map spec §6), when known; else the parent run's. */
    budgetRunId?: string | undefined;
    parent?: { budgetRunId?: string | undefined } | undefined;
  },
  events: AppendEvent[],
): Promise<ConversationEvent[]> {
  const { conversationId, parentRunId } = input;
  const budgetRunId = input.budgetRunId ?? input.parent?.budgetRunId;
  const out =
    parentRunId === undefined
      ? await deps.stepLog.appendReported(conversationId, events)
      : await deps.stepLog.appendCounted(
          conversationId,
          { parentRunId, ...(budgetRunId !== undefined && { budgetRunId }) },
          events,
        );
  if (out.toSeq !== null) await deps.eventLog.notify(conversationId, out.toSeq);
  return out.written;
}

/** The `hook_denied` of a `model.request` denial already logged for this run step (any attempt). */
export function stickyModelDenial(
  events: readonly ConversationEvent[],
  runId: string,
  step: number,
): Extract<ConversationEvent, { type: "hook_denied" }> | undefined {
  return events.findLast(
    (e): e is Extract<ConversationEvent, { type: "hook_denied" }> =>
      e.type === "hook_denied" &&
      e.runId === runId &&
      e.payload.mount === "model.request" &&
      e.payload.step === step,
  );
}

/** Idempotent hit: returns the result for an already-written `assistant_message` and its `usage`. */
export async function findExisting(
  eventLog: EventLog,
  conversationId: string,
  runId: string,
  step: number,
): Promise<ModelStepResult | null> {
  const msg = await eventLog.findByIdem(conversationId, idem.assistant(runId, step));
  if (msg?.type !== "assistant_message") return null;
  const u = await eventLog.findByIdem(conversationId, idem.usage(runId, step));
  const usage: ModelUsage | null =
    u?.type === "usage"
      ? {
          inputTokens: u.payload.inputTokens,
          outputTokens: u.payload.outputTokens,
          cacheReadTokens: u.payload.cacheReadTokens,
          cacheWriteTokens: u.payload.cacheWriteTokens,
        }
      : null;
  const { stopReason } = msg.payload;
  return {
    content: msg.payload.content as ContentBlock[],
    stopReason,
    reused: true,
    aborted: stopReason === "aborted",
    usage,
  };
}

/** Text of the latest tool-availability reminder (unavailable or recovered) in this run after the latest summary, or null. */
export function lastToolsReminder(events: ConversationEvent[], runId: string): string | null {
  const floor = latestSummary(events)?.payload.coversUpToSeq ?? Number.NEGATIVE_INFINITY;
  let text: string | null = null;
  for (const e of events) {
    if (
      e.seq > floor &&
      e.type === "reminder" &&
      e.runId === runId &&
      (e.payload.text.startsWith(TOOLS_UNAVAILABLE_PREFIX) ||
        e.payload.text === TOOLS_AVAILABLE_AGAIN)
    ) {
      text = e.payload.text;
    }
  }
  return text;
}

/** Reads all events of a conversation up to the current `last_seq`, in ascending seq order. A manual compact run reads it the same way. */
export async function readAllEvents(
  eventLog: Pick<EventLog, "readAfter">,
  conversationId: string,
): Promise<ConversationEvent[]> {
  const out: ConversationEvent[] = [];
  let after = 0;
  for (;;) {
    const page = await eventLog.readAfter(conversationId, after, READ_PAGE);
    out.push(...page);
    const last = page.at(-1);
    if (page.length < READ_PAGE || !last) return out;
    after = last.seq;
  }
}

/**
 * Appends one event and merges it into the step's local event list (an idempotent hit already in
 * the list is not added twice). The gap merge is {@link mergeWritten}'s: events written elsewhere
 * after `readAll` have a lower seq than this one, and a list that skipped them would claim to
 * include them through the request's `toSeq`.
 */
export async function appendLocal(
  eventLog: EventLog,
  conversationId: string,
  events: ConversationEvent[],
  event: AppendEvent,
): Promise<ConversationEvent[]> {
  const [written] = await eventLog.append(conversationId, [event]);
  if (!written) return events;
  return mergeWritten(eventLog, conversationId, events, [written]);
}

/**
 * Merges events we just wrote into the step's local list, reading any gap first (the guarantee
 * {@link appendLocal} gives): another writer may have appended an event between the local maximum
 * and a seq we wrote, and a request built from a list that skipped it would claim (through its
 * `toSeq`) to include an event it does not carry. Idempotent hits already in the list are not added
 * twice; the result is ordered by seq.
 */
export async function mergeWritten(
  eventLog: Pick<EventLog, "readAfter">,
  conversationId: string,
  events: ConversationEvent[],
  written: readonly ConversationEvent[],
): Promise<ConversationEvent[]> {
  const fresh = written
    .filter((w) => !events.some((e) => e.seq === w.seq))
    .sort((a, b) => a.seq - b.seq);
  if (fresh.length === 0) return events;
  const out = [...events];
  let after = events.reduce((m, e) => Math.max(m, e.seq), 0);
  for (const w of fresh) {
    while (w.seq > after + 1) {
      const page = await eventLog.readAfter(
        conversationId,
        after,
        Math.min(READ_PAGE, w.seq - after - 1),
      );
      const inGap = page.filter((e) => e.seq > after && e.seq < w.seq);
      out.push(...inGap);
      const last = inGap.at(-1);
      if (!last || inGap.length < page.length) break;
      after = last.seq;
    }
    out.push(w);
    after = w.seq;
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/**
 * Raw estimate vs. actual input tokens of the most recent successful step call: latest step `usage`
 * paired with the nearest preceding `model_call`. Actual input is
 * `inputTokens + cacheReadTokens + cacheWriteTokens` (`inputTokens` is only the uncached portion;
 * see plugin-sdk `ModelUsage`); using `inputTokens` alone would pin calibration to the floor under
 * heavy cache hits and prevent compaction from triggering.
 */
export function lastActual(
  events: ConversationEvent[],
): { estimate: number; inputTokens: number } | null {
  let usage: (ConversationEvent & { type: "usage" }) | undefined;
  // compaction calls have their own request (not a model_call): only step usage calibrates
  for (const e of events) if (e.type === "usage" && e.payload.purpose === undefined) usage = e;
  if (!usage) return null;
  let estimate: number | undefined;
  for (const e of events) {
    if (e.seq >= usage.seq) break;
    if (e.type === "model_call") estimate = e.payload.request.estimatedInputTokens;
  }
  if (estimate === undefined) return null;
  const { inputTokens, cacheReadTokens, cacheWriteTokens } = usage.payload;
  return { estimate, inputTokens: inputTokens + cacheReadTokens + cacheWriteTokens };
}

/** Number of consecutive compaction failures since the latest `compaction_summary`. */
export function consecutiveCompactionFailures(events: ConversationEvent[]): number {
  let n = 0;
  for (const e of events) {
    if (e.type === "compaction_summary") n = 0;
    else if (e.type === "compaction_failed") n++;
  }
  return n;
}

/**
 * The ordinal of the next compaction of this run's `step`: 1 + the `compaction_summary` /
 * `compaction_failed` events the step already wrote (context compaction spec §4.4, revision
 * 2026-11-15). It keys the compaction's events (summary, failure, usage, hook denial), so every
 * compaction of a step writes its own, while a crash-retried compaction (nothing written yet) gets
 * the same keys again. The backoff keeps counting consecutive failures
 * ({@link consecutiveCompactionFailures}).
 */
export function compactionOrdinal(
  events: readonly ConversationEvent[],
  runId: string,
  step: number,
): number {
  let recorded = 0;
  for (const e of events) {
    if (e.runId !== runId) continue;
    if (e.type !== "compaction_summary" && e.type !== "compaction_failed") continue;
    if (e.payload.step === step) recorded++;
  }
  return recorded + 1;
}

/**
 * Records a provider rejection of a request carrying media in `media_excluded` events (at most
 * {@link MEDIA_EXCLUDED_MAX_IDS} ids per event) so subsequent requests render placeholders and the
 * conversation never gets stuck on the same attachment (derivable from the log).
 *
 * The reactive path merges the returned events into the step's local list and retries in the same
 * step (context compaction spec §4.4); the non-retryable path lets the run fail as before.
 */
export async function excludeMedia(
  deps: ModelStepDeps,
  input: ModelStepInput,
  attempt: number,
  ids: readonly string[],
): Promise<ConversationEvent[]> {
  const { conversationId, runId, step } = input;
  const events: AppendEvent[] = [];
  for (let i = 0; i < ids.length; i += MEDIA_EXCLUDED_MAX_IDS) {
    events.push({
      type: "media_excluded",
      runId,
      idemKey: idem.mediaExcluded(runId, step, attempt, i / MEDIA_EXCLUDED_MAX_IDS),
      payload: {
        attachmentIds: ids.slice(i, i + MEDIA_EXCLUDED_MAX_IDS),
        reason: "provider_rejected",
      },
    });
  }
  deps.log.warn("model provider rejected a request with media; excluding the attachments", {
    conversationId,
    runId,
    step,
    attachmentIds: ids,
  });
  return deps.eventLog.append(conversationId, events);
}
