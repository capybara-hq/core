import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { EvalBudget } from "../budget.js";
import {
  caseExists,
  type EvalSetView,
  type SampleInput,
  STATUSES,
  setNotFound,
  tooMany,
  toSetView,
  UUID,
} from "./types.js";

export function selectSetViews(db: KernelSchemaDb, orgId: string) {
  return db
    .selectFrom("eval_sets as s")
    .select((eb) => [
      "s.id",
      "s.agent_id",
      "s.name",
      "s.description",
      "s.rubric",
      "s.created_at",
      eb
        .selectFrom("eval_cases as c")
        .select(sql<string>`count(*)`.as("n"))
        .whereRef("c.set_id", "=", "s.id")
        .where("c.org_id", "=", orgId)
        .as("case_count"),
    ])
    .where("s.org_id", "=", orgId)
    .where("s.deleted_at", "is", null);
}

export async function fetchSetView(
  db: KernelSchemaDb,
  orgId: string,
  setId: string,
): Promise<EvalSetView> {
  if (!UUID.test(setId)) throw setNotFound();
  const r = await selectSetViews(db, orgId).where("s.id", "=", setId).executeTakeFirst();
  if (!r) throw setNotFound();
  return toSetView(r);
}

/** Returns an active (non-deleted) eval set's agent_id, or throws `eval.set_not_found`. */
export async function fetchLiveSet(
  db: KernelSchemaDb,
  orgId: string,
  setId: string,
): Promise<{ agent_id: string }> {
  if (!UUID.test(setId)) throw setNotFound();
  const set = await db
    .selectFrom("eval_sets")
    .select("agent_id")
    .where("id", "=", setId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!set) throw setNotFound();
  return set;
}

export async function fetchCaseCount(
  db: KernelSchemaDb,
  orgId: string,
  setId: string,
): Promise<number> {
  const r = await db
    .selectFrom("eval_cases")
    .select(sql<string>`count(*)`.as("n"))
    .where("set_id", "=", setId)
    .where("org_id", "=", orgId)
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

/**
 * The admission checks of a case, in one place (the route and the Platform operation's precheck
 * both call it); throws the `ApiError` the route gives. Writes nothing. Capacity is checked before
 * the snapshot is taken (it can be large) and again under the lock when the case is written.
 */
export async function checkAddCaseAdmission(
  db: KernelSchemaDb,
  maxCasesPerSet: number,
  orgId: string,
  setId: string,
  input: { conversationId: string; runId: string },
): Promise<void> {
  const set = await fetchLiveSet(db, orgId, setId);
  const conv = await db
    .selectFrom("conversations")
    .select(["agent_id", "kind"])
    .where("id", "=", input.conversationId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  // A sub-agent's run is a case of its own (spec §15.3), listed under its conversation's agent
  // (the parent's, or the dispatched org agent's); sampling stays with chat conversations
  if (conv?.kind !== "chat" && conv?.kind !== "subagent") {
    throw new ApiError("conversation.not_found", "Conversation or run not found");
  }
  if (conv.agent_id !== set.agent_id) {
    throw new ApiError("eval.agent_mismatch", "The run belongs to a different agent");
  }
  const run = await db
    .selectFrom("runs")
    .select(["status", "compact"])
    .where("id", "=", input.runId)
    .where("conversation_id", "=", input.conversationId)
    .executeTakeFirst();
  if (run === undefined) {
    throw new ApiError("conversation.not_found", "Conversation or run not found");
  }
  // A manual compaction run has no model step to replay (context compaction spec §4.7): it would
  // take a set slot and never produce a result, so it is refused with a clear code
  if (run.compact) {
    throw new ApiError(
      "eval.compact_not_replayable",
      "A manual compaction run has no model step to replay, so it cannot be an eval case",
    );
  }
  const exists = await db
    .selectFrom("eval_cases")
    .select("id")
    .where("set_id", "=", setId)
    .where("org_id", "=", orgId)
    .where("source_run_id", "=", input.runId)
    .executeTakeFirst();
  if (exists) throw caseExists();
  if (run.status === "running" || run.status === "queued") {
    throw new ApiError("eval.run_not_finished", "The run has not finished yet");
  }
  if ((await fetchCaseCount(db, orgId, setId)) >= maxCasesPerSet) {
    throw tooMany(maxCasesPerSet);
  }
}

export async function selectSamplePicks(
  db: KernelSchemaDb,
  orgId: string,
  setId: string,
  agentId: string,
  input: SampleInput,
  room: number,
): Promise<{ id: string; conversation_id: string }[]> {
  let q = db
    .selectFrom("runs as r")
    .innerJoin("conversations as c", "c.id", "r.conversation_id")
    .select(["r.id", "r.conversation_id"])
    .where("c.org_id", "=", orgId)
    .where("c.agent_id", "=", agentId)
    .where("c.kind", "=", "chat")
    .where("r.status", "in", STATUSES[input.status ?? "completed"])
    // A manual compaction run has no model step to replay (context compaction spec §4.7)
    .where("r.compact", "=", false)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("eval_cases as e")
            .select(sql`1`.as("one"))
            .where("e.set_id", "=", setId)
            .where("e.org_id", "=", orgId)
            .whereRef("e.source_run_id", "=", "r.id"),
        ),
      ),
    )
    .orderBy(sql`random()`)
    .limit(Math.min(input.count, room));
  if (input.from !== undefined) q = q.where("r.created_at", ">=", new Date(input.from));
  if (input.to !== undefined) q = q.where("r.created_at", "<", new Date(input.to));
  const minToolCalls = input.minToolCalls ?? 0;
  if (minToolCalls > 0) {
    // org-filter: correlated to outer runs query joined with org-filtered conversations
    q = q.where(
      (eb) =>
        sql<boolean>`(
            SELECT count(*) FROM capybara.conversation_events ev
            WHERE ev.conversation_id = ${eb.ref("r.conversation_id")}
              AND ev.run_id = ${eb.ref("r.id")} AND ev.type = 'tool_result'
          ) >= ${minToolCalls}`,
    );
  }
  return q.execute();
}

