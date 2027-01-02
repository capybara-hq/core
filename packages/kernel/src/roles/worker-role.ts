import { Inject, Injectable } from "@nestjs/common";
import { PluginScopeSyncProcessor } from "../catalog/scope-sync-workers.js";
import { TemplateConnectorsProcessor } from "../catalog/template-connectors.processor.js";
import { ChannelsProcessor } from "../channels/channels.module.js";
import { ChannelOutbound } from "../channels/outbound.js";
import { ClientKillExposureProcessor } from "../client/kill-exposure.processor.js";
import type { KernelConfig } from "../config/schema.js";
import {
  ExternalCallsProcessor,
  LocalSendProcessor,
} from "../conversations/external/external-calls.processor.js";
import { PromptSuggestionQueue } from "../conversations/prompt-suggestions.js";
import { TitleQueue } from "../conversations/titles.js";
import { ServiceEventProcessor } from "../device-access/service-events.js";
import { EvalsProcessor } from "../evals/evals.module.js";
import { EvalWorker } from "../evals/worker.js";
import { ExtensionDbReconcileProcessor } from "../extensions/db-login-reconcile.processor.js";
import { LifecycleHooksProcessor } from "../extensions/lifecycle-hooks.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { LockedIntervalScheduler } from "../infra/schedule/locked-interval.js";
import { ScheduledRuns } from "../infra/schedule/scheduled-runs.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { PushProcessor } from "../push/push-processor.js";
import { MaintenanceProcessor } from "../runtime/maintenance.js";
import {
  PromptSuggestionProcessor,
  RunsProcessor,
  SubagentRunsProcessor,
  TitleProcessor,
  UsageReportProcessor,
} from "../runtime/run-processors.js";
import { RunQueue } from "../runtime/run-queue.js";
import { RunWorker } from "../runtime/run-worker.js";
import { UsageReporter } from "../runtime/usage-report.js";
import { ConnectorToolsProcessor } from "../tools/connector-tools.processor.js";
import { ToolWatchProcessor } from "../tools/tool-watch.processor.js";

/**
 * The worker role's parts, driven by `KernelLifecycle` at fixed points of its start order and stop
 * phases (so they stay ordered after the extension load and before the extension host closes): the
 * queue consumers (runs, sub-agent runs, evals, maintenance, the plugin scope sync, lifecycle
 * hook deliveries, push deliveries, connector tool listings, watched-wait polls, template connector ensures, channel deliveries, `usage.report`, titles, prompt suggestions) and the schedulers of the `@LockedCron` / `@LockedInterval` jobs. Provided only by
 * `WorkerModule`, so a process without the worker role has none of them.
 */
@Injectable()
export class WorkerRole {
  /** The startup config (the roles). */
  private readonly config: KernelConfig;
  /** The run worker was started: the runs phase drains it. */
  private runsStarted = false;
  /** The eval worker was started: the runs phase drains it. */
  private evalsStarted = false;

  constructor(
    @Inject(KernelConfigService) config: KernelConfigService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(LockedIntervalScheduler) private readonly intervals: LockedIntervalScheduler,
    @Inject(ScheduledRuns) private readonly scheduledRuns: ScheduledRuns,
    @Inject(RunQueue) private readonly runQueue: RunQueue,
    @Inject(RunWorker) private readonly runWorker: RunWorker,
    @Inject(EvalWorker) private readonly evalWorker: EvalWorker,
    @Inject(UsageReporter) private readonly usageReport: UsageReporter,
    @Inject(TitleQueue) private readonly titles: TitleQueue,
    @Inject(PromptSuggestionQueue) private readonly suggestions: PromptSuggestionQueue,
    @Inject(ChannelOutbound) private readonly channelOutbound: ChannelOutbound,
    @Inject(RunsProcessor) private readonly runsProcessor: RunsProcessor,
    @Inject(SubagentRunsProcessor) private readonly subagentRunsProcessor: SubagentRunsProcessor,
    @Inject(UsageReportProcessor) private readonly usageProcessor: UsageReportProcessor,
    @Inject(TitleProcessor) private readonly titleProcessor: TitleProcessor,
    @Inject(PromptSuggestionProcessor)
    private readonly suggestionProcessor: PromptSuggestionProcessor,
    @Inject(ChannelsProcessor) private readonly channelsProcessor: ChannelsProcessor,
    @Inject(EvalsProcessor) private readonly evalsProcessor: EvalsProcessor,
    @Inject(MaintenanceProcessor) private readonly maintenanceProcessor: MaintenanceProcessor,
    @Inject(ClientKillExposureProcessor) private readonly killExposure: ClientKillExposureProcessor,
    @Inject(PluginScopeSyncProcessor) private readonly scopeProcessor: PluginScopeSyncProcessor,
    @Inject(LifecycleHooksProcessor) private readonly lifecycleProcessor: LifecycleHooksProcessor,
    @Inject(PushProcessor) private readonly pushProcessor: PushProcessor,
    @Inject(ConnectorToolsProcessor)
    private readonly connectorToolsProcessor: ConnectorToolsProcessor,
    @Inject(TemplateConnectorsProcessor)
    private readonly templateConnectorsProcessor: TemplateConnectorsProcessor,
    @Inject(ToolWatchProcessor) private readonly toolWatchProcessor: ToolWatchProcessor,
    @Inject(ServiceEventProcessor) private readonly serviceEventProcessor: ServiceEventProcessor,
    @Inject(LocalSendProcessor) private readonly localSends: LocalSendProcessor,
    @Inject(ExternalCallsProcessor) private readonly externalCallsProcessor: ExternalCallsProcessor,
    @Inject(ExtensionDbReconcileProcessor)
    private readonly extensionDbReconcileProcessor: ExtensionDbReconcileProcessor,
  ) {
    this.config = config.get();
  }

