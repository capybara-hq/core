import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import {
  type AgentDefinition,
  type ModelRef,
  normalizeStoredDefinition,
  paramIssues,
} from "../agents/definition.js";
import {
  effectiveDefinition,
  NO_SELECTION,
  type Selection,
  selectionAt,
} from "../conversations/selection.js";
import type {
  EvalResultStatus,
  EvalResultsTable,
  EvalRunStatus,
  JudgeStatus,
  KernelSchemaDb,
} from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { SettingsService } from "../identity/settings.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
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
} from "../infra/paging/paged-read.js";
import {
  costOf,
  costOfUsageTotals,
  type ModelPrice,
  PricesService,
  priceKey,
} from "../models/prices.js";
import { ModelPurposesService } from "../models/purposes.js";
import { OrgLock } from "../orgs/org-lock.js";
import { ProviderListError, ProviderRegistry } from "../runtime/providers.js";
import { ACTIVE_EVAL_STATUSES, EvalBudget, usageTokens } from "./budget.js";
import { EvalJobs } from "./jobs.js";
import { judgeOverheadTokens } from "./judge.js";
import type { CasePlan } from "./plan.js";
import type { CaseSnapshot } from "./snapshot.js";
import { candidateModel, type EvalCandidate, type SubagentSource } from "./step-replay.js";

export { EVAL_QUEUE_NAME, type EvalJobData, evalJobId } from "./jobs.js";
export type { EvalCandidate, EvalResultStatus, EvalRunStatus };

/** 运行前的估算（D5：运行前显示预计请求数）。 */
export interface EvalEstimate {
  cases: number;
  modelRequests: number;
  judgeRequests: number;
  /** 总数：候选请求 + 评委请求（{@link judgeTokens}）。达到上限的判断按它。 */
  estimatedTokens: number;
  /** 总成本：候选（按候选模型的价格）+ 评委；任一部分没有价格 → null。 */
  estimatedCost: number | null;
  /**
   * 评委的份额（已含在总数里）：每条结果 = 系统提示词 + 评分标准 + 数据外壳 + 用户请求 + 两边回复（候选按与基线同量估算）
   * + 输出上限 `min(评委模型上限, evals.judgeMaxOutputTokens)`。不开评委为 0。
   */
  judgeTokens: number;
  /** 评委份额的成本，按 `eval` 用途生效的模型的价格；没有映射或没有价格 → null；不开评委为 0。 */
  judgeCost: number | null;
  currency: string;
}

/**
 * 运行的汇总（F-C2：字段按 T6 的完整定义；比率无数据时为 null）。T4 只填计数，
 * `toolCallsMatchRate` / `meanTextSimilarity` / `judgePassRate` / `humanPassRate` 由 T6 填。
 */
/** 估算响应里的 token 上限（D5）：部署默认、部署上限与本次生效的上限。 */
export interface EvalTokenCaps {
  defaultTokenCap: number;
  maxTokenCap: number;
  effectiveTokenCap: number;
}

export interface EvalSummary {
  done: number;
  errors: number;
  skipped: number;
  toolCallsMatchRate: number | null;
  meanTextSimilarity: number | null;
  judgePassRate: number | null;
  /** 评委失败（解析失败 / 请求失败）的结果数。 */
  judgeErrors: number;
  humanPassRate: number | null;
  labeled: number;
  drifted: number;
}

export interface EvalRunView {
  id: string;
  setId: string;
  mode: "step" | "run";
  candidate: EvalCandidate;
  judge: boolean;
  status: EvalRunStatus;
  tokenCap: number;
  tokensUsed: number;
  casesTotal: number;
  casesDone: number;
  estimate: EvalEstimate;
  /** 运行结束后才有（queued / running 时为 null）。 */
  summary: EvalSummary | null;
  /** 运行 failed 的原因（如连续出错熔断 `eval.too_many_errors`；英文，界面按 code 走 i18n）。 */
  error: { code: string; message: string } | null;
  createdAt: string;
  finishedAt: string | null;
}

