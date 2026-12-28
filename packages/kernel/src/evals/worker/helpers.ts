import type { ContentBlock } from "@capybara-hq/plugin-sdk";
import { isModelError, isRetryableKind } from "@capybara-hq/plugin-sdk";
import { loadTemplates } from "../../agents/templates.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { ExtensionUnloadedError } from "../../extensions/inflight.js";
import { ModelBudgetRefused } from "../../models/budget-admission.js";
import type { LoopDeps } from "../../runtime/langgraph-loop.js";
import { MediaUnavailableError, RunError } from "../../runtime/model-call.js";
import { ModelRequestDenied, ProviderListError } from "../../runtime/providers.js";
import { runActive } from "../budget.js";
import { replyParts } from "../diff.js";
import type { judge } from "../judge.js";
import { userRequestOf } from "../plan.js";
import { type SubagentTemplateRef, subagentStartedOf } from "../reconstruct.js";
import type { RunReplayDeps } from "../run-replay.js";
import { type CaseSnapshot, toEvents } from "../snapshot.js";
import { Aborted, type Failure } from "./types.js";

/** Whether the provider plugin was unloaded mid-call (the error itself or its cause). */
export const isPluginUnloaded = (err: unknown): boolean =>
  err instanceof ExtensionUnloadedError ||
  (err instanceof Error && err.cause instanceof ExtensionUnloadedError);

/**
 * The loop deps of a full-run replay: the run's own step deps without anything live that a replay
 * must never trigger, then the replay's overrides. Model-request hooks are retained. Removed: other
 * hooks, sub-agent and compaction progress on a live stream, fork dispatch (run-replay passes the
 * recorded reports), the in-context summary's live snapshot and the live permission context
 * recorder (permission context replay spec B4): a replay gets only the recorded feeder
 * `overrides.permissionContext`, and none at all for a recording without markers.
 */
export function replayLoopDeps(
  stepDeps: LoopDeps,
  overrides: Parameters<RunReplayDeps["loop"]>[0],
): LoopDeps {
  const {
    db: _snapshot,
    hooks,
    loopGuard: _noLiveLoopGuard,
    subagentProgress: _noProgress,
    compactionProgress: _noCompactionProgress,
    skillForks: _noForks,
    permissionContext: _noLivePermissionContext,
    // a replay never reads a device for a streaming Write's base
    writeBase: _noWriteBase,
    // a replayed compaction summarizes the transcript (idle compaction spec §9.4): the replay
    // conversation has no live snapshot of its own
    liveSnapshot: _noLiveSnapshot,
    ...replayDeps
  } = stepDeps;
  // the object rest above copied `db` as a value: read it through the step deps' getter
  // instead, so the loop always resolves the context-aware handle
  return {
    ...replayDeps,
    ...(hooks !== undefined && { modelRequestHooks: hooks }),
    get db() {
      return stepDeps.db;
    },
    ...overrides,
  };
}

/** Classifies a replay error using the same error-code ladder as runtime execution. */
export function classify(err: unknown): Failure {
  if (err instanceof ModelBudgetRefused || err instanceof RunError) {
    return {
      retryable: false,
      code: err.code,
      message: err.message,
      ...(err.budgetDetail && { budget: err.budgetDetail }),
    };
  }
  if (err instanceof ModelRequestDenied) {
    return { retryable: false, code: err.code, message: err.message, denial: err.verdict };
  }
  if (isModelError(err)) {
    return {
      retryable: isRetryableKind(err.kind),
      code: `model.${err.kind}`,
      message: err.message,
      ...(err.retryAfterMs !== undefined && { retryAfterMs: err.retryAfterMs }),
    };
  }
  if (err instanceof MediaUnavailableError) {
    return { retryable: true, code: "run.storage_unavailable", message: err.message };
  }
  // Provider plugin unloaded/upgraded/reloaded mid-call: retryable like runtime so retries pick up the new instance
  if (isPluginUnloaded(err) || err instanceof ProviderListError) {
    return {
      retryable: true,
      code: "run.provider_unavailable",
      message: err instanceof Error ? err.message : String(err),
    };
  }
  if (err instanceof ApiError) {
    const code = err.code === "agent.model_unavailable" ? "run.model_unavailable" : err.code;
    return { retryable: false, code, message: err.message };
  }
  return {
    retryable: false,
    code: "run.provider_error",
    message: err instanceof Error ? err.message : String(err),
  };
}

