import type { ExtensionContext, Logger } from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../../agents/definition.js";
import type { EventLog } from "../../conversations/event-log.js";
import type { ConversationEvent } from "../../conversations/events.js";
import type { PromptSuggestionQueue } from "../../conversations/prompt-suggestions.js";
import type { Selection } from "../../conversations/selection.js";
import type { TitleQueue } from "../../conversations/titles.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { SettingsService } from "../../identity/settings.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelEvents } from "../../infra/events/kernel-events.js";
import type { SkillsCatalogService } from "../../skills/catalog.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { RunAbort } from "../abort.js";
import type { KyselyCheckpointSaver } from "../checkpointer.js";
import type { CompactionService, CompactOrigin } from "../compaction.service.js";
import type { ConversationLock } from "../conversation-lock.js";
import type { IdleArm } from "../idle-arm.js";
import type { IdleReturn } from "../idle-return.js";
import type { AgentLoop } from "../loop.js";
import type { StreamSink } from "../model-call.js";
import type { PluginContextService } from "../plugin-context.service.js";
import type { ProjectKnowledgeService } from "../project/knowledge.service.js";
import type { ProviderRegistry } from "../providers.js";
import type { OrgQuota } from "../quota.js";
import type { RunContextService } from "../run-context.service.js";
import type { RunDrafts } from "../run-drafts.js";
import type { RunExecution } from "../run-execution.js";
import type { FinishRunArgs, RunFinish } from "../run-finish.js";
import type { RunQueue } from "../run-queue.js";
import type { Waits } from "../waits.js";
import type {
  ActiveRun,
  AppendRunStartedResult,
  CompletedKind,
  RunHooks,
  RunStartRow,
} from "./types.js";

/**
 * Live adapter exposing `RunWorker` dependencies, state, and methods to submodules.
 * Lazy `db` and `closing` getters read live state, and cross-method calls route through `this`
 * on the worker instance so `@Transactional` boundaries and test spies keep working identically.
 */
export interface RunWorkerHost {
  readonly db: KernelSchemaDb;
  readonly eventLog: EventLog;
  readonly lock: ConversationLock;
  readonly quota: OrgQuota;
  readonly abort: RunAbort;
  readonly queue: Pick<RunQueue, "ensureRun">;
  readonly settings: Pick<SettingsService, "get">;
  readonly loop: AgentLoop;
  readonly compaction: Pick<CompactionService, "force">;
  readonly config: KernelConfigService;
  readonly log: Logger;
  readonly bus: ExtensionContext["bus"];
  readonly checkpoints: Pick<KyselyCheckpointSaver, "deleteThread">;
  readonly waits: Pick<
    Waits,
    "suspend" | "childFinished" | "stopChildren" | "stopDescendantsOfStopped"
  >;
  readonly events: KernelEvents;
  readonly titles: Pick<TitleQueue, "maybeEnqueue">;
  readonly suggestions: Pick<PromptSuggestionQueue, "maybeEnqueue">;
  readonly models: Pick<ProviderRegistry, "resolve">;
  readonly skillsCatalog: Pick<SkillsCatalogService, "record">;
  readonly runContext: Pick<RunContextService, "record">;
  readonly pluginContext: Pick<PluginContextService, "record">;
  readonly projectKnowledge: Pick<ProjectKnowledgeService, "record">;
  readonly tools: Pick<ToolRegistry, "forAgent">;
  readonly execution: RunExecution;
  readonly finisher: Pick<RunFinish, "finish">;
  readonly drafts: RunDrafts;
  readonly idleArm: Pick<IdleArm, "decide">;
  readonly idleReturn: Pick<IdleReturn, "record">;
  readonly hooks: RunHooks | undefined;
  readonly active: Map<string, ActiveRun>;
  readonly closing: boolean;
  readonly closingSignal: AbortSignal;

  sinkFor(conversationId: string): StreamSink;
  stopChildren(runId: string): Promise<void>;
  childFinished(runId: string): Promise<void>;
  ensureAfterRun(conversationId: string, runId: string): Promise<void>;
  track(p: Promise<unknown>): void;
  completed(orgId: string, conversationId: string, runId: string, kind: CompletedKind): void;
  appendRunStarted(
    conversationId: string,
    run: RunStartRow,
    current: AgentDefinition,
    saved: AgentDefinition | undefined,
    compact?: CompactOrigin | null,
  ): Promise<AppendRunStartedResult>;
  fallBackIn(
    conversationId: string,
    runId: string,
    sel: Selection,
  ): Promise<ConversationEvent | null>;
  markRunning(runId: string): Promise<{ started_at: Date | null } | undefined>;
  dropCheckpoints(runId: string): Promise<void>;
  finish(
    conversationId: string,
    runId: string,
    status: FinishRunArgs["status"],
    consumed: number | null,
    event: FinishRunArgs["event"],
    hook?: boolean,
    floorToTrigger?: boolean,
    idleCompaction?: FinishRunArgs["idleCompaction"],
  ): Promise<number | null>;
}