/**
 * 一条结果的轻量视图（结果表与轮询用）：不含基线 / 候选 / 差异 / 评委全文，只有状态与标量；完整内容按需读单条。
 */
export interface EvalResultLight {
  id: string;
  caseId: string;
  step: number | null;
  modelCallSeq: number | null;
  status: EvalResultStatus;
  judgeStatus: JudgeStatus;
  /** 评委结论；没有结论（未评、失败）为 null。 */
  verdict: "pass" | "fail" | null;
  label: "pass" | "fail" | null;
  driftCount: number;
  /** 结果出错时的错误码。 */
  errorCode: string | null;
  /** 结构差异的两个标量（done 才有）。 */
  toolCallsMatch: boolean | null;
  textSimilarity: number | null;
  updatedAt: string;
}

/** 一条结果（F-C1：与 `eval_results` 行一一对应，camelCase）。 */
export interface EvalResultView {
  id: string;
  caseId: string;
  step: number | null;
  modelCallSeq: number | null;
  status: EvalResultStatus;
  baseline: unknown | null;
  candidate: unknown | null;
  diff: unknown | null;
  judge: unknown | null;
  /** 评委状态：none（不评）/ pending / done / error / skipped。 */
  judgeStatus: JudgeStatus;
  drift: string[];
  error: unknown | null;
  evalConversationId: string | null;
  label: "pass" | "fail" | null;
  labelNote: string | null;
  labeledBy: string | null;
  labeledAt: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const setNotFound = () => new ApiError("eval.set_not_found", "Eval set not found");
const runNotFound = () => new ApiError("eval.run_not_found", "Eval run not found");
const candidateInvalid = (message: string, details: { path: string; message: string }[]) =>
  new ApiError("eval.candidate_invalid", message, details);

/** 预建结果时每条 INSERT 的行数。 */
const INSERT_CHUNK = 500;

/**
 * 用例的原版本与定义：快照里的；快照缺（较早的快照）时查 `agent_versions`。The definition is the
 * one the run used: with the person's model / effort switch in effect at its `run_started`
 * applied (UI refresh B, `selectionAt`), which is also returned as `selection`.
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
  // 调用方一般已经过 readSnapshot；这里再规范化一次（幂等），不依赖调用方
  if (fromSnap) return of(fromSnap);
  const row = await db
    .selectFrom("agent_versions")
    .select("definition")
    .where("agent_id", "=", s.agentId)
    .where("version", "=", s.agentVersion)
    .executeTakeFirst();
  return row ? of(row.definition) : null;
}

/** 候选 agent 版本的定义（没给版本 → undefined）。 */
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

type RunRow = {
  id: string;
  set_id: string;
  mode: "step" | "run";
  candidate: unknown;
  judge: boolean;
  status: EvalRunStatus;
  token_cap: string | number | bigint;
  tokens_used: string | number | bigint;
  cases_total: number;
  cases_done: number;
  estimate: unknown;
  error: unknown;
  created_at: Date;
  finished_at: Date | null;
};

const RUN_COLUMNS = [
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

const iso = (d: Date | null) => (d === null ? null : new Date(d).toISOString());

/** 聚合出的比率（PG numeric / float 读出为字符串）；没有数据为 null。 */
const rate = (v: string | number | null | undefined): number | null =>
  v === null || v === undefined ? null : Number(v);

type ResultRow = Selectable<EvalResultsTable>;

/** 一行 `eval_results` 的视图。 */
function resultView(r: ResultRow): EvalResultView {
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

const resultNotFound = () => new ApiError("eval.result_not_found", "Eval result not found");

/** 轻量视图的列（JSON 里只取标量，不读内容块）。 */
const LIGHT_COLUMNS = [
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

/** 查看结果的审计去重：每位查看者每次运行每小时一条（Redis 键带 TTL，多副本共享）。 */
const RESULTS_VIEWED_TTL_SECONDS = 3600;
const resultsViewedKey = (runId: string, accountId: string) =>
  `capk:eval-results-viewed:${runId}:${accountId}`;

/** 一个用例的计划（含用例 id 与成本）。 */
interface PlannedCase extends CasePlan {
  caseId: string;
  cost: number | null;
  /** 候选落到该用例上不合法（参数不符该用例所用模型的声明等）：不入队，结果直接记为这个错误。 */
  problem: CaseProblem | null;
}

interface CaseProblem {
  code: string;
  message: string;
  details?: { path: string; message: string }[];
}

interface EvalRunsDeps {
  /** The org row lock (orgs/org-lock.ts): joins the caller's transaction. */
  orgLock: Pick<OrgLock, "lockAndAuthorize">;
  /** The context-aware handle (the `@Transactional` method's transaction, else the pool). */
  readonly db: KernelSchemaDb;
  /** 查看结果审计的去重标记（`SET NX`，键 `capk:eval-results-viewed:…`）。 */
  locks: Pick<LockService, "lease">;
  config: Pick<KernelConfigService, "get">;
  registry: Pick<ProviderRegistry, "resolve">;
  prices: Pick<PricesService, "table">;
  settings: Pick<SettingsService, "get">;
  /** Owes the case jobs in the start transaction. */
  jobs: Pick<EvalJobs, "owe">;
  budget: Pick<EvalBudget, "recountCases" | "skipRun">;
  /** 模型用途映射：开评委时 `eval` 用途必须已映射（否则 `model.unconfigured`）；估算按它给评委定价。 */
  purposes: Pick<ModelPurposesService, "resolve">;
}

/** 估算评委份额用的设置：评分标准、输出上限与评委模型的价格（没有映射为 undefined）。 */
interface JudgePricing {
  rubric: string | null;
  maxOutputTokens: number;
  price: ModelPrice | undefined;
  /** 评委用途已映射（没有映射时评委成本为 null）。 */
  mapped: boolean;
}

/**
 * 评测运行（D5、C7）：估算、启动（校验候选、预建结果、每个用例入队一个任务）、查看、结果分页、取消。
 * 执行在 `evals/worker.ts`。写操作在事务里锁组织行并复核角色（`evals.manage`）。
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

  private async liveSet(
    orgId: string,
    setId: string,
  ): Promise<{ agent_id: string; rubric: string | null }> {
    if (!UUID.test(setId)) throw setNotFound();
    const set = await this.d.db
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
   * 解析模型；不存在 / 不可用 → `eval.candidate_invalid`（供应商列表暂时失败照常抛出）。
   * Resolved for the org (its effective provider config), as the runtime does; per-org model
   * admission must cover eval candidates the same way.
   */
  private async resolveModel(orgId: string, ref: ModelRef) {
    try {
      return await this.d.registry.resolve(orgId, ref);
    } catch (e) {
      if (e instanceof ProviderListError) throw e;
      if (e instanceof ApiError && e.code === "agent.model_unavailable") {
        throw candidateInvalid(`Model ${ref.provider}/${ref.model} is not available`, [
          { path: "candidate.model", message: "model is not available" },
        ]);
      }
      throw e;
    }
  }

  /**
   * 校验候选：版本存在（该集合的 agent）、模型可解析、参数按所用模型的声明严格通过（`paramIssues`）。
   * 所用模型 = 候选模型，否则候选版本的模型，否则 agent 当前版本的模型。返回候选版本的定义。
   */
  private async checkCandidate(
    orgId: string,
    agentId: string,
    c: EvalCandidate,
  ): Promise<AgentDefinition | undefined> {
    const versionDef = await versionDefinition(this.d.db, agentId, c.agentVersion);
    if (c.agentVersion !== undefined && versionDef === undefined) {
      throw candidateInvalid(`Agent version ${c.agentVersion} does not exist`, [
        { path: "candidate.agentVersion", message: "version does not exist" },
      ]);
    }
    let model = c.model ?? versionDef?.model;
    if (model === undefined && c.modelParams !== undefined) {
      const current = await this.d.db
        .selectFrom("agents as a")
        .innerJoin("agent_versions as v", (j) =>
          j.onRef("v.agent_id", "=", "a.id").onRef("v.version", "=", "a.current_version"),
        )
        .select("v.definition")
        .where("a.id", "=", agentId)
        .where("a.org_id", "=", orgId)
        .executeTakeFirst();
      model = (current?.definition as unknown as AgentDefinition | undefined)?.model;
    }
    if (model === undefined) return versionDef;
    const { info } = await this.resolveModel(orgId, model);
    if (c.modelParams !== undefined) {
      const issues = paramIssues("candidate.modelParams", info.parameters, c.modelParams);
      if (issues.length > 0) throw candidateInvalid("Invalid candidate model parameters", issues);
    }
    return versionDef;
  }

  /**
   * 各用例的回放计划与成本：只读写入时存好的列（`plan_step` / `plan_run`、`base_model`），不读快照。
   * 给了候选参数时按每个用例实际所用的模型严格校验（同一模型在一次调用里只解析一次）。
   */
  private async plan(
    orgId: string,
    setId: string,
    mode: "step" | "run",
    c: EvalCandidate,
    versionDef: AgentDefinition | undefined,
  ): Promise<PlannedCase[]> {
    const table = await this.d.prices.table();
    const versionOnly = c.agentVersion !== undefined && c.model === undefined;
    const rows = await this.d.db
      .selectFrom("eval_cases")
      .select([
        "id",
        "base_model",
        sql<unknown>`${sql.ref(mode === "step" ? "plan_step" : "plan_run")}`.as("plan"),
        // a child case keeps its own model under a version candidate (unless an org agent's):
        // its sub-agent source is read from the snapshot only when that matters
        (versionOnly
          ? sql<
              string | null
            >`jsonb_path_query_first(snapshot, '$.events[*] ? (@.type == "subagent_started").payload.template.source') #>> '{}'`
          : sql<string | null>`null`
        ).as("subagent_source"),
      ])
      .where("set_id", "=", setId)
      .where("org_id", "=", orgId)
      .orderBy("created_at")
      .orderBy("id")
      .execute();
    const out: PlannedCase[] = [];
    const infos = new Map<
      string,
      Awaited<ReturnType<ProviderRegistry["resolve"]>>["info"] | null
    >();
    for (const row of rows) {
      const p = row.plan as CasePlan;
      if (p.results.length === 0) continue;
      const baseModel = row.base_model as ModelRef | null;
      // 没有原版本定义（base_model 为 null）时 worker 会把结果记 eval.definition_missing，不发请求
      const source = (row.subagent_source ?? undefined) as SubagentSource | undefined;
      const model = baseModel
        ? candidateModel(baseModel, c, versionDef, p.switchedModel, source)
        : (c.model ?? null);
      const price = model ? table.get(priceKey(model.provider, model.model)) : undefined;
      // 候选参数按每个用例实际所用的模型严格校验（没给候选模型 / 版本时，所用模型是该用例自己的）
      let problem: CaseProblem | null = null;
      if (c.modelParams !== undefined && model) {
        const key = priceKey(model.provider, model.model);
        if (!infos.has(key)) {
          try {
            infos.set(key, (await this.d.registry.resolve(orgId, model)).info);
          } catch (e) {
            if (e instanceof ProviderListError) throw e;
            if (!(e instanceof ApiError && e.code === "agent.model_unavailable")) throw e;
            infos.set(key, null);
          }
        }
        const info = infos.get(key);
        if (!info) {
          problem = {
            code: "run.model_unavailable",
            message: `Model ${model.provider}/${model.model} is not available`,
          };
        } else {
          const issues = paramIssues("candidate.modelParams", info.parameters, c.modelParams);
          if (issues.length > 0) {
            problem = {
              code: "eval.candidate_invalid",
              message: `Invalid candidate model parameters for ${model.provider}/${model.model}`,
              details: issues,
            };
          }
        }
      }
      const cost = problem ? 0 : costOfUsageTotals(p.usage, price, p.cacheWriteByTtl);
      out.push({ ...p, caseId: row.id, cost, problem });
    }
    return out;
  }

  /**
   * 评委份额的估算设置（不开评委 → null）：输出上限 `min(评委模型上限, evals.judgeMaxOutputTokens)`、评委模型的价格。
   * `eval` 用途没有映射时照常估算 token（按配置的上限），成本未知。
   */
  private async judgePricing(
    orgId: string,
    rubric: string | null,
    judge: boolean,
  ): Promise<JudgePricing | null> {
    if (!judge) return null;
    const configured = this.d.config.get().evals.judgeMaxOutputTokens;
    let target: Awaited<ReturnType<ModelPurposesService["resolve"]>>;
    try {
      target = await this.d.purposes.resolve(orgId, "eval");
    } catch (e) {
      if (e instanceof ApiError && e.code === "model.unconfigured") {
        return { rubric, maxOutputTokens: configured, price: undefined, mapped: false };
      }
      throw e;
    }
    let maxOutputTokens = configured;
    try {
      const { info } = await this.d.registry.resolve(orgId, target.model);
      maxOutputTokens = Math.min(configured, info.maxOutputTokens);
    } catch (e) {
      if (e instanceof ProviderListError) throw e;
      if (!(e instanceof ApiError && e.code === "agent.model_unavailable")) throw e;
    }
    const table = await this.d.prices.table();
    return {
      rubric,
      maxOutputTokens,
      price: table.get(priceKey(target.model.provider, target.model.model)),
      mapped: true,
    };
  }

  /** 估算只算会发请求的用例（候选不合法的用例不发请求）；开评委时评委份额单列，也计入总数。 */
  private async summarize(all: PlannedCase[], judge: JudgePricing | null): Promise<EvalEstimate> {
    const plans = all.filter((p) => p.problem === null);
    const { priceCurrency } = await this.d.settings.get();
    let cost: number | null = 0;
    for (const p of plans) cost = cost === null || p.cost === null ? null : cost + p.cost;
    const judgeRequests = judge ? plans.reduce((n, p) => n + p.results.length, 0) : 0;
    let judgeTokens = 0;
    let judgeCost: number | null = 0;
    if (judge && judgeRequests > 0) {
      const input =
        judgeRequests * judgeOverheadTokens(judge.rubric) +
        plans.reduce((n, p) => n + (p.judgeContextTokens ?? 0), 0);
      const output = judgeRequests * judge.maxOutputTokens;
      judgeTokens = input + output;
      judgeCost = judge.mapped
        ? costOf(
            { inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 },
            judge.price,
          )
        : null;
    }
    return {
      cases: plans.length,
      modelRequests: plans.reduce((n, p) => n + p.modelRequests, 0),
      judgeRequests,
      estimatedTokens: plans.reduce((n, p) => n + usageTokens(p.usage), 0) + judgeTokens,
      estimatedCost:
        plans.length === 0 ? 0 : cost === null || judgeCost === null ? null : cost + judgeCost,
      judgeTokens,
      judgeCost,
      currency: priceCurrency,
    };
  }

  /**
   * 集合的 agent 已删除 → `agent.not_found`（删除 agent 会取消它的运行；之后再估算 / 启动只会建出全部跳过的运行）。
   * 在事务里调用时 FOR SHARE，与删除 agent 互斥。
   */
  private async assertAgentLive(orgId: string, agentId: string, forShare = false): Promise<void> {
    let q = this.d.db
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

  async estimate(
    orgId: string,
    setId: string,
    input: { mode: "step" | "run"; candidate: EvalCandidate; judge: boolean; tokenCap?: number },
  ): Promise<{ estimate: EvalEstimate } & EvalTokenCaps> {
    const set = await this.liveSet(orgId, setId);
    await this.assertAgentLive(orgId, set.agent_id);
    const caps = this.tokenCaps(input.tokenCap);
    const versionDef = await this.checkCandidate(orgId, set.agent_id, input.candidate);
    const plans = await this.plan(orgId, setId, input.mode, input.candidate, versionDef);
    const judge = await this.judgePricing(orgId, set.rubric, input.judge);
    return { estimate: await this.summarize(plans, judge), ...caps };
  }

  /** token 上限：给了就校验 [1, `evals.maxTokenCap`]，缺省 `evals.defaultTokenCap`（D5）。 */
  private tokenCaps(tokenCap: number | undefined): EvalTokenCaps {
    const { defaultTokenCap, maxTokenCap } = this.d.config.get().evals;
    const effectiveTokenCap = tokenCap ?? defaultTokenCap;
    if (
      !Number.isInteger(effectiveTokenCap) ||
      effectiveTokenCap < 1 ||
      effectiveTokenCap > maxTokenCap
    ) {
      throw new ApiError("eval.token_cap_invalid", `tokenCap must be between 1 and ${maxTokenCap}`);
    }
    return { defaultTokenCap, maxTokenCap, effectiveTokenCap };
  }

  /**
   * 启动：校验 token 上限（[1, `evals.maxTokenCap`]，缺省 `evals.defaultTokenCap`）、候选、评委用途；
   * 没有可回放的 → `eval.nothing_to_replay`。One transaction writes the run row and its pending
   * results and owes one case job per valid case (transactional outbox spec §3): the outbox adds
   * them after the commit, so a run never waits for a job that was never added.
   */
  async start(
    orgId: string,
    actor: string,
    setId: string,
    input: { mode: "step" | "run"; candidate: EvalCandidate; judge: boolean; tokenCap?: number },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<EvalRunView> {
    const set = await this.liveSet(orgId, setId);
    await this.assertAgentLive(orgId, set.agent_id);
    const tokenCap = this.tokenCaps(input.tokenCap).effectiveTokenCap;
    const versionDef = await this.checkCandidate(orgId, set.agent_id, input.candidate);
    if (input.judge) await this.d.purposes.resolve(orgId, "eval");
    const judge = await this.judgePricing(orgId, set.rubric, input.judge);
    const planned = await this.plan(orgId, setId, input.mode, input.candidate, versionDef);
    if (planned.length === 0) {
      throw new ApiError("eval.nothing_to_replay", "The eval set has nothing to replay");
    }
    // 候选对每个用例都不合法：不建运行，直接报第一个问题
    const firstProblem = planned.every((p) => p.problem !== null) ? planned[0]?.problem : null;
    if (firstProblem) {
      throw candidateInvalid(firstProblem.message, firstProblem.details ?? []);
    }

    const { runId } = await this.startIn(
      orgId,
      actor,
      setId,
      set.agent_id,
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
    const db = this.d.db;
    await this.d.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
    // 与删除用例（锁集合行 FOR UPDATE）互斥：之后读到的用例在提交前不会被删
    const locked = await db
      .selectFrom("eval_sets")
      .select("id")
      .where("id", "=", setId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .forShare()
      .executeTakeFirst();
    if (!locked) throw setNotFound();
    await this.assertAgentLive(orgId, agentId, true);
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
    const estimate = await this.summarize(plans, judge);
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
    // 候选不合法的用例：结果直接记错误（计入进度，不入队）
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
    await this.d.budget.recountCases(run.id);
    await this.d.jobs.owe(
      plans
        .filter((p) => p.problem === null)
        .map((p) => ({ runId: run.id, caseId: p.caseId, orgId })),
    );
    return { runId: run.id };
  }

  /** 各运行的汇总（只算已结束的）。 */
  private async summaries(orgId: string, rows: RunRow[]): Promise<Map<string, EvalSummary>> {
    const finished = rows
      .filter((r) => !(ACTIVE_EVAL_STATUSES as readonly string[]).includes(r.status))
      .map((r) => r.id);
    const out = new Map<string, EvalSummary>();
    if (finished.length === 0) return out;
    const agg = await this.d.db
      .selectFrom("eval_results")
      .select([
        "run_id",
        sql<string>`count(*) FILTER (WHERE status = 'done')`.as("done"),
        sql<string>`count(*) FILTER (WHERE status = 'error')`.as("errors"),
        sql<string>`count(*) FILTER (WHERE status = 'skipped')`.as("skipped"),
        sql<string>`count(*) FILTER (WHERE label IS NOT NULL)`.as("labeled"),
        sql<string>`count(*) FILTER (WHERE judge_status = 'error')`.as("judge_errors"),
        sql<string>`count(*) FILTER (WHERE cardinality(drift) > 0)`.as("drifted"),
        // 结构差异只在 done 的结果上有；评委比率只算给出了结论的（解析失败 / 请求失败不计）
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

  private static toView(r: RunRow, summary: EvalSummary | null): EvalRunView {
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

  async get(orgId: string, runId: string): Promise<EvalRunView> {
    if (!UUID.test(runId)) throw runNotFound();
    const r = await this.d.db
      .selectFrom("eval_runs as r")
      .innerJoin("eval_sets as s", "s.id", "r.set_id")
      .select(RUN_COLUMNS.map((c) => `r.${c}` as const))
      .where("r.id", "=", runId)
      .where("r.org_id", "=", orgId)
      .where("s.deleted_at", "is", null)
      .executeTakeFirst();
    if (!r) throw runNotFound();
    const sums = await this.summaries(orgId, [r]);
    return EvalRunsService.toView(r, sums.get(r.id) ?? null);
  }

  /**
   * One page of the set's runs, newest first (`(created_at, id)` descending), by page number on a
   * snapshot (table pagination spec §2.3). Runs are only appended and their sort key never
   * changes, but their ids are random, so the snapshot is a point in time: `asOf` is the database
   * time of the first read, a page lists the runs created at or before it, and later runs count in
   * `newer`. Known caveat (as the audit log's): a run whose transaction started before the
   * snapshot and commits after it may appear inside the snapshot.
   */
  async listForSet(
    orgId: string,
    setId: string,
    q: { page: number; size: number; asOf?: string },
  ): Promise<Paged<EvalRunView>> {
    assertReadablePage(q.page, q.size);
    await this.liveSet(orgId, setId);
    const asOf = q.asOf ?? (await snapshotNow(this.d.db));
    const runs = this.d.db
      .selectFrom("eval_runs")
      .where("set_id", "=", setId)
      .where("org_id", "=", orgId);
    const snapshot = runs.where(sql<boolean>`created_at <= ${asOf}::timestamptz`);
    const counted = await cappedCount(this.d.db, snapshot, PAGED_TOTAL_CAP);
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
            this.d.db,
            runs.where(sql<boolean>`created_at > ${asOf}::timestamptz`),
            PAGED_NEWER_CAP,
          );
    const sums = await this.summaries(orgId, rows);
    return {
      ...pageOf(
        rows.map((r) => EvalRunsService.toView(r, sums.get(r.id) ?? null)),
        q,
        counted,
      ),
      asOf,
      newer: newer.count,
    };
  }

  /**
   * 查看结果的审计 `eval.results_viewed`（结果里有回放出来的对话内容）：每位查看者每次运行每小时一条——Redis
   * `SET NX EX` 去重（多副本共享），轻量轮询因此不会刷审计。Redis 不可用时照写（宁多不漏）。
   */
  private async viewed(
    orgId: string,
    runId: string,
    actor: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    let first = true;
    try {
      first = await this.d.locks.lease(
        resultsViewedKey(runId, actor),
        "1",
        RESULTS_VIEWED_TTL_SECONDS * 1000,
      );
    } catch {
      first = true;
    }
    if (!first) return;
    await audit(this.d.db, {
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
  private resultsQuery(orgId: string, runId: string) {
    return this.d.db
      .selectFrom("eval_results")
      .where("run_id", "=", runId)
      .where("org_id", "=", orgId);
  }

  /** The total of the run's results, after refusing a page past the count cap. */
  private async resultsCount(orgId: string, runId: string, q: { page: number; size: number }) {
    assertReadablePage(q.page, q.size);
    return cappedCount(this.d.db, this.resultsQuery(orgId, runId), PAGED_TOTAL_CAP);
  }

  /** One page of the results, full rows, by page number. Audits the view (deduplicated: {@link viewed}). */
  async results(
    orgId: string,
    actor: string,
    runId: string,
    q: { page: number; size: number },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<Page<EvalResultView>> {
    await this.get(orgId, runId);
    const counted = await this.resultsCount(orgId, runId, q);
    const rows = await this.resultsQuery(orgId, runId)
      .selectAll()
      .orderBy("id")
      .offset(pageOffset(q.page, q.size))
      .limit(q.size)
      .execute();
    await this.viewed(orgId, runId, actor, actorTokenId, auditDetail);
    return pageOf(rows.map(resultView), q, counted);
  }

  /**
   * One page of the results without content blocks (the results table and its polling, which
   * reads the page again), by page number.
   */
  async resultsLight(
    orgId: string,
    actor: string,
    runId: string,
    q: { page: number; size: number },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<Page<EvalResultLight>> {
    await this.get(orgId, runId);
    const counted = await this.resultsCount(orgId, runId, q);
    const rows = await this.resultsQuery(orgId, runId)
      .select(LIGHT_COLUMNS)
      .orderBy("id")
      .offset(pageOffset(q.page, q.size))
      .limit(q.size)
      .execute();
    await this.viewed(orgId, runId, actor, actorTokenId, auditDetail);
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

  /** 一条结果的完整行（查看器按需读取）；不在该运行 / 本组织 → `eval.result_not_found`。写查看审计（去重）。 */
  async result(
    orgId: string,
    actor: string,
    runId: string,
    resultId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<EvalResultView> {
    await this.get(orgId, runId);
    if (!UUID.test(resultId)) throw resultNotFound();
    const row = await this.d.db
      .selectFrom("eval_results")
      .selectAll()
      .where("id", "=", resultId)
      .where("run_id", "=", runId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!row) throw resultNotFound();
    await this.viewed(orgId, runId, actor, actorTokenId, auditDetail);
    return resultView(row);
  }

  /**
   * 取消：queued / running → cancelled，尚未开始的结果立即 skipped；在途请求做完照常写入（C7 在途可超出），
   * 之后的请求不再发。已结束 → `eval.run_finished`。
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
   * 人工标注（D3）：标通过 / 不通过（附可选备注），`label: null` 清除标注与备注。评测集已删除、结果不属于本组织 →
   * `eval.result_not_found`。事务内锁组织并复核 `evals.manage`，写审计 `eval.result_labeled`（不含备注全文）。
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
    await this.d.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
    const r = await this.d.db
      .updateTable("eval_runs")
      .set({ status: "cancelled", finished_at: sql`now()` })
      .where("id", "=", runId)
      .where("org_id", "=", orgId)
      .where("status", "in", [...ACTIVE_EVAL_STATUSES])
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) {
      throw new ApiError("eval.run_finished", "The eval run has already finished");
    }
    // 尚未开始的用例此刻已全部结束：进度立即反映（在途的用例做完后由 worker 再重算）
    await this.d.budget.skipRun(runId);
    await audit(this.d.db, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "eval.run_cancelled",
      target: runId,
      ...(auditDetail !== undefined && { detail: auditDetail }),
    });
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
    await this.d.orgLock.lockAndAuthorize(orgId, actor, "evals.manage");
    // 先锁住这条结果、读出原标注（写进审计）
    const before = await this.d.db
      .selectFrom("eval_results")
      .select("label")
      .where("id", "=", resultId)
      .where("org_id", "=", orgId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw resultNotFound();
    const cleared = input.label === null;
    const r = await this.d.db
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
    await audit(this.d.db, {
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
}
