import { randomUUID } from "node:crypto";
import type { ModelUsage } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { DelayedError, type Job, type Worker } from "bullmq";
import { sql } from "kysely";
import { EventLog } from "../conversations/event-log.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { audit } from "../identity/audit.js";
import { waitWithin } from "../infra/close-within.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { isRequeueSignal, requeueNow } from "../infra/queue/requeue.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { recordSettledModelUsage } from "../models/budget-counters.js";
import { readPriceSnapshot } from "../models/price-snapshot.js";
import { ModelPurposesService } from "../models/purposes.js";
import { KyselyCheckpointSaver } from "../runtime/checkpointer.js";
import type { AuditEntry } from "../runtime/hook-calls.js";
import { ProviderRegistry } from "../runtime/providers.js";
import { EVAL_QUOTA, ORG_QUOTA_LEASE_MS, type OrgQuota } from "../runtime/quota.js";
import { RunFinish } from "../runtime/run-finish.js";
import { AgentLoops, RunSteps } from "../runtime/run-steps.js";
import { consumeTokens, EvalBudget, recordOutcome, runActive } from "./budget.js";
import type { structuralDiff } from "./diff.js";
import { type EvalJobData, evalJobId } from "./jobs.js";
import { type DriftReason, subagentStartedOf } from "./reconstruct.js";
import {
  type EvalReplayHooks,
  EvalReplaySeeder,
  type replayRun,
  type runBaseline,
} from "./run-replay.js";
import { caseBase, type EvalCandidate, versionDefinition } from "./runs.service.js";
import { readSnapshot, toEvents } from "./snapshot.js";
import { type replayStep, resolveCandidate } from "./step-replay.js";
import { failCaseResults, skipCaseResults } from "./worker/case-cleanup.js";
import { currentTemplate, replayLoopDeps } from "./worker/helpers.js";
import { judgeLeftover } from "./worker/judge-runner.js";
import { runStepCase } from "./worker/step-runner.js";
import {
  EVAL_MAX_RETRIES,
  EVAL_MAX_STALLED_COUNT,
  EVAL_QUOTA_RETRY_MS,
  EVAL_REPLAY_HOOKS,
  type EvalWorkerDeps,
  type EvalWorkerStore,
  type Grading,
  type ResultErrorPayload,
  UNFINISHED,
} from "./worker/types.js";
import { runWholeCase } from "./worker/whole-runner.js";

export {
  currentTemplate,
  EVAL_MAX_RETRIES,
  EVAL_MAX_STALLED_COUNT,
  EVAL_QUOTA_RETRY_MS,
  EVAL_REPLAY_HOOKS,
  replayLoopDeps,
};

/**
 * Eval worker (started only in processes with the `worker` role): consumes `cap-kernel-evals`
 * jobs, replaying one case per job.
 * - Inactive run (cancelled / capped / breaker tripped / finished) -> remaining results `skipped`.
 * - Org concurrency quota `capk:org-evals:<orgId>` (`evals.orgConcurrency`) full -> delay 5000ms.
 * - Claim-scoped writes (`claimed_by` UUID per execution) prevent stale executions from overwriting
 *   results while still billing any model requests that were sent.
 * - Multi-replica safe: all shared state lives in PG / Redis; stalled jobs are re-taken by BullMQ.
 */
@Injectable()
// org-filter: queue worker of cap-kernel-evals: every id it uses is the kernel-written job payload
// (runId, caseId of one run in one org, enqueued by EvalRunsService.start) or a result row of that
// run it claimed; no caller input reaches these queries
export class EvalWorker {
  private worker: Worker<EvalJobData> | undefined;
  /** Jobs currently executing in this process: aborted on shutdown so they return to the queue. */
  private readonly active = new Set<AbortController>();
  private closing = false;
  private readonly d: EvalWorkerDeps;
  private readonly store: EvalWorkerStore;

