import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { runActive } from "../budget.js";
import { replyParts, structuralDiff } from "../diff.js";
import type { EvalJobData } from "../jobs.js";
import {
  type DriftReason,
  recordedRunRecoveryChanged,
  subagentCaseChanged,
} from "../reconstruct.js";
import { deleteEvalConversation, ReplayClaimLost, replayRun, runBaseline } from "../run-replay.js";
import type { CaseSnapshot } from "../snapshot.js";
import type { resolveCandidate } from "../step-replay.js";
import { classify, isReplayFailure, isResultHeld, judgeInputOf } from "./helpers.js";
import { judgeResult } from "./judge-runner.js";
import {
  Aborted,
  type EvalWorkerDeps,
  type EvalWorkerStore,
  type Grading,
  UNFINISHED,
} from "./types.js";

type ResolvedCandidate = ReturnType<typeof resolveCandidate>;
type RunReplayOutput = Awaited<ReturnType<typeof replayRun>>;

// org-filter: queue worker of cap-kernel-evals: resultId is a result row of a queued eval run; no caller input reaches this query
async function claimWholeResult(
  db: KernelSchemaDb,
  resultId: string,
  claim: string,
): Promise<{ eval_conversation_id: string | null } | undefined> {
  return db
    .updateTable("eval_results")
    .set({ status: "running", claimed_by: claim, updated_at: sql`now()` })
    .where("id", "=", resultId)
    .where("status", "in", [...UNFINISHED])
    .returning("eval_conversation_id")
    .executeTakeFirst();
}

// org-filter: queue worker of cap-kernel-evals: resultId is a claimed result row of a queued eval run; no caller input reaches this query
async function recordEvalConversation(
  db: KernelSchemaDb,
  resultId: string,
  claim: string,
  conversationId: string,
): Promise<boolean> {
  const w = await db
    .updateTable("eval_results")
    .set({ eval_conversation_id: conversationId, updated_at: sql`now()` })
    .where("id", "=", resultId)
    .where("status", "=", "running")
    .where("claimed_by", "=", claim)
    .executeTakeFirst();
  return Number(w.numUpdatedRows) > 0;
}

/**
 * Collects full-run drift reasons in `DRIFT_ORDER`: `subagent_changed`,
 * `permission_profile_changed`, `device_sandbox_changed`, `device_rules_changed`,
 * `model_switched`, `tool_recovery_changed`, then `tool_unmatched`.
 */
function collectRunDrift(
  s: CaseSnapshot,
  resolved: ResolvedCandidate,
  out: RunReplayOutput,
): DriftReason[] {
  const drift: DriftReason[] = [];
  if (subagentCaseChanged(s, resolved)) drift.push("subagent_changed");
  if (out.permissionContextDrift) drift.push("permission_profile_changed");
  if (out.deviceSandboxDrift) drift.push("device_sandbox_changed");
  if (out.deviceRulesDrift) drift.push("device_rules_changed");
  if (resolved.overridesSwitch) drift.push("model_switched");
  if (recordedRunRecoveryChanged(s)) drift.push("tool_recovery_changed");
  if (out.unmatched > 0) drift.push("tool_unmatched");
  return drift;
}

async function executeWholeReplay(
  deps: EvalWorkerDeps,
  store: EvalWorkerStore,
  data: EvalJobData,
  claim: string,
  signal: AbortSignal,
  s: CaseSnapshot,
  resolved: ResolvedCandidate,
  resultId: string,
  held: () => Promise<boolean>,
): Promise<RunReplayOutput | null> {
  try {
    return await replayRun(
      {
        ...deps.runReplay,
        stillClaimed: () => held(),
        // runs inside the seed's transaction (the context-aware handle joins it)
        onSeeded: (conversationId) =>
          recordEvalConversation(deps.db, resultId, claim, conversationId),
      },
      s,
      resolved,
      data.runId,
      signal,
    );
  } catch (err) {
    if (signal.aborted) throw new Aborted();
    if (err instanceof ReplayClaimLost) {
      if (!(await runActive(deps.db, data.runId))) await store.skipCase(data);
      return null;
    }
    // Unexpected errors (transient PG/Redis failures, in-process exceptions) are treated as crashes:
    // BullMQ retries per attempts and the next execution deletes the partial eval conversation
    if (!isReplayFailure(err)) throw err;
    const f = classify(err);
    await store.resultError(data, resultId, claim, {
      code: f.code,
      message: f.message,
      ...(f.budget && { budget: f.budget }),
    });
    return null;
  }
}

/**
 * Full-run replay of one case (one result row). Deletes any leftover eval conversation from a prior
 * crashed attempt before starting `replayRun`; token billing happens per model request.
 */
export async function runWholeCase(
  deps: EvalWorkerDeps,
  store: EvalWorkerStore,
  data: EvalJobData,
  claim: string,
  signal: AbortSignal,
  s: CaseSnapshot,
  resolved: ResolvedCandidate | null,
  resultId: string,
  grade: Grading,
): Promise<void> {
  const { runId } = data;
  if (!(await runActive(deps.db, runId))) {
    await store.skipCase(data);
    return;
  }
  const claimed = await claimWholeResult(deps.db, resultId, claim);
  if (!claimed) return;
  if (claimed.eval_conversation_id !== null) {
    await deleteEvalConversation(deps.runReplay, claimed.eval_conversation_id);
  }
  if (!resolved) {
    await store.resultError(data, resultId, claim, {
      code: "eval.definition_missing",
      message: "The agent version of this case is missing",
    });
    return;
  }
  const held = (q: KernelSchemaDb = deps.db) => isResultHeld(q, resultId, claim);
  const out = await executeWholeReplay(
    deps,
    store,
    data,
    claim,
    signal,
    s,
    resolved,
    resultId,
    held,
  );
  if (!out) return;
  if (signal.aborted) throw new Aborted();
  if (out.outcome === "aborted") {
    // Stopped mid-replay (cancelled / capped / breaker / lost claim): mark skipped if inactive;
    // if still active the claim was lost and the new owner owns the result
    if (!(await runActive(deps.db, runId))) await store.skipCase(data);
    return;
  }
  // Completed full replay: still write `done` if the final request just hit the cap, while claimed
  if (!(await held())) return;
  const baseline = runBaseline(s);
  const drift = collectRunDrift(s, resolved, out);
  const baseText = replyParts(baseline.finalContent).text;
  const candText = replyParts(out.finalContent).text;
  const diff = structuralDiff(
    { toolCalls: baseline.toolCalls, text: baseText, stopReason: baseline.stopReason },
    { toolCalls: out.toolCalls, text: candText, stopReason: out.stopReason },
  );
  const written = await store.writeRunResultIn(runId, resultId, claim, {
    baseline,
    out,
    diff,
    drift,
    judge: grade.judge,
  });
  if (!written || !grade.judge) return;
  await judgeResult(
    deps,
    store,
    data,
    resultId,
    claim,
    signal,
    judgeInputOf(s, "run", null, baseline, out, grade.rubric),
  );
}
