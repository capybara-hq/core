import { sql } from "kysely";
import { skipPendingJudges } from "../budget.js";
import type { EvalJobData } from "../jobs.js";
import { deleteEvalConversation } from "../run-replay.js";
import { type EvalWorkerDeps, UNFINISHED } from "./types.js";

/**
 * Marks remaining unfinished results of a case as `skipped`. Deletes any eval conversation left
 * with an unfinished run (`queued`/`running`) from a prior crash; conversations that already ended
 * (`run_aborted`/`run_finished`) are kept so the trajectory shows where execution stopped.
 */
// org-filter: queue worker of cap-kernel-evals: runId and caseId come from the kernel-written job payload; no caller input reaches these queries
export async function skipCaseResults(deps: EvalWorkerDeps, data: EvalJobData): Promise<void> {
  const db = deps.db;
  const left = await db
    .selectFrom("eval_results as er")
    .select(["er.id", "er.eval_conversation_id"])
    .where("er.run_id", "=", data.runId)
    .where("er.case_id", "=", data.caseId)
    .where("er.status", "in", [...UNFINISHED])
    .where("er.eval_conversation_id", "is not", null)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("runs")
          .select("runs.id")
          .whereRef("runs.conversation_id", "=", "er.eval_conversation_id")
          .where("runs.status", "in", ["queued", "running"]),
      ),
    )
    .execute();
  for (const r of left) {
    try {
      await deleteEvalConversation(deps.runReplay, r.eval_conversation_id as string);
      await db
        .updateTable("eval_results")
        .set({ eval_conversation_id: null })
        .where("id", "=", r.id)
        .execute();
    } catch (err) {
      deps.log.warn("cannot delete the unfinished eval conversation of a skipped case", {
        runId: data.runId,
        caseId: data.caseId,
        err,
      });
    }
  }
  await db
    .updateTable("eval_results")
    .set({ status: "skipped", updated_at: sql`now()` })
    .where("run_id", "=", data.runId)
    .where("case_id", "=", data.caseId)
    .where("status", "in", [...UNFINISHED])
    .execute();
  await skipPendingJudges(db, data.runId, data.caseId);
}

/**
 * Marks remaining unfinished results of a case as `error` after BullMQ declares the job failed
 * (stalled limit or attempts exhausted), cleans up leftover eval conversations, and recounts cases.
 */
// org-filter: queue worker of cap-kernel-evals: runId and caseId come from the kernel-written job payload; no caller input reaches these queries
export async function failCaseResults(
  deps: EvalWorkerDeps,
  data: EvalJobData,
  err: Error,
): Promise<void> {
  const stalled = /stalled/i.test(err.message);
  // Full-run replay: no further attempts will clean up the partial eval conversation
  const left = await deps.db
    .selectFrom("eval_results")
    .select("eval_conversation_id")
    .where("run_id", "=", data.runId)
    .where("case_id", "=", data.caseId)
    .where("status", "in", [...UNFINISHED])
    .where("eval_conversation_id", "is not", null)
    .execute();
  for (const r of left) {
    // Cleanup failures must not block recording the error (otherwise the run would stay stuck)
    try {
      await deleteEvalConversation(deps.runReplay, r.eval_conversation_id as string);
    } catch (e) {
      deps.log.warn("cannot delete the eval conversation of a failed eval job", {
        runId: data.runId,
        caseId: data.caseId,
        err: e,
      });
    }
  }
  await deps.db
    .updateTable("eval_results")
    .set({
      status: "error",
      error: JSON.stringify(
        stalled
          ? { code: "eval.stalled", message: "The replay was interrupted too many times" }
          : { code: "eval.internal", message: "The replay failed unexpectedly" },
      ),
      eval_conversation_id: null,
      updated_at: sql`now()`,
    })
    .where("run_id", "=", data.runId)
    .where("case_id", "=", data.caseId)
    .where("status", "in", [...UNFINISHED])
    .execute();
  // Results already done whose judge never finished: mark judge skipped while preserving the result
  await skipPendingJudges(deps.db, data.runId, data.caseId);
  await deps.budget.recountCases(data.runId);
}