  async prepareQueues(): Promise<void> {
    if (!this.config.directChat) await this.runQueue.holdDirectQueues();
  }

  /**
   * Starts the queue consumers (after the extension load), then opens the schedules' start gate:
   * the cron and interval timers were armed at application bootstrap, but every tick before this
   * point skipped (decision R21 of the Nest kernel spec); the `@LockedInterval({ runOnStart })`
   * jobs run now, in the background (once across replicas starting together).
   */
  start(): void {
    // both run queues' @Processor workers (built with the run config, never autorun)
    this.runWorker.start([this.runsProcessor.worker, this.subagentRunsProcessor.worker]);
    this.runsStarted = true;
    this.evalWorker.start(this.evalsProcessor.worker);
    this.evalsStarted = true;
    // the maintenance queue's one consumer
    this.maintenanceProcessor.start();
    this.killExposure.start();
    this.scopeProcessor.start();
    this.lifecycleProcessor.start();
    this.pushProcessor.start();
    this.connectorToolsProcessor.start();
    // watched-wait polls (`cap-kernel-tool-watch`), after the extensions loaded their watchers
    this.toolWatchProcessor.start();
    this.templateConnectorsProcessor.start();
    // device service events, after the extensions registered their handlers
    this.serviceEventProcessor.start();
    this.localSends.start();
    this.externalCallsProcessor.start();
    // extension login reconciles (`cap-extension-db-reconcile`)
    this.extensionDbReconcileProcessor.start();
    this.channelOutbound.startWorker(this.channelsProcessor.worker);
    this.usageReport.startWorker(this.usageProcessor.worker);
    this.titles.startWorker(this.titleProcessor.worker);
    this.suggestions.startWorker(this.suggestionProcessor.worker);
    if (!this.config.roles.includes("gateway")) {
      this.log.info(
        "this process runs the worker role without gateway; channel long connections are held only by processes with the gateway role",
        { roles: this.config.roles },
      );
    }
    // The gate opens: from here on ticks run; the runOnStart jobs run once now, in the background
    this.scheduledRuns.open();
    this.intervals.runStartJobs();
  }

  /**
   * Closes the start gate and stops the schedulers (no new tick; the runs in progress get the stop
   * signal) and returns the wait for those runs, at most `budgetMs`.
   */
  stopSchedules(budgetMs: number): Promise<void> {
    return this.scheduledRuns.stop(budgetMs);
  }

  /** The runs phase: this process's runs stop at their next step boundary (undefined: never started). */
  drainRuns(budgetMs: number): Promise<void> | undefined {
    return this.runsStarted ? this.runWorker.close(budgetMs) : undefined;
  }

  /** The eval cases in progress stop (undefined: never started). */
  drainEvals(budgetMs: number): Promise<void> | undefined {
    return this.evalsStarted ? this.evalWorker.close(budgetMs) : undefined;
  }

  /**
   * Closes the maintenance queue's worker, the plugin scope sync's (it stops between pairs), the
   * lifecycle hook deliveries' (calls in flight are aborted and retried), the push deliveries'
   * (sends in flight finish, each bounded by the send time limit), the connector tool
   * listings' (each bounded by the tool timeout) and the device service event deliveries' (calls in
   * flight are aborted and retried).
   */
  async closeMaintenance(): Promise<void> {
    await Promise.all([
      this.maintenanceProcessor.worker.close(),
      this.killExposure.worker.close(),
      this.scopeProcessor.close(),
      this.lifecycleProcessor.close(),
      this.pushProcessor.close(),
      this.connectorToolsProcessor.close(),
      this.toolWatchProcessor.close(),
      this.templateConnectorsProcessor.close(),
      this.serviceEventProcessor.close(),
      this.localSends.close(),
      this.externalCallsProcessor.close(),
      this.extensionDbReconcileProcessor.close(),
    ]);
  }
}
