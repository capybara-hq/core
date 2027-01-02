import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OrgLock } from "../orgs/org-lock.js";
import { EvalBudget } from "./budget.js";
import { casePlans } from "./plan.js";
import { caseBase } from "./runs.service.js";
import {
  checkAddCaseAdmission,
  fetchCaseCount,
  fetchLiveSet,
  fetchSetView,
  selectSamplePicks,
  selectSetViews,
  stopAndPurgeRuns,
} from "./sets-service/queries.js";
import {
  CASE_COLUMNS,
  caseExists,
  caseNotFound,
  caseTitle,
  type EvalCaseDetail,
  type EvalCaseView,
  type EvalSetDetail,
  type EvalSetView,
  SAMPLE_SKIPPABLE,
  type SampleInput,
  setNotFound,
  toCaseView,
  tooMany,
  toSetView,
  UUID,
} from "./sets-service/types.js";
import {
  type CaseSnapshot,
  readSnapshot,
  replayableCalls,
  takeSnapshot,
  toEvents,
} from "./snapshot.js";
import { buildTrajectory } from "./trajectory.js";

export {
  CASE_TITLE_CHARS,
  caseTitle,
  type EvalCaseDetail,
  type EvalCaseView,
  type EvalSetDetail,
  type EvalSetView,
  type SampleInput,
} from "./sets-service/types.js";

/**
 * Eval sets and cases (D4, C3, C4): org admins pick or sample runs from an agent's real
 * conversations; each case stores a log snapshot (`takeSnapshot`, <= `evals.maxCaseBytes`) and is
 * thereafter independent of the original conversation. Writes lock the org row and re-check
 * `evals.manage`, then lock the set row to serialize capacity checks. Viewing a case audits
 * `trajectory.viewed`.
 */
