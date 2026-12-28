import { sql } from "kysely";
import { type AgentDefinition, normalizeStoredDefinition } from "../../agents/definition.js";
import {
  effectiveDefinition,
  NO_SELECTION,
  type Selection,
  selectionAt,
} from "../../conversations/selection.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { CaseSnapshot } from "../snapshot.js";
import type { EvalCandidate } from "../step-replay.js";
import type {
  EvalEstimate,
  EvalResultView,
  EvalRunView,
  EvalSummary,
  ResultRow,
  RunRow,
} from "./types.js";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Rows per INSERT batch when pre-creating result rows. */
export const INSERT_CHUNK = 500;

export const setNotFound = () => new ApiError("eval.set_not_found", "Eval set not found");
export const runNotFound = () => new ApiError("eval.run_not_found", "Eval run not found");
export const resultNotFound = () => new ApiError("eval.result_not_found", "Eval result not found");
export const candidateInvalid = (message: string, details: { path: string; message: string }[]) =>
  new ApiError("eval.candidate_invalid", message, details);

export const RUN_COLUMNS = [
  "id",
  "set_id",
  "mode",
  "candidate",
  "judge",
  "status",
  "token_cap",
  "tokens_used",
  "cases_total",
  "cases_done",
  "estimate",
  "error",
  "created_at",
  "finished_at",
] as const;

/** Columns for the lightweight result view (scalars extracted from JSON without reading full blocks). */
export const LIGHT_COLUMNS = [
  "id",
  "case_id",
  "step",
  "model_call_seq",
  "status",
  "judge_status",
  "label",
  "updated_at",
  sql<"pass" | "fail" | null>`judge->>'verdict'`.as("verdict"),
  sql<number>`cardinality(drift)`.as("drift_count"),
  sql<string | null>`error->>'code'`.as("error_code"),
  sql<boolean | null>`(diff->>'toolCallsMatch')::boolean`.as("tool_calls_match"),
  sql<number | null>`(diff->>'textSimilarity')::float8`.as("text_similarity"),
] as const;

/** Deduplication TTL for results-viewed audit: one event per viewer per run per hour (shared in Redis). */
export const RESULTS_VIEWED_TTL_SECONDS = 3600;
export const resultsViewedKey = (runId: string, accountId: string) =>
  `capk:eval-results-viewed:${runId}:${accountId}`;

export const iso = (d: Date | null) => (d === null ? null : new Date(d).toISOString());

/** Aggregated rate (PG numeric/float returned as string); null when no data exists. */
export const rate = (v: string | number | null | undefined): number | null =>
  v === null || v === undefined ? null : Number(v);

/** Map an `eval_results` row to its full view. */
export function resultView(r: ResultRow): EvalResultView {
  return {
    id: r.id,
    caseId: r.case_id,
    step: r.step,
    modelCallSeq: r.model_call_seq === null ? null : Number(r.model_call_seq),
    status: r.status,
    baseline: r.baseline,
    candidate: r.candidate,
    diff: r.diff,
    judge: r.judge,
    judgeStatus: r.judge_status,
    drift: r.drift,
    error: r.error,
    evalConversationId: r.eval_conversation_id,
    label: r.label,
    labelNote: r.label_note,
    labeledBy: r.labeled_by,
    labeledAt: iso(r.labeled_at),
  };
}

/** Map an `eval_runs` row and its optional summary to an {@link EvalRunView}. */
export function toRunView(r: RunRow, summary: EvalSummary | null): EvalRunView {
  return {
    id: r.id,
    setId: r.set_id,
    mode: r.mode,
    candidate: r.candidate as EvalCandidate,
    judge: r.judge,
    status: r.status,
    tokenCap: Number(r.token_cap),
    tokensUsed: Number(r.tokens_used),
    casesTotal: r.cases_total,
    casesDone: r.cases_done,
    estimate: r.estimate as EvalEstimate,
    summary,
    error: (r.error ?? null) as EvalRunView["error"],
    createdAt: new Date(r.created_at).toISOString(),
    finishedAt: iso(r.finished_at),
  };
}

/**
 * Original version and definition of a case: read from the snapshot, falling back to `agent_versions`
 * for older snapshots. The definition is the one the run used: with the person's model / effort switch
 * in effect at its `run_started` applied (UI refresh B, `selectionAt`), which is also returned as `selection`.
 */
export async function caseBase(
  db: KernelSchemaDb,
  s: CaseSnapshot,
): Promise<{ definition: AgentDefinition; agentVersion: number; selection: Selection } | null> {
  // a sub-agent's case runs its logged effective definition (model included), never the agent
  // version's (spec §15.3); a child conversation has no model switch (selection does not apply)
  if (s.subagent !== undefined) {
    return {
      definition: normalizeStoredDefinition(s.subagent.definition),
      agentVersion: s.agentVersion,
      selection: NO_SELECTION,
    };
  }
  const started = s.events.find((e) => e.type === "run_started" && e.runId === s.runId);
  const selection = started ? selectionAt(s.events, started.seq) : NO_SELECTION;
  const of = (d: unknown) => ({
    definition: effectiveDefinition(normalizeStoredDefinition(d), selection),
    agentVersion: s.agentVersion,
    selection,
  });
  const fromSnap = s.definitions[String(s.agentVersion)];
  // Callers usually went through readSnapshot; normalize again here (idempotent) so we don't depend on them.
  if (fromSnap) return of(fromSnap);
  const row = await db
    .selectFrom("agent_versions")
    .select("definition")
    .where("agent_id", "=", s.agentId)
    .where("version", "=", s.agentVersion)
    .executeTakeFirst();
  return row ? of(row.definition) : null;
}

/** Definition of a candidate agent version (undefined when no version is given). */
export async function versionDefinition(
  db: KernelSchemaDb,
  agentId: string,
  version: number | undefined,
): Promise<AgentDefinition | undefined> {
  if (version === undefined) return undefined;
  const row = await db
    .selectFrom("agent_versions")
    .select("definition")
    .where("agent_id", "=", agentId)
    .where("version", "=", version)
    .executeTakeFirst();
  return row ? normalizeStoredDefinition(row.definition) : undefined;
}

/** Load a live (non-deleted) eval set for the org, or throw `eval.set_not_found`. */
export async function liveSet(
  db: KernelSchemaDb,
  orgId: string,
  setId: string,
): Promise<{ agent_id: string; rubric: string | null }> {
  if (!UUID.test(setId)) throw setNotFound();
  const set = await db
    .selectFrom("eval_sets")
    .select(["agent_id", "rubric"])
    .where("id", "=", setId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!set) throw setNotFound();
  return set;
}

/**
 * Throw `agent.not_found` if the set's agent has been deleted (deleting an agent cancels its runs;
 * estimating or starting afterwards would only create all-skipped runs).
 * Pass `forShare = true` inside a transaction to serialize against agent deletion.
 */
export async function assertAgentLive(
  db: KernelSchemaDb,
  orgId: string,
  agentId: string,
  forShare = false,
): Promise<void> {
  let q = db
    .selectFrom("agents")
    .select("id")
    .where("id", "=", agentId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null);
  if (forShare) q = q.forShare();
  if (!(await q.executeTakeFirst())) {
    throw new ApiError("agent.not_found", "The agent of this eval set was deleted");
  }
}