  constructor(
    @Inject(KernelDb) kdb: KernelDb,
    @Inject(EVAL_QUOTA) quota: OrgQuota,
    @Inject(KernelConfigService) config: KernelConfigService,
    @Inject(KERNEL_LOGGER) log: KernelLogger,
    @Inject(ModelPurposesService) purposes: ModelPurposesService,
    @Inject(ProviderRegistry) registry: ProviderRegistry,
    @Inject(RunSteps) steps: RunSteps,
    @Inject(AgentLoops) loops: AgentLoops,
    @Inject(EventLog) eventLog: EventLog,
    @Inject(RunFinish) runFinish: RunFinish,
    @Inject(KyselyCheckpointSaver) checkpoints: KyselyCheckpointSaver,
    @Inject(EvalReplaySeeder) seeder: EvalReplaySeeder,
    @Inject(EvalBudget) budget: EvalBudget,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Optional() @Inject(EVAL_REPLAY_HOOKS) hooks?: EvalReplayHooks,
  ) {
    const stepDeps = steps.deps;
    this.d = {
      get db(): KernelSchemaDb {
        return kdb.db;
      },
      quota,
      config,
      log,
      purposes,
      budget,
      // Media is fetched via the org-scoped attachment interface for the snapshot's org and conversation
      replay: {
        registry,
        config,
        compactionSettings: stepDeps.compactionSettings,
        ...(stepDeps.hooks !== undefined && { hooks: stepDeps.hooks }),
        ...(stepDeps.media !== undefined && { media: stepDeps.media }),
      },
      // Full-run replay uses the same LangGraphLoop factory with RecordedToolPipeline (never runs live tools)
      runReplay: {
        get db(): KernelSchemaDb {
          return kdb.db;
        },
        eventLog,
        seeder,
        runFinish,
        config,
        log,
        registry,
        ...(stepDeps.media !== undefined && { media: stepDeps.media }),
        checkpoints,
        // Replays run model-request hooks without publishing progress on a live conversation.
        loop: (d) => loops.create(replayLoopDeps(stepDeps, d)),
        ...(hooks !== undefined && { hooks }),
      },
    };
    this.store = {
      resultError: (data, resultId, claim, error, denial) =>
        this.resultError(data, resultId, claim, error, denial),
      consumeDirectUsage: (orgId, runId, tokens, ref, usage) =>
        this.consumeDirectUsage(orgId, runId, tokens, ref, usage),
      writeStepResultIn: (data, resultId, claim, result, diff, grade, tokens) =>
        this.writeStepResultIn(data, resultId, claim, result, diff, grade, tokens),
      writeRunResultIn: (runId, resultId, claim, r) =>
        this.writeRunResultIn(runId, resultId, claim, r),
      writeJudgeResultIn: (resultId, claim, stored, status, denial) =>
        this.writeJudgeResultIn(resultId, claim, stored, status, denial),
      skipCase: (data) => this.skipCase(data),
    };
  }

  /**
   * Starts consuming with the `cap-kernel-evals` processor's worker (worker role, after the
   * extensions loaded; built with `autorun: false`).
   */
  start(worker: Worker<EvalJobData>): void {
    if (this.worker || this.closing) return;
    this.worker = worker;
    void worker.run().catch((err) => this.onError(err));
  }

  /** The worker's `error` event. */
  onError(err: Error): void {
    this.d.log.error("eval worker error", { err });
  }

  /** The worker's `failed` event. */
  onFailed(job: Job<EvalJobData> | undefined, err: Error): void {
    // A requeue (quota full, shutdown) is no failure; BullMQ emits none for these, kept explicit
    if (!job || isRequeueSignal(err)) return;
    // Transient failures outside the handler (PG/Redis) retry via BullMQ backoff until attempts exhaust or stalled
    if (job.attemptsMade < (job.opts.attempts ?? 1) && !/stalled/i.test(err.message)) {
      this.d.log.warn("eval job attempt failed; retrying", { jobId: job.id, err });
      return;
    }
    this.d.log.error("eval job failed", { jobId: job.id, err });
    // Job will not run again: mark remaining case results error so the eval run does not stall
    void this.inRunOrg(job.data, (data) => this.failCase(data, err)).catch((e) =>
      this.d.log.error("cannot mark failed eval job", { jobId: job.id, err: e }),
    );
  }

