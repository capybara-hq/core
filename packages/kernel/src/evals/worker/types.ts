import type { Logger, ModelUsage } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { ModelBudgetErrorDetail } from "../../models/budget-admission.js";
import type { ModelPurposesService } from "../../models/purposes.js";
import type { AuditEntry, HookDenial } from "../../runtime/hook-calls.js";
import type { OrgQuota } from "../../runtime/quota.js";
import type { EvalBudget } from "../budget.js";
import type { structuralDiff } from "../diff.js";
import type { EvalJobData } from "../jobs.js";
import type { DriftReason } from "../reconstruct.js";
import type { RunReplayDeps, replayRun, runBaseline } from "../run-replay.js";
import type { replayStep, StepReplayDeps } from "../step-replay.js";

/** Delay in milliseconds before retrying a job when the org eval quota is full. */
export const EVAL_QUOTA_RETRY_MS = 5000;

/** Maximum number of retry attempts for retryable replay or judge errors. */
export const EVAL_MAX_RETRIES = 3;

/** Backoff delays (ms) before the nth retry; provider `retryAfterMs` wins up to 30 seconds. */
export const RETRY_DELAYS_MS = [1000, 2000, 4000];
export const MAX_RETRY_AFTER_MS = 30_000;

/** The eval worker's BullMQ stalled-job limit (the processor's `maxStalledCount`). */
export const EVAL_MAX_STALLED_COUNT = 3;

/**
 * Test hooks of the full-run replay and the judge (`EvalReplayHooks`): a provider override in tests
 * (`overrides: [{ provide: EVAL_REPLAY_HOOKS, useValue }]`), absent in production.
 */
export const EVAL_REPLAY_HOOKS = Symbol("EVAL_REPLAY_HOOKS");

export const UNFINISHED = ["pending", "running"] as const;

export class Aborted extends Error {}

export interface EvalWorkerDeps {
  /** The context-aware handle (the `@Transactional` method's transaction, else the pool). */
  readonly db: KernelSchemaDb;
  /** Eval concurrency quota (`capk:org-evals:<orgId>`, `EVAL_QUOTA`). */
  quota: Pick<OrgQuota, "enter">;
  config: Pick<KernelConfigService, "get">;
  log: Logger;
  replay: StepReplayDeps;
  /** Full-run replay (`mode = run`) deps; claim callbacks are supplied per execution. */
  runReplay: Omit<RunReplayDeps, "stillClaimed" | "onSeeded">;
  /** Judge (`eval` purpose): runs once per `done` result when judging is enabled. */
  purposes: Pick<ModelPurposesService, "chat">;
  budget: Pick<EvalBudget, "recountCases">;
}

export interface Failure {
  budget?: ModelBudgetErrorDetail;
  retryable: boolean;
  code: string;
  message: string;
  retryAfterMs?: number;
  denial?: HookDenial;
}

/** Grading settings for one eval run. */
export interface Grading {
  judge: boolean;
  rubric: string | null;
}

export interface ResultErrorPayload {
  code: string;
  message: string;
  budget?: ModelBudgetErrorDetail;
}

export interface PendingEvalResult {
  id: string;
  model_call_seq: string | number | null;
  status: string;
}

/** Transactional and state-mutating callbacks exposed by the `EvalWorker` facade. */
export interface EvalWorkerStore {
  resultError(
    data: EvalJobData,
    resultId: string,
    claim: string,
    error: ResultErrorPayload,
    denial?: AuditEntry,
  ): Promise<boolean>;
  consumeDirectUsage(
    orgId: string,
    runId: string,
    tokens: number,
    ref: { provider?: string; model?: string },
    usage?: ModelUsage,
  ): Promise<{ capped: boolean }>;
  writeStepResultIn(
    data: EvalJobData,
    resultId: string,
    claim: string,
    result: Awaited<ReturnType<typeof replayStep>>,
    diff: ReturnType<typeof structuralDiff>,
    grade: Grading,
    tokens: number,
  ): Promise<"lost" | "capped" | "ok">;
  writeRunResultIn(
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
  ): Promise<boolean>;
  writeJudgeResultIn(
    resultId: string,
    claim: string,
    stored: object,
    status: "error" | "done",
    denial?: AuditEntry,
  ): Promise<void>;
  skipCase(data: EvalJobData): Promise<void>;
}