/** Whether an error is a replay failure (recorded as result error); other errors are treated as crashes. */
export const isReplayFailure = (err: unknown): boolean =>
  isModelError(err) ||
  err instanceof RunError ||
  err instanceof ApiError ||
  err instanceof MediaUnavailableError ||
  err instanceof ProviderListError ||
  isPluginUnloaded(err);

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Aborted());
    const onAbort = () => {
      clearTimeout(t);
      reject(new Aborted());
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Formats a reply for the judge: tool calls (name and input) first, then text. */
function renderReply(toolCalls: { name: string; input: unknown }[], text: string): string {
  const calls = toolCalls.map((c) => `Tool call: ${c.name} ${JSON.stringify(c.input ?? null)}`);
  return [...calls, text].filter((x) => x.length > 0).join("\n");
}

/** Extracts one side (baseline or candidate) for the judge: step content blocks or run tool calls + final text. */
function sideOf(
  mode: "step" | "run",
  v: unknown,
): { toolCalls: { name: string; input: unknown }[]; text: string } {
  if (mode === "step") return replyParts((v as { content?: ContentBlock[] } | null)?.content ?? []);
  const r = v as {
    toolCalls?: { name: string; input: unknown }[];
    finalContent?: ContentBlock[];
  } | null;
  return { toolCalls: r?.toolCalls ?? [], text: replyParts(r?.finalContent ?? []).text };
}

/**
 * Builds judge input from the stored baseline and candidate (also used when resuming a pending
 * judge after a crash): user request is the latest user message before the call (or run start),
 * followed by rendered tool calls and text.
 */
export function judgeInputOf(
  s: CaseSnapshot,
  mode: "step" | "run",
  modelCallSeq: number | null,
  baseline: unknown,
  candidate: unknown,
  rubric: string | null,
): Parameters<typeof judge>[2] {
  const start = s.events.find((e) => e.runId === s.runId && e.type === "run_started");
  const before =
    mode === "step" && modelCallSeq !== null
      ? modelCallSeq
      : (start?.seq ?? Number.POSITIVE_INFINITY);
  const b = sideOf(mode, baseline);
  const c = sideOf(mode, candidate);
  return {
    userRequest: userRequestOf(s, before),
    baseline: renderReply(b.toolCalls, b.text),
    candidate: renderReply(c.toolCalls, c.text),
    rubric,
  };
}

/** Checks whether a result row is still running under the given execution claim. */
// org-filter: queue worker of cap-kernel-evals: resultId is a claimed result row of a queued eval run; no caller input reaches this query
export async function isResultHeld(
  db: KernelSchemaDb,
  resultId: string,
  claim: string,
): Promise<boolean> {
  const held = await db
    .selectFrom("eval_results")
    .select("id")
    .where("id", "=", resultId)
    .where("status", "=", "running")
    .where("claimed_by", "=", claim)
    .executeTakeFirst();
  return held !== undefined;
}

/** Pre-request guard for step replay: the run is still active and this execution still holds the claim. */
export async function mayRequest(
  db: KernelSchemaDb,
  runId: string,
  resultId: string,
  claim: string,
): Promise<"ok" | "inactive" | "lost"> {
  if (!(await runActive(db, runId))) return "inactive";
  return (await isResultHeld(db, resultId, claim)) ? "ok" : "lost";
}

/**
 * A plugin template's child case: the template's current version, which a new dispatch would use
 * (a template removed since gets version 0, so it always differs), with the platform template
 * whose content that is (absent: the org's own; a link or pin change under a copy's id changes
 * it). Undefined for other cases.
 */
export async function currentTemplate(
  db: KernelSchemaDb,
  s: CaseSnapshot,
): Promise<SubagentTemplateRef | undefined> {
  const t = subagentStartedOf(toEvents(s))?.template;
  if (t?.source !== "plugin" || t.id === undefined) return undefined;
  const row = (await loadTemplates(db, s.orgId, [t.id])).get(t.id);
  return {
    id: t.id,
    version: row?.version ?? 0,
    ...(row?.platformTemplateId !== undefined && { platformTemplateId: row.platformTemplateId }),
  };
}
