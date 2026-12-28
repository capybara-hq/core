import { sql } from "kysely";
import { audit } from "../../identity/audit.js";
import {
  assertReadablePage,
  cappedCount,
  PAGED_NEWER_CAP,
  PAGED_TOTAL_CAP,
  type Page,
  type Paged,
  pageOf,
  pageOffset,
  snapshotNow,
} from "../../infra/paging/paged-read.js";
import { ACTIVE_EVAL_STATUSES } from "../budget.js";
import {
  LIGHT_COLUMNS,
  liveSet,
  RESULTS_VIEWED_TTL_SECONDS,
  RUN_COLUMNS,
  rate,
  resultNotFound,
  resultsViewedKey,
  resultView,
  runNotFound,
  toRunView,
  UUID,
} from "./helpers.js";
import type {
  EvalResultLight,
  EvalResultView,
  EvalRunsDeps,
  EvalRunView,
  EvalSummary,
  RunRow,
} from "./types.js";

/** Aggregate summaries for finished runs only. */
export async function loadSummaries(
  d: EvalRunsDeps,
  orgId: string,
  rows: RunRow[],
): Promise<Map<string, EvalSummary>> {
  const finished = rows
    .filter((r) => !(ACTIVE_EVAL_STATUSES as readonly string[]).includes(r.status))
    .map((r) => r.id);
  const out = new Map<string, EvalSummary>();
  if (finished.length === 0) return out;
  const agg = await d.db
    .selectFrom("eval_results")
    .select([
      "run_id",
      sql<string>`count(*) FILTER (WHERE status = 'done')`.as("done"),
      sql<string>`count(*) FILTER (WHERE status = 'error')`.as("errors"),
      sql<string>`count(*) FILTER (WHERE status = 'skipped')`.as("skipped"),
      sql<string>`count(*) FILTER (WHERE label IS NOT NULL)`.as("labeled"),
      sql<string>`count(*) FILTER (WHERE judge_status = 'error')`.as("judge_errors"),
      sql<string>`count(*) FILTER (WHERE cardinality(drift) > 0)`.as("drifted"),
      // Structural diff exists only on done results; judge pass rate counts only results with a verdict.
      sql<string | null>`avg(CASE WHEN (diff->>'toolCallsMatch')::boolean THEN 1.0 ELSE 0.0 END)
          FILTER (WHERE status = 'done' AND diff IS NOT NULL)`.as("tool_rate"),
      sql<string | null>`avg((diff->>'textSimilarity')::float8)
          FILTER (WHERE status = 'done' AND diff IS NOT NULL)`.as("text_sim"),
      sql<string | null>`avg(CASE WHEN judge->>'verdict' = 'pass' THEN 1.0 ELSE 0.0 END)
          FILTER (WHERE judge->>'verdict' IS NOT NULL)`.as("judge_rate"),
      sql<string | null>`avg(CASE WHEN label = 'pass' THEN 1.0 ELSE 0.0 END)
          FILTER (WHERE label IS NOT NULL)`.as("human_rate"),
    ])
    .where("run_id", "in", finished)
    .where("org_id", "=", orgId)
    .groupBy("run_id")
    .execute();
  for (const id of finished) {
    const a = agg.find((x) => x.run_id === id);
    out.set(id, {
      done: Number(a?.done ?? 0),
      errors: Number(a?.errors ?? 0),
      skipped: Number(a?.skipped ?? 0),
      toolCallsMatchRate: rate(a?.tool_rate),
      meanTextSimilarity: rate(a?.text_sim),
      judgePassRate: rate(a?.judge_rate),
      judgeErrors: Number(a?.judge_errors ?? 0),
      humanPassRate: rate(a?.human_rate),
      labeled: Number(a?.labeled ?? 0),
      drifted: Number(a?.drifted ?? 0),
    });
  }
  return out;
}

export async function getRun(d: EvalRunsDeps, orgId: string, runId: string): Promise<EvalRunView> {
  if (!UUID.test(runId)) throw runNotFound();
  const r = await d.db
    .selectFrom("eval_runs as r")
    .innerJoin("eval_sets as s", "s.id", "r.set_id")
    .select(RUN_COLUMNS.map((c) => `r.${c}` as const))
    .where("r.id", "=", runId)
    .where("r.org_id", "=", orgId)
    .where("s.deleted_at", "is", null)
    .executeTakeFirst();
  if (!r) throw runNotFound();
  const sums = await loadSummaries(d, orgId, [r]);
  return toRunView(r, sums.get(r.id) ?? null);
}

/**
 * One page of the set's runs, newest first (`(created_at, id)` descending), by page number on a
 * snapshot (table pagination spec §2.3). Runs are only appended and their sort key never
 * changes, but their ids are random, so the snapshot is a point in time: `asOf` is the database
 * time of the first read, a page lists the runs created at or before it, and later runs count in
 * `newer`. Known caveat (as the audit log's): a run whose transaction started before the
 * snapshot and commits after it may appear inside the snapshot.
 */
