import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { ACTIVE_EVAL_STATUSES } from "../budget.js";
import type { EvalCandidate } from "../step-replay.js";
import {
  assertAgentLive,
  candidateInvalid,
  INSERT_CHUNK,
  liveSet,
  resultNotFound,
  setNotFound,
} from "./helpers.js";
import {
  checkCandidate,
  judgePricing,
  planCases,
  summarizeEstimate,
  tokenCaps,
} from "./planning.js";
import type {
  EvalRunStartInput,
  EvalRunsDeps,
  JudgePricing,
  PlannedCase,
  ResultRow,
} from "./types.js";

export interface PreparedStart {
  agentId: string;
  tokenCap: number;
  planned: PlannedCase[];
  judge: JudgePricing | null;
}

/**
 * Pre-transaction validation and planning for starting a run: validates token cap, candidate,
 * judge purpose, and plans all cases before opening the write transaction.
 */
export async function prepareStart(
  d: EvalRunsDeps,
  orgId: string,
  setId: string,
  input: EvalRunStartInput,
): Promise<PreparedStart> {
  const set = await liveSet(d.db, orgId, setId);
  await assertAgentLive(d.db, orgId, set.agent_id);
  const tokenCap = tokenCaps(d, input.tokenCap).effectiveTokenCap;
  const versionDef = await checkCandidate(d, orgId, set.agent_id, input.candidate);
  if (input.judge) await d.purposes.resolve(orgId, "eval");
  const judge = await judgePricing(d, orgId, set.rubric, input.judge);
  const planned = await planCases(d, orgId, setId, input.mode, input.candidate, versionDef);
  if (planned.length === 0) {
    throw new ApiError("eval.nothing_to_replay", "The eval set has nothing to replay");
  }
  // If the candidate is invalid for every case, refuse to create the run and surface the first problem.
  const firstProblem = planned.every((p) => p.problem !== null) ? planned[0]?.problem : null;
  if (firstProblem) {
    throw candidateInvalid(firstProblem.message, firstProblem.details ?? []);
  }
  return { agentId: set.agent_id, tokenCap, planned, judge };
}

