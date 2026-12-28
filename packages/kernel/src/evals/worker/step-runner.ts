import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { evalDeniedAudit } from "../../runtime/hook-calls.js";
import { runActive, usageTokens } from "../budget.js";
import { replyParts, structuralDiff } from "../diff.js";
import type { EvalJobData } from "../jobs.js";
import { type CaseSnapshot, replayableCalls } from "../snapshot.js";
import { ReplayAttemptError, replayStep, type resolveCandidate } from "../step-replay.js";
import { classify, judgeInputOf, mayRequest, sleep } from "./helpers.js";
import { judgeLeftover, judgeResult } from "./judge-runner.js";
import {
  Aborted,
  EVAL_MAX_RETRIES,
  type EvalWorkerDeps,
  type EvalWorkerStore,
  type Failure,
  type Grading,
  MAX_RETRY_AFTER_MS,
  type PendingEvalResult,
  RETRY_DELAYS_MS,
  UNFINISHED,
} from "./types.js";

type ReplayableCall = ReturnType<typeof replayableCalls>[number];
type ResolvedCandidate = ReturnType<typeof resolveCandidate>;
type StepReplayOutput = Awaited<ReturnType<typeof replayStep>>;

type StepExecOutcome =
  | { status: "ok"; result: StepReplayOutput }
  | { status: "failed"; failure: Failure }
  | { status: "lost" }
  | { status: "inactive" };

// org-filter: queue worker of cap-kernel-evals: resultId is a result row of a queued eval run; no caller input reaches this query
async function claimStepResult(
  db: KernelSchemaDb,
  resultId: string,
  claim: string,
): Promise<boolean> {
  const claimed = await db
    .updateTable("eval_results")
    .set({ status: "running", claimed_by: claim, updated_at: sql`now()` })
    .where("id", "=", resultId)
    .where("status", "in", [...UNFINISHED])
    .returning("id")
    .executeTakeFirst();
  return claimed !== undefined;
}

async function executeStepWithRetries(
  deps: EvalWorkerDeps,
  store: EvalWorkerStore,
  data: EvalJobData,
  resultId: string,
  claim: string,
  signal: AbortSignal,
  s: CaseSnapshot,
  call: ReplayableCall,
  resolved: ResolvedCandidate,
): Promise<StepExecOutcome> {
  for (let attempt = 0; ; attempt++) {
    // Re-check before every request (including retries) that the run is active and still claimed
    const may = await mayRequest(deps.db, data.runId, resultId, claim);
    if (may === "lost") return { status: "lost" };
    if (may === "inactive") return { status: "inactive" };
    try {
      const result = await replayStep(deps.replay, s, call, resolved, signal, {
        evalRunId: data.runId,
      });
      return { status: "ok", result };
    } catch (err) {
      // Request was already sent: bill estimated tokens unconditionally (may cap the run)
      if (err instanceof ReplayAttemptError) {
        await store.consumeDirectUsage(
          data.orgId,
          data.runId,
          err.tokens,
          resolved.model,
          err.usage,
        );
      }
      if (signal.aborted) throw new Aborted();
      const f = classify(err instanceof ReplayAttemptError ? err.cause : err);
      if (!f.retryable || attempt >= EVAL_MAX_RETRIES) {
        return { status: "failed", failure: f };
      }
      const wait = Math.min(f.retryAfterMs ?? RETRY_DELAYS_MS[attempt] ?? 4000, MAX_RETRY_AFTER_MS);
      await sleep(wait, signal);
    }
  }
}

async function persistStepOutcome(
  deps: EvalWorkerDeps,
  store: EvalWorkerStore,
  data: EvalJobData,
  resultId: string,
  claim: string,
  signal: AbortSignal,
  s: CaseSnapshot,
  callSeq: number,
  result: StepReplayOutput,
  grade: Grading,
): Promise<boolean> {
  const tokens = usageTokens(result.candidate.usage);
  const b = replyParts(result.baseline.content);
  const c = replyParts(result.candidate.content);
  const diff = structuralDiff(
    { ...b, stopReason: result.baseline.stopReason },
    { ...c, stopReason: result.candidate.stopReason },
  );
  const outcome = await store.writeStepResultIn(data, resultId, claim, result, diff, grade, tokens);
  // Lost claim: another execution took over this case, so stop here
  if (outcome === "lost") return true;
  if (outcome === "capped") {
    await store.skipCase(data);
    return true;
  }
  if (!grade.judge) return false;
  const j = await judgeResult(
    deps,
    store,
    data,
    resultId,
    claim,
    signal,
    judgeInputOf(s, "step", callSeq, result.baseline, result.candidate, grade.rubric),
  );
  if (j === "capped") {
    await store.skipCase(data);
    return true;
  }
  return false;
}

/** Runs one pending step result; returns true when the case loop should stop early. */
async function runSingleStepResult(
  deps: EvalWorkerDeps,
  store: EvalWorkerStore,
  data: EvalJobData,
  claim: string,
  signal: AbortSignal,
  s: CaseSnapshot,
  calls: Map<number, ReplayableCall>,
  resolved: ResolvedCandidate | null,
  r: PendingEvalResult,
  grade: Grading,
): Promise<boolean> {
  if (signal.aborted) throw new Aborted();
  if (!(await runActive(deps.db, data.runId))) {
    await store.skipCase(data);
    return true;
  }
  if (r.status === "done") {
    const j = await judgeLeftover(deps, store, data, r.id, claim, signal, s, "step", grade);
    if (j === "capped") {
      await store.skipCase(data);
      return true;
    }
    return false;
  }
  if (!(await claimStepResult(deps.db, r.id, claim))) return false;
  const call = calls.get(Number(r.model_call_seq));
  if (!resolved || !call) {
    const error = !resolved
      ? {
          code: "eval.definition_missing",
          message: "The agent version of this case is missing",
        }
      : {
          code: "eval.call_not_found",
          message: "The model call is not replayable in this snapshot",
        };
    return store.resultError(data, r.id, claim, error);
  }

  const exec = await executeStepWithRetries(
    deps,
    store,
    data,
    r.id,
    claim,
    signal,
    s,
    call,
    resolved,
  );
  if (exec.status === "lost") return true;
  if (exec.status === "inactive") {
    await store.skipCase(data);
    return true;
  }
  if (exec.status === "failed") {
    const f = exec.failure;
    const entry =
      f.denial && evalDeniedAudit({ ...data, resultId: r.id, evaluation: "step" }, f.denial);
    return store.resultError(
      data,
      r.id,
      claim,
      { code: f.code, message: f.message, ...(f.budget && { budget: f.budget }) },
      entry,
    );
  }
  return persistStepOutcome(
    deps,
    store,
    data,
    r.id,
    claim,
    signal,
    s,
    call.seq,
    exec.result,
    grade,
  );
}

/** Replays all unfinished step results of one case in model-call sequence order. */
export async function runStepCase(
  deps: EvalWorkerDeps,
  store: EvalWorkerStore,
  data: EvalJobData,
  claim: string,
  signal: AbortSignal,
  s: CaseSnapshot,
  resolved: ResolvedCandidate | null,
  pending: PendingEvalResult[],
  grade: Grading,
): Promise<void> {
  const calls = new Map(replayableCalls(s).map((c) => [c.seq, c]));
  for (const r of pending) {
    const stop = await runSingleStepResult(
      deps,
      store,
      data,
      claim,
      signal,
      s,
      calls,
      resolved,
      r,
      grade,
    );
    if (stop) return;
  }
}
