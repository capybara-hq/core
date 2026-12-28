import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { PurposeAttemptError } from "../../models/purposes.js";
import { evalDeniedAudit, type HookDenial } from "../../runtime/hook-calls.js";
import { runActive, usageTokens } from "../budget.js";
import type { EvalJobData } from "../jobs.js";
import { JUDGE_PROVIDER_UNAVAILABLE, judge } from "../judge.js";
import type { CaseSnapshot } from "../snapshot.js";
import { judgeInputOf, sleep } from "./helpers.js";
import {
  Aborted,
  EVAL_MAX_RETRIES,
  type EvalWorkerDeps,
  type EvalWorkerStore,
  type Grading,
  RETRY_DELAYS_MS,
} from "./types.js";

type JudgeVerdict = Awaited<ReturnType<typeof judge>>;

type JudgeAttemptOutcome =
  | { status: "verdict"; verdict: JudgeVerdict; denial?: HookDenial }
  | { status: "capped" | "inactive" };

// org-filter: queue worker of cap-kernel-evals: resultId is a claimed result row of a queued eval run; no caller input reaches this query
async function skipJudgeResult(db: KernelSchemaDb, resultId: string): Promise<void> {
  await db
    .updateTable("eval_results")
    .set({ judge_status: "skipped", updated_at: sql`now()` })
    .where("id", "=", resultId)
    .where("judge_status", "=", "pending")
    .execute();
}

function formatJudgeStored(v: JudgeVerdict): object {
  if (!("error" in v)) return v;
  return {
    error: v.error,
    ...(v.message && { message: v.message }),
    ...(v.budget && { budget: v.budget }),
    ...(v.provider !== undefined && { provider: v.provider }),
    ...(v.model !== undefined && { model: v.model }),
  };
}

async function runJudgeWithRetries(
  deps: EvalWorkerDeps,
  store: EvalWorkerStore,
  data: EvalJobData,
  resultId: string,
  signal: AbortSignal,
  input: Parameters<typeof judge>[2],
): Promise<JudgeAttemptOutcome> {
  let denial: HookDenial | undefined;
  for (let attempt = 0; ; attempt++) {
    let v: JudgeVerdict;
    try {
      v = await judge(
        {
          purposes: deps.purposes,
          hooks: deps.replay.hooks,
          onDenied: async (verdict) => {
            denial = verdict;
          },
          maxOutputTokens: deps.config.get().evals.judgeMaxOutputTokens,
          budgetSite: { evalRunId: data.runId },
        },
        data.orgId,
        input,
        signal,
      );
    } catch (err) {
      // Judge request already sent before abort: bill its estimated tokens like failed replay attempts
      if (err instanceof PurposeAttemptError) {
        await store.consumeDirectUsage(data.orgId, data.runId, err.tokens, err, err.usage);
      }
      if (signal.aborted) throw new Aborted();
      throw err;
    }
    // Provider plugin unloaded/upgraded mid-judge: bill the failed attempt and retry while the run is active
    if (!("error" in v) || v.error !== JUDGE_PROVIDER_UNAVAILABLE || attempt >= EVAL_MAX_RETRIES) {
      return { status: "verdict", verdict: v, ...(denial && { denial }) };
    }
    const { capped } = await store.consumeDirectUsage(data.orgId, data.runId, v.tokens, v, v.usage);
    if (capped || !(await runActive(deps.db, data.runId))) {
      await skipJudgeResult(deps.db, resultId);
      return { status: capped ? "capped" : "inactive" };
    }
    await sleep(RETRY_DELAYS_MS[attempt] ?? 4000, signal);
  }
}

/**
 * Resumes a pending judge for a result already marked `done` (e.g. after a crash or shutdown before
 * judging). Re-claims the row under the current claim without re-sending the candidate request.
 */
// org-filter: queue worker of cap-kernel-evals: resultId is a result row of a queued eval run; no caller input reaches this query
export async function judgeLeftover(
  deps: EvalWorkerDeps,
  store: EvalWorkerStore,
  data: EvalJobData,
  resultId: string,
  claim: string,
  signal: AbortSignal,
  s: CaseSnapshot,
  mode: "step" | "run",
  grade: Grading,
): Promise<"ok" | "capped" | "inactive" | "lost"> {
  const row = await deps.db
    .updateTable("eval_results")
    .set({ claimed_by: claim, updated_at: sql`now()` })
    .where("id", "=", resultId)
    .where("status", "=", "done")
    .where("judge_status", "=", "pending")
    .returning(["model_call_seq", "baseline", "candidate"])
    .executeTakeFirst();
  if (!row) return "lost";
  const seq = row.model_call_seq === null ? null : Number(row.model_call_seq);
  return judgeResult(
    deps,
    store,
    data,
    resultId,
    claim,
    signal,
    judgeInputOf(s, mode, seq, row.baseline, row.candidate, grade.rubric),
  );
}

/**
 * Executes the judge for a `done` result with `judge_status = 'pending'`:
 * - Inactive run -> mark judge `skipped` without sending a request.
 * - Bill usage unconditionally (the request was sent), then persist the verdict only while still
 *   claimed and pending. Judge failures do not trip the consecutive-error breaker.
 */
export async function judgeResult(
  deps: EvalWorkerDeps,
  store: EvalWorkerStore,
  data: EvalJobData,
  resultId: string,
  claim: string,
  signal: AbortSignal,
  input: Parameters<typeof judge>[2],
): Promise<"ok" | "capped" | "inactive"> {
  if (!(await runActive(deps.db, data.runId))) {
    await skipJudgeResult(deps.db, resultId);
    return "inactive";
  }
  await deps.runReplay.hooks?.beforeJudge?.(data.runId);
  const outcome = await runJudgeWithRetries(deps, store, data, resultId, signal, input);
  if (outcome.status !== "verdict") return outcome.status;
  const { verdict: v, denial } = outcome;
  const tokens = "error" in v ? v.tokens : usageTokens(v.usage);
  const { capped } = await store.consumeDirectUsage(data.orgId, data.runId, tokens, v, v.usage);
  const stored = formatJudgeStored(v);
  const entry = denial && evalDeniedAudit({ ...data, resultId, evaluation: "judge" }, denial);
  await store.writeJudgeResultIn(resultId, claim, stored, "error" in v ? "error" : "done", entry);
  if (signal.aborted) throw new Aborted();
  return capped ? "capped" : "ok";
}
