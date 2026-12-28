import type { Selectable } from "kysely";
import type {
  EvalResultStatus,
  EvalResultsTable,
  EvalRunStatus,
  JudgeStatus,
  KernelSchemaDb,
} from "../../db/kernel-schema.js";
import type { SettingsService } from "../../identity/settings.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { LockService } from "../../infra/lock/lock.service.js";
import type { ModelPrice, PricesService } from "../../models/prices.js";
import type { ModelPurposesService } from "../../models/purposes.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { ProviderRegistry } from "../../runtime/providers.js";
import type { EvalBudget } from "../budget.js";
import type { EvalJobs } from "../jobs.js";
import type { CasePlan } from "../plan.js";
import type { EvalCandidate } from "../step-replay.js";

/** Pre-run estimate (D5: show expected request count before starting a run). */
export interface EvalEstimate {
  cases: number;
  modelRequests: number;
  judgeRequests: number;
  /** Total tokens: candidate requests + judge requests ({@link judgeTokens}). Token cap checks use this. */
  estimatedTokens: number;
  /** Total cost: candidate (at candidate model price) + judge; null if either part has no price. */
  estimatedCost: number | null;
  /**
   * Judge share (included in total): per result = system prompt + rubric + data wrapper + user request
   * + both replies (candidate estimated equal to baseline) + output cap
   * `min(judge model maxOutputTokens, evals.judgeMaxOutputTokens)`. Zero when judge is off.
   */
  judgeTokens: number;
  /** Judge cost at the effective `eval` purpose model price; null if unmapped or unpriced; 0 when judge is off. */
  judgeCost: number | null;
  currency: string;
}

/** Token caps returned by estimate (D5): deployment default, deployment max, and effective cap. */
export interface EvalTokenCaps {
  defaultTokenCap: number;
  maxTokenCap: number;
  effectiveTokenCap: number;
}

/**
 * Aggregated run summary (F-C2: rates are null when no data exists).
 */
export interface EvalSummary {
  done: number;
  errors: number;
  skipped: number;
  toolCallsMatchRate: number | null;
  meanTextSimilarity: number | null;
  judgePassRate: number | null;
  /** Number of results whose judge call or response parsing failed. */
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
  /** Populated only after the run finishes (null while queued or running). */
  summary: EvalSummary | null;
  /** Reason the run failed (e.g. consecutive-error breaker `eval.too_many_errors`; English, UI maps code via i18n). */
  error: { code: string; message: string } | null;
  createdAt: string;
  finishedAt: string | null;
}

/**
 * Lightweight result view for the results table and polling: omits baseline / candidate / diff / judge
 * payloads and keeps only status and scalars; full content is fetched per result on demand.
 */
export interface EvalResultLight {
  id: string;
  caseId: string;
  step: number | null;
  modelCallSeq: number | null;
  status: EvalResultStatus;
  judgeStatus: JudgeStatus;
  /** Judge verdict; null if not judged or failed. */
  verdict: "pass" | "fail" | null;
  label: "pass" | "fail" | null;
  driftCount: number;
  /** Error code when the result failed. */
  errorCode: string | null;
  /** Structural diff scalars (present only when done). */
  toolCallsMatch: boolean | null;
  textSimilarity: number | null;
  updatedAt: string;
}

/** Full result row view (F-C1: 1-to-1 camelCase mapping of `eval_results`). */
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
  /** Judge status: none / pending / done / error / skipped. */
  judgeStatus: JudgeStatus;
  drift: string[];
  error: unknown | null;
  evalConversationId: string | null;
  label: "pass" | "fail" | null;
  labelNote: string | null;
  labeledBy: string | null;
  labeledAt: string | null;
}

export interface EvalRunStartInput {
  mode: "step" | "run";
  candidate: EvalCandidate;
  judge: boolean;
  tokenCap?: number;
}

export type RunRow = {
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

export type ResultRow = Selectable<EvalResultsTable>;

export interface CaseProblem {
  code: string;
  message: string;
  details?: { path: string; message: string }[];
}

/** Plan for a single case including its id, estimated cost, and any candidate validation problem. */
export interface PlannedCase extends CasePlan {
  caseId: string;
  cost: number | null;
  /** Set when the candidate is invalid for this case's model: not enqueued, recorded directly as error. */
  problem: CaseProblem | null;
}

/** Judge pricing parameters for estimation (rubric, output token cap, and resolved judge model price). */
export interface JudgePricing {
  rubric: string | null;
  maxOutputTokens: number;
  price: ModelPrice | undefined;
  /** Whether the `eval` purpose is mapped (when false, judgeCost is null). */
  mapped: boolean;
}

export interface EvalRunsDeps {
  /** The org row lock (orgs/org-lock.ts): joins the caller's transaction. */
  orgLock: Pick<OrgLock, "lockAndAuthorize">;
  /** The context-aware handle (the `@Transactional` method's transaction, else the pool). */
  readonly db: KernelSchemaDb;
  /** Deduplication lease for results-viewed audit (`SET NX`, key `capk:eval-results-viewed:...`). */
  locks: Pick<LockService, "lease">;
  config: Pick<KernelConfigService, "get">;
  registry: Pick<ProviderRegistry, "resolve">;
  prices: Pick<PricesService, "table">;
  settings: Pick<SettingsService, "get">;
  /** Owes the case jobs in the start transaction. */
  jobs: Pick<EvalJobs, "owe">;
  budget: Pick<EvalBudget, "recountCases" | "skipRun">;
  /** Model purpose mapping: `eval` purpose must be configured when judge is enabled. */
  purposes: Pick<ModelPurposesService, "resolve">;
}