/**
 * Called inside the eval-set deletion transaction: cancels active eval runs, marks unstarted
 * results `skipped`, deletes hidden eval replay conversations (and their checkpoints), and hard-
 * deletes all cases in the set (cascading results). Mutually exclusive with replay seeding via row
 * locks on `eval_runs` (see `EvalReplaySeeder.seed`).
 */
export async function stopAndPurgeRuns(
  db: KernelSchemaDb,
  budget: Pick<EvalBudget, "skipRun">,
  orgId: string,
  setId: string,
): Promise<void> {
  const runs = await db
    .updateTable("eval_runs")
    .set({ status: "cancelled", finished_at: sql`now()` })
    .where("set_id", "=", setId)
    .where("org_id", "=", orgId)
    .where("status", "in", ["queued", "running"])
    .returning("id")
    .execute();
  for (const r of runs) {
    await budget.skipRun(r.id);
  }
  const all = db
    .selectFrom("eval_runs")
    .select("id")
    .where("set_id", "=", setId)
    .where("org_id", "=", orgId);
  const convs = db
    .selectFrom("conversations")
    .select("id")
    .where("org_id", "=", orgId)
    .where("kind", "=", "eval")
    .where("eval_run_id", "in", all);
  const threads = db.selectFrom("runs").select("id").where("conversation_id", "in", convs);
  await db.deleteFrom("lg_checkpoint_writes").where("thread_id", "in", threads).execute();
  await db.deleteFrom("lg_checkpoints").where("thread_id", "in", threads).execute();
  await db
    .deleteFrom("conversations")
    .where("org_id", "=", orgId)
    .where("kind", "=", "eval")
    .where("eval_run_id", "in", all)
    .execute();
  // Case snapshots hold copied conversation content: hard-delete (results cascade), matching removeCase
  await db
    .deleteFrom("eval_cases")
    .where("set_id", "=", setId)
    .where("org_id", "=", orgId)
    .execute();
}