export async function listRunsForSet(
  d: EvalRunsDeps,
  orgId: string,
  setId: string,
  q: { page: number; size: number; asOf?: string },
): Promise<Paged<EvalRunView>> {
  assertReadablePage(q.page, q.size);
  await liveSet(d.db, orgId, setId);
  const asOf = q.asOf ?? (await snapshotNow(d.db));
  const runs = d.db.selectFrom("eval_runs").where("set_id", "=", setId).where("org_id", "=", orgId);
  const snapshot = runs.where(sql<boolean>`created_at <= ${asOf}::timestamptz`);
  const counted = await cappedCount(d.db, snapshot, PAGED_TOTAL_CAP);
  const rows = await snapshot
    .select(RUN_COLUMNS)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .offset(pageOffset(q.page, q.size))
    .limit(q.size)
    .execute();
  const newer =
    q.asOf === undefined
      ? { count: 0 }
      : await cappedCount(
          d.db,
          runs.where(sql<boolean>`created_at > ${asOf}::timestamptz`),
          PAGED_NEWER_CAP,
        );
  const sums = await loadSummaries(d, orgId, rows);
  return {
    ...pageOf(
      rows.map((r) => toRunView(r, sums.get(r.id) ?? null)),
      q,
      counted,
    ),
    asOf,
    newer: newer.count,
  };
}

/**
 * Audit `eval.results_viewed` (results contain replayed conversation content): deduplicated to one
 * event per viewer per run per hour via Redis `SET NX EX` (shared across replicas) so polling does
 * not spam the audit log. Falls back to writing when Redis is unavailable.
 */
async function recordResultsViewed(
  d: EvalRunsDeps,
  orgId: string,
  runId: string,
  actor: string,
  actorTokenId: string | undefined,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  let first = true;
  try {
    first = await d.locks.lease(
      resultsViewedKey(runId, actor),
      "1",
      RESULTS_VIEWED_TTL_SECONDS * 1000,
    );
  } catch {
    first = true;
  }
  if (!first) return;
  await audit(d.db, {
    actorAccountId: actor,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "eval.results_viewed",
    target: runId,
    ...(auditDetail !== undefined && { detail: auditDetail }),
  });
}

/**
 * The run's results (ordered by id by the caller). A run's results are all inserted when it starts and then
 * updated in place, so its pages need no snapshot (table pagination spec §2.3).
 */
function resultsQuery(d: EvalRunsDeps, orgId: string, runId: string) {
  return d.db.selectFrom("eval_results").where("run_id", "=", runId).where("org_id", "=", orgId);
}

/** The total of the run's results, after refusing a page past the count cap. */
async function resultsCount(
  d: EvalRunsDeps,
  orgId: string,
  runId: string,
  q: { page: number; size: number },
) {
  assertReadablePage(q.page, q.size);
  return cappedCount(d.db, resultsQuery(d, orgId, runId), PAGED_TOTAL_CAP);
}

/** One page of the results, full rows, by page number. Audits the view (deduplicated). */
export async function listResults(
  d: EvalRunsDeps,
  orgId: string,
  actor: string,
  runId: string,
  q: { page: number; size: number },
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<Page<EvalResultView>> {
  await getRun(d, orgId, runId);
  const counted = await resultsCount(d, orgId, runId, q);
  const rows = await resultsQuery(d, orgId, runId)
    .selectAll()
    .orderBy("id")
    .offset(pageOffset(q.page, q.size))
    .limit(q.size)
    .execute();
  await recordResultsViewed(d, orgId, runId, actor, actorTokenId, auditDetail);
  return pageOf(rows.map(resultView), q, counted);
}

/**
 * One page of the results without content blocks (the results table and its polling, which
 * reads the page again), by page number.
 */
export async function listResultsLight(
  d: EvalRunsDeps,
  orgId: string,
  actor: string,
  runId: string,
  q: { page: number; size: number },
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<Page<EvalResultLight>> {
  await getRun(d, orgId, runId);
  const counted = await resultsCount(d, orgId, runId, q);
  const rows = await resultsQuery(d, orgId, runId)
    .select(LIGHT_COLUMNS)
    .orderBy("id")
    .offset(pageOffset(q.page, q.size))
    .limit(q.size)
    .execute();
  await recordResultsViewed(d, orgId, runId, actor, actorTokenId, auditDetail);
  return pageOf(
    rows.map(
      (r): EvalResultLight => ({
        id: r.id,
        caseId: r.case_id,
        step: r.step,
        modelCallSeq: r.model_call_seq === null ? null : Number(r.model_call_seq),
        status: r.status,
        judgeStatus: r.judge_status,
        verdict: r.verdict === "pass" || r.verdict === "fail" ? r.verdict : null,
        label: r.label,
        driftCount: Number(r.drift_count),
        errorCode: r.error_code,
        toolCallsMatch: r.tool_calls_match,
        textSimilarity: r.text_similarity === null ? null : Number(r.text_similarity),
        updatedAt: new Date(r.updated_at).toISOString(),
      }),
    ),
    q,
    counted,
  );
}

/** Fetch a single full result row on demand; throws `eval.result_not_found` if not in this run/org. */
export async function getResult(
  d: EvalRunsDeps,
  orgId: string,
  actor: string,
  runId: string,
  resultId: string,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<EvalResultView> {
  await getRun(d, orgId, runId);
  if (!UUID.test(resultId)) throw resultNotFound();
  const row = await d.db
    .selectFrom("eval_results")
    .selectAll()
    .where("id", "=", resultId)
    .where("run_id", "=", runId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!row) throw resultNotFound();
  await recordResultsViewed(d, orgId, runId, actor, actorTokenId, auditDetail);
  return resultView(row);
}
