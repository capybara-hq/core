import { Inject, Injectable, Optional } from "@nestjs/common";
import { EventLog } from "../conversations/event-log.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { liveSnapshot } from "../evals/snapshot.js";
import { ExtensionHost } from "../extensions/host.js";
import { ConversationMedia } from "../files/conversation-media.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { ModelPurposesService } from "../models/purposes.js";
import { ToolPipeline } from "../tools/pipeline.js";
import { QuestionsService } from "../tools/questions.service.js";
import { ToolRegistry } from "../tools/registry.js";
import { KyselyCheckpointSaver } from "./checkpointer.js";
import { compactionModelPort } from "./compaction-model.js";
import { CompactionProgressService } from "./compaction-progress.js";
import { CompactionSettingsService } from "./compaction-settings.service.js";
import { LangGraphLoop, type LoopDeps } from "./langgraph-loop.js";
import type { AgentLoop } from "./loop.js";
import { checkProgress } from "./loop-check.js";
import { liveLoopGuard } from "./loop-guard.js";
import { PermissionContextRecorder } from "./permission-context.service.js";
import { ProviderRegistry } from "./providers.js";
import { StepLog } from "./step-log.js";
import { SubagentsService } from "./subagents/subagents.service.js";
import { WriteBaseService } from "./write-base.service.js";

/**
 * Builds the agent loop a run executes (default {@link LangGraphLoop}: its checkpoints live in the
 * kernel's {@link KyselyCheckpointSaver}, so another replica resumes a crashed worker's run).
 * Tests override it with a provider for {@link AGENT_LOOP_FACTORY}.
 */
export type AgentLoopFactory = (deps: LoopDeps, checkpoints: KyselyCheckpointSaver) => AgentLoop;

/** Optional provider: the {@link AgentLoopFactory} runs use instead of the default (tests). */
export const AGENT_LOOP_FACTORY = Symbol("AGENT_LOOP_FACTORY");

/** The agent loops of chat runs and of eval full-run replays (one factory, one checkpoint store). */
@Injectable()
export class AgentLoops {
  constructor(
    @Inject(KyselyCheckpointSaver) private readonly checkpoints: KyselyCheckpointSaver,
    @Optional() @Inject(AGENT_LOOP_FACTORY) private readonly factory?: AgentLoopFactory,
  ) {}

  create(deps: LoopDeps): AgentLoop {
    return this.factory
      ? this.factory(deps, this.checkpoints)
      : new LangGraphLoop(this.checkpoints, deps);
  }
}

/**
 * What a run's steps use (`LoopDeps`: one model step plus the tool pipeline), over the injected
 * services. `deps` is a plain object (eval replays copy it without the hooks, the progress, the
 * fork dispatch and the live permission recorder).
 */
@Injectable()
export class RunSteps {
  readonly deps: LoopDeps;

  constructor(
    @Inject(KernelDb) kdb: KernelDb,
    @Inject(EventLog) eventLog: EventLog,
    @Inject(StepLog) stepLog: StepLog,
    @Inject(QuestionsService) questions: QuestionsService,
    @Inject(ProviderRegistry) registry: ProviderRegistry,
    @Inject(ToolRegistry) tools: ToolRegistry,
    @Inject(KernelConfigService) config: KernelConfigService,
    @Inject(KERNEL_LOGGER) log: KernelLogger,
    @Inject(ToolPipeline) toolPipeline: ToolPipeline,
    @Inject(ExtensionHost) host: ExtensionHost,
    @Inject(SubagentsService) subagents: SubagentsService,
    /** The conversation's media: library files it refers to, and `read` copies. */
    @Inject(ConversationMedia) media: ConversationMedia,
    @Inject(CompactionSettingsService) compactionSettings: CompactionSettingsService,
    @Inject(CompactionProgressService) compactionProgress: CompactionProgressService,
    @Inject(PermissionContextRecorder) permissionContext: PermissionContextRecorder,
    @Inject(WriteBaseService) writeBase: WriteBaseService,
    /** The org's `compaction` purpose (compaction model spec §4.2). */
    @Inject(ModelPurposesService) purposes: ModelPurposesService,
  ) {
    this.deps = {
      get db(): KernelSchemaDb {
        return kdb.db;
      },
      loopGuard: liveLoopGuard(kdb, eventLog, questions, (ctx, step, summary) =>
        checkProgress({ eventLog, stepLog, purposes, hooks: host.hooks, log }, ctx, step, summary),
      ),
      eventLog,
      stepLog,
      registry,
      tools,
      config,
      compactionSettings,
      // ephemeral, display-only: the run's progress on its own conversation's stream
      compactionProgress,
      // the summarizer of every compaction: the org's compaction model when it is usable
      compactionModel: compactionModelPort(purposes),
      log,
      toolPipeline,
      // plugin hooks for chat runs; the full-run replay drops them (P-18)
      hooks: host.hooks,
      // a sub-agent's steps on its parent's stream (sub-agents spec §14.2)
      subagentProgress: (s) => subagents.progress(s),
      // phase D: a person's fork invocation dispatches its sub-agent in the run's first prepare
      skillForks: subagents.skillForks,
      media: {
        info: (orgId, conversationId, ids) => media.mediaInfo(orgId, conversationId, ids),
        fetch: (orgId, conversationId, ids, caps) =>
          media.fetchMedia(orgId, conversationId, ids, caps),
      },
      // the request boundary of the recorded permission context (spec B2)
      ...livePermissionContext(permissionContext),
      // the display-only base of a streaming Write (streaming tool input spec §4.1)
      writeBase,
      // the in-context summary's view of the conversation (idle compaction spec §9.4)
      liveSnapshot: (orgId, conversationId, runId, agentId, events) =>
        liveSnapshot(kdb.db, { orgId, conversationId, runId, agentId, events }),
    };
  }
}

/**
 * The live request boundary of a run's steps (spec B2): every agent-history request construction
 * records the root's current permission context first.
 */
export function livePermissionContext(
  recorder: Pick<PermissionContextRecorder, "record">,
): Required<Pick<LoopDeps, "permissionContext">> {
  return {
    permissionContext: {
      beforeRequest: ({ orgId, conversationId, runId, accountId, signal }) =>
        recorder.record({ orgId, conversationId, runId, accountId }, signal),
    },
  };
}