  /** Stops taking jobs, aborts in-flight jobs (returning them to the queue), and waits up to `budgetMs`. */
  async close(budgetMs: number): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    this.closing = true;
    await worker.pause(true).catch(() => {});
    for (const ac of this.active) ac.abort();
    const done = await waitWithin(worker.close(), budgetMs);
    if (!done) await worker.close(true).catch(() => {});
  }

  /** One job: replays one case (the processor runs it in `runJob`). */
  async process(job: Job<EvalJobData>, token: string | undefined): Promise<void> {
    await this.inRunOrg(job.data, (data) => this.processInOrg(job, token, data));
  }

  private async inRunOrg(
    data: EvalJobData,
    handle: (data: EvalJobData) => Promise<void>,
  ): Promise<void> {
    // org-filter: deployment-wide lookup of the owner of a queued eval run
    const run = await asPlatform("resolve the org of a queued eval run", () =>
      this.d.db
        .selectFrom("eval_runs")
        .select("org_id")
        .where("id", "=", data.runId)
        .executeTakeFirst(),
    );
    if (run) await withOrgScope(run.org_id, () => handle({ ...data, orgId: run.org_id }));
  }

  private async processInOrg(
    job: Job<EvalJobData>,
    token: string | undefined,
    data: EvalJobData,
  ): Promise<void> {
    const { runId, orgId } = data;
    const jobId = job.id ?? evalJobId(runId, data.caseId);
    if (!(await runActive(this.d.db, runId))) {
      await this.skipCase(data);
      await this.d.budget.recountCases(runId);
      return;
    }
    const limit = this.d.config.get().evals.orgConcurrency;
    // Fresh claim per execution so stalled/superseded executions cannot overwrite results or release a newer slot
    const claim = randomUUID();
    const member = `${jobId}-${claim}`;
    // the slot is renewed every lease / 3 by the lock service's watchdog until released
    const slot = await this.d.quota.enter(orgId, member, limit, ORG_QUOTA_LEASE_MS);
    if (!slot) {
      // Quota full: retry after a fixed 5s delay rather than cross-replica wakeups
      await job.moveToDelayed(Date.now() + EVAL_QUOTA_RETRY_MS, token);
      throw new DelayedError();
    }
    const ac = new AbortController();
    this.active.add(ac);
    if (this.closing) ac.abort();
    try {
      await this.d.db
        .updateTable("eval_runs")
        .set({ status: "running", started_at: sql`COALESCE(started_at, now())` })
        .where("id", "=", runId)
        .where("status", "=", "queued")
        .execute();
      await this.runCase(data, claim, ac.signal);
    } catch (err) {
      if (ac.signal.aborted) {
        // shutdown: the job goes straight back to the queue; the worker that takes it redoes the
        // `running` result. Awaited, not returned: the `finally` below runs before a returned
        // promise is adopted, so its WaitingError would reject with no handler yet (an
        // unhandled rejection) whenever the move finishes before the slot is released
        await requeueNow(job, token);
      }
      throw err;
    } finally {
      this.active.delete(ac);
      await slot
        .release()
        .catch((err) => this.d.log.warn("eval quota leave failed", { jobId, err }));
    }
    await this.d.budget.recountCases(runId);
  }

  /**
   * Records a result error only while still claimed, then updates the consecutive-error breaker.
   * Returns true if this case should stop (breaker tripped or claim lost).
   */
  private async resultError(
    data: EvalJobData,
    resultId: string,
    claim: string,
    error: ResultErrorPayload,
    denial?: AuditEntry,
  ): Promise<boolean> {
    const db = this.d.db;
    if (!(await this.writeResultErrorIn(resultId, claim, error, denial))) return true;
    const { tripped } = await recordOutcome(
      db,
      data.runId,
      false,
      this.d.config.get().evals.maxConsecutiveErrors,
    );
    if (tripped) {
      this.d.log.warn("eval run stopped after too many consecutive errors", { runId: data.runId });
      await this.skipCase(data);
      return true;
    }
    return false;
  }

  @Transactional({ propagation: "requires_new" })
  private async writeResultErrorIn(
    resultId: string,
    claim: string,
    error: ResultErrorPayload,
    denial?: AuditEntry,
  ): Promise<boolean> {
    const db = this.d.db;
    const w = await db
      .updateTable("eval_results")
      .set({ status: "error", error: JSON.stringify(error), updated_at: sql`now()` })
      .where("id", "=", resultId)
      .where("status", "=", "running")
      .where("claimed_by", "=", claim)
      .executeTakeFirst();
    if (Number(w.numUpdatedRows) === 0) return false;
    if (denial) await audit(db, denial);
    return true;
  }

  /** Replays all unfinished results (and pending leftover judges) of one case. */
  private async runCase(data: EvalJobData, claim: string, signal: AbortSignal): Promise<void> {
    const { runId, caseId } = data;
    const db = this.d.db;
    const [row, run] = await Promise.all([
      db.selectFrom("eval_cases").select("snapshot").where("id", "=", caseId).executeTakeFirst(),
      db
        .selectFrom("eval_runs")
        .innerJoin("eval_sets", "eval_sets.id", "eval_runs.set_id")
        .select(["eval_runs.candidate", "eval_runs.mode", "eval_runs.judge", "eval_sets.rubric"])
        .where("eval_runs.id", "=", runId)
        .executeTakeFirst(),
    ]);
    if (!row || !run) return;
    const grade: Grading = { judge: run.judge, rubric: run.rubric };
    const s = readSnapshot(row.snapshot);
    const candidate = run.candidate as EvalCandidate;
    // Unfinished results plus `done` results whose judge is still pending after a crash/shutdown
    const pending = await db
      .selectFrom("eval_results")
      .select(["id", "model_call_seq", "status"])
      .where("run_id", "=", runId)
      .where("case_id", "=", caseId)
      .where((eb) =>
        eb.or([
          eb("status", "in", [...UNFINISHED]),
          eb.and([eb("status", "=", "done"), eb("judge_status", "=", "pending")]),
        ]),
      )
      .orderBy("model_call_seq")
      .execute();
    if (pending.length === 0) return;

    const base = await caseBase(db, s);
    const source =
      s.subagent !== undefined ? subagentStartedOf(toEvents(s))?.template.source : undefined;
    const resolved = base
      ? resolveCandidate(
          base,
          candidate,
          await versionDefinition(db, s.agentId, candidate.agentVersion),
          source,
        )
      : null;
    if (resolved?.changed) {
      const template = await currentTemplate(db, s);
      if (template !== undefined) resolved.subagentTemplate = template;
    }
    if (run.mode === "run") {
      const [r] = pending;
      if (!r) return;
      if (r.status === "done") {
        await judgeLeftover(this.d, this.store, data, r.id, claim, signal, s, "run", grade);
      } else {
        await runWholeCase(this.d, this.store, data, claim, signal, s, resolved, r.id, grade);
      }
      return;
    }
    await runStepCase(this.d, this.store, data, claim, signal, s, resolved, pending, grade);
  }

  @Transactional({ propagation: "requires_new" })
  private async writeJudgeResultIn(
    resultId: string,
    claim: string,
    stored: object,
    status: "error" | "done",
    denial?: AuditEntry,
  ): Promise<void> {
    const written = await this.d.db
      .updateTable("eval_results")
      .set({
        judge: JSON.stringify(stored),
        judge_status: status,
        updated_at: sql`now()`,
      })
      .where("id", "=", resultId)
      .where("status", "=", "done")
      .where("judge_status", "=", "pending")
      .where("claimed_by", "=", claim)
      .executeTakeFirst();
    if (denial && Number(written.numUpdatedRows) > 0) await audit(this.d.db, denial);
  }

  /** Step eval and judge calls have no conversation usage event. Settle them with eval usage. */
  @Transactional()
  private async consumeDirectUsage(
    orgId: string,
    runId: string,
    tokens: number,
    ref: { provider?: string; model?: string },
    usage?: ModelUsage,
  ): Promise<{ capped: boolean }> {
    const db = this.d.db;
    const result = await consumeTokens(db, runId, tokens);
    if (!usage || !ref.provider || !ref.model) return result;
    const run = await db
      .selectFrom("eval_runs")
      .select(["org_id", "created_by", sql<Date>`now()`.as("settled_at")])
      .where("id", "=", runId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (run) {
      await recordSettledModelUsage(db, {
        orgId: run.org_id,
        accountId: run.created_by,
        usageSourceId: runId,
        at: run.settled_at,
        usage,
        snapshot: await readPriceSnapshot(db, { provider: ref.provider, model: ref.model }),
      });
    }
    return result;
  }

  /**
   * Persists a step replay result only while still claimed; usage is billed unconditionally via the
   * same atomic `consumeTokens` path.
   */
  @Transactional({ propagation: "requires_new" })
  private async writeStepResultIn(
    { orgId, runId }: EvalJobData,
    resultId: string,
    claim: string,
    result: Awaited<ReturnType<typeof replayStep>>,
    diff: ReturnType<typeof structuralDiff>,
    grade: Grading,
    tokens: number,
  ): Promise<"lost" | "capped" | "ok"> {
    const db = this.d.db;
    const w = await db
      .updateTable("eval_results")
      .set({
        status: "done",
        baseline: JSON.stringify(result.baseline),
        candidate: JSON.stringify(result.candidate),
        diff: JSON.stringify(diff),
        // When judging is enabled, the case is not counted done until the judge finishes
        judge_status: grade.judge ? "pending" : "none",
        drift: result.drift,
        error: null,
        updated_at: sql`now()`,
      })
      .where("id", "=", resultId)
      .where("status", "=", "running")
      .where("claimed_by", "=", claim)
      .executeTakeFirst();
    if (Number(w.numUpdatedRows) === 0) {
      await this.consumeDirectUsage(orgId, runId, tokens, result.candidate, result.candidate.usage);
      return "lost";
    }
    await recordOutcome(db, runId, true, this.d.config.get().evals.maxConsecutiveErrors);
    const { capped } = await this.consumeDirectUsage(
      orgId,
      runId,
      tokens,
      result.candidate,
      result.candidate.usage,
    );
    return capped ? "capped" : "ok";
  }

  /** Persists a full-run replay result while still claimed; returns false if claim was lost. */
  @Transactional({ propagation: "requires_new" })
  private async writeRunResultIn(
    runId: string,
    resultId: string,
    claim: string,
    r: {
      baseline: ReturnType<typeof runBaseline>;
      out: Awaited<ReturnType<typeof replayRun>>;
      diff: ReturnType<typeof structuralDiff>;
      drift: DriftReason[];
      judge: boolean;
    },
  ): Promise<boolean> {
    const db = this.d.db;
    const w = await db
      .updateTable("eval_results")
      .set({
        status: "done",
        baseline: JSON.stringify(r.baseline),
        candidate: JSON.stringify(r.out),
        diff: JSON.stringify(r.diff),
        judge_status: r.judge ? "pending" : "none",
        drift: r.drift,
        error: null,
        eval_conversation_id: r.out.conversationId,
        updated_at: sql`now()`,
      })
      .where("id", "=", resultId)
      .where("status", "=", "running")
      .where("claimed_by", "=", claim)
      .executeTakeFirst();
    if (Number(w.numUpdatedRows) === 0) return false;
    await recordOutcome(db, runId, true, this.d.config.get().evals.maxConsecutiveErrors);
    return true;
  }

  private skipCase(data: EvalJobData): Promise<void> {
    return skipCaseResults(this.d, data);
  }

  private failCase(data: EvalJobData, err: Error): Promise<void> {
    return failCaseResults(this.d, data, err);
  }
}