@Injectable()
export class EvalSetsService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    /** The org row lock (orgs/org-lock.ts): joins the caller's transaction. */
    @Inject(OrgLock) private readonly orgLock: Pick<OrgLock, "lockAndAuthorize">,
    @Inject(EvalBudget) private readonly budget: Pick<EvalBudget, "skipRun">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  /** The context-aware handle (the `@Transactional` method's transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  async create(
    orgId: string,
    actor: string,
    input: { agentId: string; name: string; description?: string; rubric?: string },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<EvalSetView> {
    const id = await this.createIn(orgId, actor, input, actorTokenId, auditDetail);
    return fetchSetView(this.db, orgId, id);
  }

  async list(orgId: string): Promise<EvalSetView[]> {
    const rows = await selectSetViews(this.db, orgId)
      .orderBy("s.created_at", "desc")
      .orderBy("s.id", "desc")
      .execute();
    return rows.map((r) => toSetView(r));
  }

  async get(orgId: string, setId: string): Promise<EvalSetDetail> {
    const set = await fetchSetView(this.db, orgId, setId);
    const cases = await this.db
      .selectFrom("eval_cases")
      .select(CASE_COLUMNS)
      .where("set_id", "=", setId)
      .where("org_id", "=", orgId)
      .orderBy("created_at")
      .orderBy("id")
      .execute();
    return { ...set, cases: cases.map(toCaseView) };
  }

  async update(
    orgId: string,
    actor: string,
    setId: string,
    patch: { name?: string; description?: string; rubric?: string | null },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<EvalSetView> {
    if (!UUID.test(setId)) throw setNotFound();
    await this.updateIn(orgId, actor, setId, patch, actorTokenId, auditDetail);
    return fetchSetView(this.db, orgId, setId);
  }

  /**
   * Soft-deletes an eval set (Ruling S1-a) as an audit stub, hard-deletes cases (and cascading
   * results) so copied conversation content is removed, and cancels active runs.
   */
  async remove(
    orgId: string,
    actor: string,
    setId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    if (!UUID.test(setId)) throw setNotFound();
    await this.removeIn(orgId, actor, setId, actorTokenId, auditDetail);
  }

  @Transactional({ propagation: "requires_new" })
  private async createIn(
    orgId: string,
    actor: string,
    input: { agentId: string; name: string; description?: string; rubric?: string },
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<string> {
    await this.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
    const agent = await this.db
      .selectFrom("agents")
      .where("agents.is_direct", "=", false)
      .select("id")
      .where("id", "=", input.agentId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!agent) throw new ApiError("agent.not_found", "Agent not found");
    const row = await this.db
      .insertInto("eval_sets")
      .values({
        org_id: orgId,
        agent_id: input.agentId,
        name: input.name,
        description: input.description ?? "",
        rubric: input.rubric ?? null,
        created_by: actor,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await audit(this.db, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "eval.set_created",
      target: row.id,
      detail: { agentId: input.agentId, name: input.name, ...auditDetail },
    });
    return row.id;
  }

  @Transactional({ propagation: "requires_new" })
  private async updateIn(
    orgId: string,
    actor: string,
    setId: string,
    patch: { name?: string; description?: string; rubric?: string | null },
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
    const r = await this.db
      .updateTable("eval_sets")
      .set({
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.description !== undefined && { description: patch.description }),
        ...(patch.rubric !== undefined && { rubric: patch.rubric }),
        updated_at: sql`now()`,
      })
      .where("id", "=", setId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw setNotFound();
    await audit(this.db, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "eval.set_updated",
      target: setId,
      // Record only modified field names (rubric can be large and is omitted from audit)
      detail: {
        fields: (["name", "description", "rubric"] as const).filter((f) => patch[f] !== undefined),
        ...auditDetail,
      },
    });
  }

  @Transactional({ propagation: "requires_new" })
  private async removeIn(
    orgId: string,
    actor: string,
    setId: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
    const r = await this.db
      .updateTable("eval_sets")
      .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
      .where("id", "=", setId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw setNotFound();
    await stopAndPurgeRuns(this.db, this.budget, orgId, setId);
    await audit(this.db, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "eval.set_deleted",
      target: setId,
      ...(auditDetail !== undefined && { detail: auditDetail }),
    });
  }

  @Transactional({ propagation: "requires_new" })
  private async insertCaseIn(
    orgId: string,
    actor: string,
    setId: string,
    snapshot: CaseSnapshot,
    extra: { sampled: boolean; actorTokenId?: string; auditDetail?: Record<string, unknown> },
    prepared: {
      max: number;
      json: string;
      plans: ReturnType<typeof casePlans>;
      base: Awaited<ReturnType<typeof caseBase>>;
    },
  ): Promise<EvalCaseView | "exists" | "full"> {
    const { max, json, plans, base } = prepared;
    await this.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
    const set = await this.db
      .selectFrom("eval_sets")
      .select("id")
      .where("id", "=", setId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!set) throw setNotFound();
    if ((await fetchCaseCount(this.db, orgId, setId)) >= max) return "full";
    const row = await this.db
      .insertInto("eval_cases")
      .values({
        set_id: setId,
        org_id: orgId,
        source_conversation_id: snapshot.conversationId,
        source_run_id: snapshot.runId,
        agent_version: snapshot.agentVersion,
        title: caseTitle(snapshot),
        snapshot: json,
        snapshot_bytes: Buffer.byteLength(json),
        replayable_steps: replayableCalls(snapshot).length,
        plan_step: JSON.stringify(plans.step),
        plan_run: JSON.stringify(plans.run),
        base_model: base ? JSON.stringify(base.definition.model) : null,
        added_by: actor,
      })
      .onConflict((oc) => oc.columns(["set_id", "source_run_id"]).doNothing())
      .returning(CASE_COLUMNS)
      .executeTakeFirst();
    if (!row) return "exists";
    await audit(this.db, {
      actorAccountId: actor,
      ...(extra.actorTokenId !== undefined && { actorTokenId: extra.actorTokenId }),
      orgId,
      action: "eval.case_added",
      target: setId,
      detail: {
        caseId: row.id,
        conversationId: snapshot.conversationId,
        runId: snapshot.runId,
        ...(extra.sampled && { sampled: true }),
        ...extra.auditDetail,
      },
    });
    return toCaseView(row);
  }

  @Transactional({ propagation: "requires_new" })
  private async removeCaseIn(
    orgId: string,
    actor: string,
    setId: string,
    caseId: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
    const set = await this.db
      .selectFrom("eval_sets")
      .select("id")
      .where("id", "=", setId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!set) throw setNotFound();
    const r = await this.db
      .deleteFrom("eval_cases")
      .where("id", "=", caseId)
      .where("set_id", "=", setId)
      .where("org_id", "=", orgId)
      .returning(["source_conversation_id", "source_run_id"])
      .executeTakeFirst();
    if (!r) throw caseNotFound();
    await audit(this.db, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "eval.case_removed",
      target: setId,
      detail: {
        caseId,
        conversationId: r.source_conversation_id,
        runId: r.source_run_id,
        ...auditDetail,
      },
    });
  }

  /**
   * Inserts a case inside a transaction: locks org and verifies role, locks set row, checks
   * capacity against `evals.maxCasesPerSet`, and audits `eval.case_added` on success.
   */
  private async insertCase(
    orgId: string,
    actor: string,
    setId: string,
    snapshot: CaseSnapshot,
    extra: { sampled: boolean; actorTokenId?: string; auditDetail?: Record<string, unknown> },
  ): Promise<EvalCaseView | "exists" | "full"> {
    const max = this.config.get().evals.maxCasesPerSet;
    const json = JSON.stringify(snapshot);
    // Estimation and launch only read these summary columns (never the full snapshot)
    const plans = casePlans(snapshot);
    const base = await caseBase(this.db, snapshot);
    const switched = base?.selection.model;
    if (switched) {
      plans.step.switchedModel = switched;
      plans.run.switchedModel = switched;
    }
    return this.insertCaseIn(orgId, actor, setId, snapshot, extra, { max, json, plans, base });
  }

  /**
   * The admission checks of a case, in one place (the route and the Platform operation's precheck
   * both call it); throws the `ApiError` the route gives. Writes nothing.
   */
  async checkAddCase(
    orgId: string,
    setId: string,
    input: { conversationId: string; runId: string },
  ): Promise<void> {
    await checkAddCaseAdmission(
      this.db,
      this.config.get().evals.maxCasesPerSet,
      orgId,
      setId,
      input,
    );
  }

  /**
   * Adds a run as a case. Admission is `checkAddCase` (conversation not in the org or an eval
   * conversation -> `conversation.not_found`; the conversation's agent is not the set's ->
   * `eval.agent_mismatch`; manual compaction run -> `eval.compact_not_replayable`; already in the
   * set -> `eval.case_exists`; set full -> `eval.too_many_cases`; run not finished / snapshot too
   * large -> `eval.run_not_finished` / `eval.case_too_large` (`takeSnapshot`)).
   */
  async addCase(
    orgId: string,
    actor: string,
    setId: string,
    input: { conversationId: string; runId: string },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<EvalCaseView> {
    await this.checkAddCase(orgId, setId, input);
    const { maxCasesPerSet, maxCaseBytes } = this.config.get().evals;
    const snapshot = await takeSnapshot(
      this.db,
      orgId,
      input.conversationId,
      input.runId,
      maxCaseBytes,
    );
    const r = await this.insertCase(orgId, actor, setId, snapshot, {
      sampled: false,
      ...(actorTokenId !== undefined && { actorTokenId }),
      ...(auditDetail !== undefined && { auditDetail }),
    });
    if (r === "exists") throw caseExists();
    if (r === "full") throw tooMany(maxCasesPerSet);
    return r;
  }

  /**
   * Samples terminal runs from the agent's chat conversations (`ORDER BY random()`) not yet in the
   * set, up to `min(count, remaining room)`, snapshotting and inserting one at a time. Oversized,
   * deleted, full, or concurrently added runs are counted in `skipped`.
   */
  async sample(
    orgId: string,
    actor: string,
    setId: string,
    input: SampleInput,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<{ added: number; skipped: number }> {
    const set = await fetchLiveSet(this.db, orgId, setId);
    const { maxCasesPerSet, maxCaseBytes } = this.config.get().evals;
    const room = maxCasesPerSet - (await fetchCaseCount(this.db, orgId, setId));
    if (room <= 0) throw tooMany(maxCasesPerSet);

    const picks = await selectSamplePicks(this.db, orgId, setId, set.agent_id, input, room);

    let added = 0;
    let skipped = 0;
    for (const p of picks) {
      let snapshot: CaseSnapshot;
      try {
        snapshot = await takeSnapshot(this.db, orgId, p.conversation_id, p.id, maxCaseBytes);
      } catch (e) {
        if (e instanceof ApiError && SAMPLE_SKIPPABLE.has(e.code)) {
          skipped++;
          continue;
        }
        throw e;
      }
      const r = await this.insertCase(orgId, actor, setId, snapshot, {
        sampled: true,
        ...(actorTokenId !== undefined && { actorTokenId }),
        ...(auditDetail !== undefined && { auditDetail }),
      });
      if (typeof r === "string") skipped++;
      else added++;
    }
    return { added, skipped };
  }

  async removeCase(
    orgId: string,
    actor: string,
    setId: string,
    caseId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    if (!UUID.test(setId)) throw setNotFound();
    if (!UUID.test(caseId)) throw caseNotFound();
    await this.removeCaseIn(orgId, actor, setId, caseId, actorTokenId, auditDetail);
  }

  /**
   * Case detail: reconstructs the trajectory from the snapshot (remains readable after the source
   * conversation is deleted) and audits `trajectory.viewed`.
   */
  async getCase(
    orgId: string,
    actor: string,
    setId: string,
    caseId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<EvalCaseDetail> {
    await fetchLiveSet(this.db, orgId, setId);
    if (!UUID.test(caseId)) throw caseNotFound();
    const row = await this.db
      .selectFrom("eval_cases")
      .select([...CASE_COLUMNS, "snapshot"])
      .where("id", "=", caseId)
      .where("set_id", "=", setId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!row) throw caseNotFound();
    const snapshot = readSnapshot(row.snapshot);
    await audit(this.db, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "trajectory.viewed",
      target: row.source_conversation_id,
      detail: { agentId: snapshot.agentId, caseId, setId, ...auditDetail },
    });
    return {
      case: toCaseView(row),
      trajectory: buildTrajectory(toEvents(snapshot)),
      ...(snapshot.parent !== undefined && { parent: snapshot.parent }),
      ...(snapshot.subagent?.invokedSkill !== undefined && {
        invokedSkill: snapshot.subagent.invokedSkill,
      }),
    };
  }
}
