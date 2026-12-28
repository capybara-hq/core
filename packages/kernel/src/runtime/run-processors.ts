import { hostname } from "node:os";
import { OnWorkerEvent, WorkerHost } from "@nestjs/bullmq";
import { type DynamicModule, Inject, Injectable, Module } from "@nestjs/common";
import type { Job, Worker } from "bullmq";
import type { KernelConfig } from "../config/schema.js";
import {
  PROMPT_SUGGESTION_CONCURRENCY,
  PROMPT_SUGGESTION_QUEUE,
  type PromptSuggestionJob,
  PromptSuggestionQueue,
  PromptSuggestionsModule,
} from "../conversations/prompt-suggestions.js";
import { LOCAL_TITLE_JOB } from "../conversations/title-jobs.js";
import { TITLE_QUEUE, type TitleJob, TitleQueue, TitlesModule } from "../conversations/titles.js";
import { configuredProcessor } from "../infra/queue/configured-processor.js";
import { runJob } from "../infra/queue/run-job.js";
import {
  type RUN_JOB,
  RUN_QUEUE_NAME,
  type RunJobData,
  SUBAGENT_RUN_QUEUE_NAME,
} from "./run-jobs.js";
import { MAX_STALLED_COUNT, RunWorker } from "./run-worker.js";
import { RuntimeModule } from "./runtime.module.js";
import {
  type USAGE_REPORT_JOB,
  USAGE_REPORT_QUEUE,
  UsageReporter,
  type UsageReportJob,
  UsageReportModule,
} from "./usage-report.js";

type RunResult = Awaited<ReturnType<RunWorker["process"]>>;

/** A run job: both run queues carry only {@link RUN_JOB} jobs (the outbox registry's `run`). */
type RunJob = Job<RunJobData, RunResult, typeof RUN_JOB>;

/** The consumer of `cap-kernel-runs` (conversation runs): {@link RunWorker}. */
@Injectable()
export class RunsProcessor extends WorkerHost<Worker<RunJobData, RunResult>> {
  constructor(@Inject(RunWorker) private readonly runs: RunWorker) {
    super();
  }

  process(job: RunJob, token?: string): Promise<RunResult> {
    return runJob(RUN_QUEUE_NAME, job, () => this.runs.process(job, token));
  }

  @OnWorkerEvent("completed")
  completed(job: RunJob, result: RunResult): void {
    this.runs.onCompleted(job, result);
  }

  @OnWorkerEvent("failed")
  failed(job: RunJob | undefined, err: Error): void {
    this.runs.onFailed(job, err);
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.runs.onError(err, RUN_QUEUE_NAME);
  }
}

/** The consumer of `cap-kernel-subagent-runs` (sub-agent runs, spec §7.4): {@link RunWorker}. */
@Injectable()
export class SubagentRunsProcessor extends WorkerHost<Worker<RunJobData, RunResult>> {
  constructor(@Inject(RunWorker) private readonly runs: RunWorker) {
    super();
  }

  process(job: RunJob, token?: string): Promise<RunResult> {
    return runJob(SUBAGENT_RUN_QUEUE_NAME, job, () => this.runs.process(job, token));
  }

  @OnWorkerEvent("completed")
  completed(job: RunJob, result: RunResult): void {
    this.runs.onCompleted(job, result);
  }

  @OnWorkerEvent("failed")
  failed(job: RunJob | undefined, err: Error): void {
    this.runs.onFailed(job, err);
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.runs.onError(err, SUBAGENT_RUN_QUEUE_NAME);
  }
}

/**
 * A delivery job: the usage report queue carries only {@link USAGE_REPORT_JOB} jobs (the outbox
 * registry's `usage-report`).
 */
type UsageJob = Job<UsageReportJob, void, typeof USAGE_REPORT_JOB>;

/** The consumer of `cap-kernel-usage-report`: {@link UsageReporter}. */
@Injectable()
export class UsageReportProcessor extends WorkerHost<Worker<UsageReportJob>> {
  constructor(@Inject(UsageReporter) private readonly reporter: UsageReporter) {
    super();
  }