/** Insert the run row, pre-create its pending/error result rows, audit, and owe case jobs (in caller's tx). */
export async function executeStartInTx(
  d: EvalRunsDeps,
  orgId: string,
  actor: string,
  setId: string,
  agentId: string,
  input: { mode: "step" | "run"; candidate: EvalCandidate; judge: boolean },
  tokenCap: number,
  planned: PlannedCase[],
  judge: JudgePricing | null,
  actorTokenId: string | undefined,
  auditDetail?: Record<string, unknown>,
): Promise<{ runId: string }> {
  const db = d.db;
  await d.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
  // Serialize against case deletion (which locks the set row FOR UPDATE): cases read below cannot vanish before commit.
  const locked = await db
    .selectFrom("eval_sets")
    .select("id")
    .where("id", "=", setId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .forShare()
    .executeTakeFirst();
  if (!locked) throw setNotFound();
  await assertAgentLive(db, orgId, agentId, true);
  const alive = new Set(
    (
      await db
        .selectFrom("eval_cases")
        .select("id")
        .where("set_id", "=", setId)
        .where("org_id", "=", orgId)
        .where(
          "id",
          "in",
          planned.map((p) => p.caseId),
        )
        .execute()
    ).map((r) => r.id),
  );
  const plans = planned.filter((p) => alive.has(p.caseId));
  if (plans.length === 0) {
    throw new ApiError("eval.nothing_to_replay", "The eval set has nothing to replay");
  }
  const estimate = await summarizeEstimate(d, plans, judge);
  const run = await db
    .insertInto("eval_runs")
    .values({
      org_id: orgId,
      set_id: setId,
      mode: input.mode,
      candidate: JSON.stringify(input.candidate),
      judge: input.judge,
      token_cap: String(tokenCap),
      cases_total: plans.length,
      estimate: JSON.stringify(estimate),
      created_by: actor,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  // Cases where the candidate is invalid are recorded directly as error (counted in progress, not enqueued).
  const rows = plans.flatMap((p) =>
    p.results.map((r) => ({
      run_id: run.id,
      case_id: p.caseId,
      org_id: orgId,
      step: r.step,
      model_call_seq: r.modelCallSeq,
      ...(p.problem !== null && {
        status: "error" as const,
        error: JSON.stringify(p.problem),
      }),
    })),
  );
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await db
      .insertInto("eval_results")
      .values(rows.slice(i, i + INSERT_CHUNK))
      .execute();
  }
  await audit(db, {
    actorAccountId: actor,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "eval.run_started",
    target: run.id,
    detail: {
      setId,
      mode: input.mode,
      judge: input.judge,
      tokenCap,
      cases: plans.length,
      ...auditDetail,
    },
  });
  await d.budget.recountCases(run.id);
  await d.jobs.owe(
    plans
      .filter((p) => p.problem === null)
      .map((p) => ({ runId: run.id, caseId: p.caseId, orgId })),
  );
  return { runId: run.id };
}

/** Cancel an active run, skip unstarted results, and write the audit record (in caller's tx). */
export async function executeCancelInTx(
  d: EvalRunsDeps,
  orgId: string,
  actor: string,
  runId: string,
  actorTokenId: string | undefined,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  await d.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
  const r = await d.db
    .updateTable("eval_runs")
    .set({ status: "cancelled", finished_at: sql`now()` })
    .where("id", "=", runId)
    .where("org_id", "=", orgId)
    .where("status", "in", [...ACTIVE_EVAL_STATUSES])
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) === 0) {
    throw new ApiError("eval.run_finished", "The eval run has already finished");
  }
  // Unstarted cases are finished now: reflect progress immediately (in-flight cases recount when done).
  await d.budget.skipRun(runId);
  await audit(d.db, {
    actorAccountId: actor,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "eval.run_cancelled",
    target: runId,
    ...(auditDetail !== undefined && { detail: auditDetail }),
  });
}

/** Apply or clear a human label on a result row and write the audit record (in caller's tx). */
export async function executeLabelInTx(
  d: EvalRunsDeps,
  orgId: string,
  actor: string,
  resultId: string,
  input: { label: "pass" | "fail" | null; note?: string },
  actorTokenId: string | undefined,
  auditDetail?: Record<string, unknown>,
): Promise<ResultRow> {
  await d.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
  // Lock the result row first and read the previous label for the audit record.
  const before = await d.db
    .selectFrom("eval_results")
    .select("label")
    .where("id", "=", resultId)
    .where("org_id", "=", orgId)
    .forUpdate()
    .executeTakeFirst();
  if (!before) throw resultNotFound();
  const cleared = input.label === null;
  const r = await d.db
    .updateTable("eval_results")
    .set({
      label: input.label,
      label_note: cleared ? null : (input.note ?? null),
      labeled_by: cleared ? null : actor,
      labeled_at: cleared ? null : sql`now()`,
      updated_at: sql`now()`,
    })
    .where("id", "=", resultId)
    .where("org_id", "=", orgId)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("eval_runs as er")
          .innerJoin("eval_sets as es", "es.id", "er.set_id")
          .select("er.id")
          .whereRef("er.id", "=", "eval_results.run_id")
          .where("er.org_id", "=", orgId)
          .where("es.deleted_at", "is", null),
      ),
    )
    .returningAll()
    .executeTakeFirst();
  if (!r) throw resultNotFound();
  await audit(d.db, {
    actorAccountId: actor,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "eval.result_labeled",
    target: resultId,
    detail: {
      runId: r.run_id,
      label: input.label,
      previousLabel: before.label,
      ...auditDetail,
    },
  });
  return r;
}
