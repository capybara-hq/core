import { Inject, Injectable } from "@nestjs/common";
import type { EvalResultStatus, EvalRunStatus, KernelSchemaDb } from "../db/kernel-schema.js";
import { SettingsService } from "../identity/settings.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import type { Page, Paged } from "../infra/paging/paged-read.js";
import { PricesService } from "../models/prices.js";
import { ModelPurposesService } from "../models/purposes.js";
import { OrgLock } from "../orgs/org-lock.js";
import { ProviderRegistry } from "../runtime/providers.js";
import { EvalBudget } from "./budget.js";
import { EvalJobs } from "./jobs.js";
import { resultNotFound, resultView, runNotFound, UUID } from "./runs/helpers.js";
import {
  executeCancelInTx,
  executeLabelInTx,
  executeStartInTx,
  prepareStart,
} from "./runs/mutations.js";
import { estimateRun } from "./runs/planning.js";
import {
  getResult,
  getRun,
  listResults,
  listResultsLight,
  listRunsForSet,
} from "./runs/queries.js";
import type {
  EvalEstimate,
  EvalResultLight,
  EvalResultView,
  EvalRunStartInput,
  EvalRunsDeps,
  EvalRunView,
  EvalSummary,
  EvalTokenCaps,
  JudgePricing,
  PlannedCase,
  ResultRow,
} from "./runs/types.js";
import type { EvalCandidate } from "./step-replay.js";

export { EVAL_QUEUE_NAME, type EvalJobData, evalJobId } from "./jobs.js";
export { caseBase, versionDefinition } from "./runs/helpers.js";
export type {
  EvalCandidate,
  EvalEstimate,
  EvalResultLight,
  EvalResultStatus,
  EvalResultView,
  EvalRunStatus,
  EvalRunView,
  EvalSummary,
  EvalTokenCaps,
};

/**
 * Eval runs (D5, C7): estimate, start (validate candidate, pre-create results, owe one job per case),
 * inspect, paginate results, cancel, and label. Execution lives in `evals/worker.ts`.
 * Write operations lock the org row in a transaction and re-check `evals.manage`.
 */
@Injectable()
export class EvalRunsService {
  private readonly d: EvalRunsDeps;

  constructor(
    @Inject(KernelDb) kdb: KernelDb,
    @Inject(OrgLock) orgLock: OrgLock,
    @Inject(LockService) locks: LockService,
    @Inject(KernelConfigService) config: KernelConfigService,
    @Inject(ProviderRegistry) registry: ProviderRegistry,
    @Inject(PricesService) prices: PricesService,
    @Inject(SettingsService) settings: SettingsService,
    @Inject(EvalJobs) jobs: EvalJobs,
    @Inject(EvalBudget) budget: EvalBudget,
    @Inject(ModelPurposesService) purposes: ModelPurposesService,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {
    this.d = {
      orgLock,
      get db(): KernelSchemaDb {
        return kdb.db;
      },
      locks,
      config,
      registry,
      prices,
      settings,
      jobs,
      budget,
      purposes,
    };
  }

  async estimate(
    orgId: string,
    setId: string,
    input: EvalRunStartInput,
  ): Promise<{ estimate: EvalEstimate } & EvalTokenCaps> {
    return estimateRun(this.d, orgId, setId, input);
  }

  /**
   * Start a run: validates token cap ([1, `evals.maxTokenCap`], default `evals.defaultTokenCap`),
   * candidate, and judge purpose; throws `eval.nothing_to_replay` if no cases are replayable.
   * One transaction writes the run row and its pending results and owes one case job per valid case
   * (transactional outbox spec §3): the outbox adds them after the commit, so a run never waits for
   * a job that was never added.
   */
  async start(
    orgId: string,
    actor: string,
    setId: string,
    input: EvalRunStartInput,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<EvalRunView> {
    const { agentId, tokenCap, planned, judge } = await prepareStart(this.d, orgId, setId, input);
    const { runId } = await this.startIn(
      orgId,
      actor,
      setId,
      agentId,
      input,
      tokenCap,
      planned,
      judge,
      actorTokenId,
      auditDetail,
    );
    return this.get(orgId, runId);
  }

  /** The run row, its pending results and its owed case jobs, in a transaction of their own. */
  @Transactional({ propagation: "requires_new" })
  private async startIn(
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
    return executeStartInTx(
      this.d,
      orgId,
      actor,
      setId,
      agentId,
      input,
      tokenCap,
      planned,
      judge,
      actorTokenId,
      auditDetail,
    );
  }

  async get(orgId: string, runId: string): Promise<EvalRunView> {
    return getRun(this.d, orgId, runId);
  }

  async listForSet(
    orgId: string,
    setId: string,
    q: { page: number; size: number; asOf?: string },
  ): Promise<Paged<EvalRunView>> {
    return listRunsForSet(this.d, orgId, setId, q);
  }

  async results(
    orgId: string,
    actor: string,
    runId: string,
    q: { page: number; size: number },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<Page<EvalResultView>> {
    return listResults(this.d, orgId, actor, runId, q, actorTokenId, auditDetail);
  }

  async resultsLight(
    orgId: string,
    actor: string,
    runId: string,
    q: { page: number; size: number },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<Page<EvalResultLight>> {
    return listResultsLight(this.d, orgId, actor, runId, q, actorTokenId, auditDetail);
  }

  async result(
    orgId: string,
    actor: string,
    runId: string,
    resultId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<EvalResultView> {
    return getResult(this.d, orgId, actor, runId, resultId, actorTokenId, auditDetail);
  }

  /**
   * Cancel a run: queued/running -> cancelled, unstarted results become skipped immediately;
   * in-flight requests finish and write normally (C7), no new requests are sent.
   * Already finished -> `eval.run_finished`.
   */
  async cancel(
    orgId: string,
    actor: string,
    runId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<EvalRunView> {
    if (!UUID.test(runId)) throw runNotFound();
    await this.get(orgId, runId);
    await this.cancelIn(orgId, actor, runId, actorTokenId, auditDetail);
    return this.get(orgId, runId);
  }

  /**
   * Human labeling (D3): mark pass/fail (with optional note), or `label: null` to clear label and note.
   * Deleted eval set or result outside org -> `eval.result_not_found`.
   * Locks org and checks `evals.manage` in a transaction, and audits `eval.result_labeled` (without note text).
   */
  async label(
    orgId: string,
    actor: string,
    resultId: string,
    input: { label: "pass" | "fail" | null; note?: string },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<EvalResultView> {
    if (!UUID.test(resultId)) throw resultNotFound();
    const row = await this.labelIn(orgId, actor, resultId, input, actorTokenId, auditDetail);
    return resultView(row);
  }

  @Transactional({ propagation: "requires_new" })
  private async cancelIn(
    orgId: string,
    actor: string,
    runId: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await executeCancelInTx(this.d, orgId, actor, runId, actorTokenId, auditDetail);
  }

  @Transactional({ propagation: "requires_new" })
  private async labelIn(
    orgId: string,
    actor: string,
    resultId: string,
    input: { label: "pass" | "fail" | null; note?: string },
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<ResultRow> {
    return executeLabelInTx(this.d, orgId, actor, resultId, input, actorTokenId, auditDetail);
  }
}