  process(job: UsageJob, token?: string): Promise<void> {
    return runJob(USAGE_REPORT_QUEUE, job, () => this.reporter.process(job, token));
  }

  @OnWorkerEvent("failed")
  failed(job: Job<UsageReportJob> | undefined, err: Error): void {
    this.reporter.onFailed(job, err);
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.reporter.onError(err);
  }
}

/** The consumer of `cap-kernel-titles`: {@link TitleQueue}. */
@Injectable()
export class TitleProcessor extends WorkerHost<Worker<TitleJob>> {
  constructor(@Inject(TitleQueue) private readonly titles: TitleQueue) {
    super();
  }

  process(job: Job<TitleJob>): Promise<void> {
    return runJob(TITLE_QUEUE, job, () =>
      job.name === LOCAL_TITLE_JOB ? this.titles.processLocal(job) : this.titles.process(job),
    );
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.titles.onError(err);
  }
}

/** The consumer of `cap-kernel-suggestions`: {@link PromptSuggestionQueue}. */
@Injectable()
export class PromptSuggestionProcessor extends WorkerHost<Worker<PromptSuggestionJob>> {
  constructor(@Inject(PromptSuggestionQueue) private readonly suggestions: PromptSuggestionQueue) {
    super();
  }

  process(job: Job<PromptSuggestionJob>): Promise<void> {
    return runJob(PROMPT_SUGGESTION_QUEUE, job, () => this.suggestions.process(job));
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.suggestions.onError(err);
  }
}

/**
 * The runtime's queue consumers: the run worker on both run queues, `usage.report` deliveries,
 * conversation titles and prompt suggestions. Imported only by the worker role (`WorkerModule`),
 * so other roles get no processor and no BullMQ worker. Their worker options come from the
 * startup config (concurrency per queue, the run queues' job lock and stalled detection, which
 * the usage, title and suggestion workers follow). The workers never start by themselves: the
 * worker role (`WorkerRole`) starts them after the extensions loaded, and pauses them on stop.
 */
@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: a Nest dynamic module
export class RuntimeWorkersModule {
  static forRoot(config: KernelConfig): DynamicModule {
    const { workerConcurrency, jobLockMs, stalledIntervalMs } = config.runtime;
    const runs = {
      // the worker name is recorded on the job (BullMQ processedBy): which replica ran it
      name: `${hostname()}-${process.pid}`,
      concurrency: workerConcurrency,
      lockDuration: jobLockMs,
      stalledInterval: stalledIntervalMs,
      maxStalledCount: MAX_STALLED_COUNT,
    };
    return {
      module: RuntimeWorkersModule,
      imports: [RuntimeModule, TitlesModule, PromptSuggestionsModule, UsageReportModule],
      providers: [
        configuredProcessor(RunsProcessor, RUN_QUEUE_NAME, runs),
        configuredProcessor(SubagentRunsProcessor, SUBAGENT_RUN_QUEUE_NAME, runs),
        configuredProcessor(UsageReportProcessor, USAGE_REPORT_QUEUE, {
          concurrency: config.hooks.usageReportConcurrency,
          lockDuration: jobLockMs,
          stalledInterval: stalledIntervalMs,
          maxStalledCount: 3,
        }),
        configuredProcessor(TitleProcessor, TITLE_QUEUE, {
          concurrency: 4,
          lockDuration: jobLockMs,
          stalledInterval: stalledIntervalMs,
          maxStalledCount: 1,
        }),
        configuredProcessor(PromptSuggestionProcessor, PROMPT_SUGGESTION_QUEUE, {
          concurrency: PROMPT_SUGGESTION_CONCURRENCY,
          lockDuration: jobLockMs,
          stalledInterval: stalledIntervalMs,
          maxStalledCount: 1,
        }),
      ],
      exports: [
        RunsProcessor,
        SubagentRunsProcessor,
        UsageReportProcessor,
        TitleProcessor,
        PromptSuggestionProcessor,
      ],
    };
  }
}
