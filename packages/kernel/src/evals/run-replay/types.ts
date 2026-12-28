import type {
  ContentBlock,
  ConversationSource,
  Logger,
  ModelUsage,
  StopReason,
} from "@capybara-hq/plugin-sdk";
import type { ModelRef } from "../../agents/definition.js";
import type { EventLog } from "../../conversations/event-log.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KyselyCheckpointSaver } from "../../runtime/checkpointer.js";
import type { LoopDeps } from "../../runtime/langgraph-loop.js";
import type { AgentLoop, LoopOutcome } from "../../runtime/loop.js";
import type { MediaSourceDeps } from "../../runtime/model-call.js";
import type { ProviderRegistry } from "../../runtime/providers.js";
import type { RunFinish } from "../../runtime/run-finish.js";
import type { SnapshotEvent } from "../snapshot.js";
import type { EvalReplaySeeder } from "./seeder.js";

export interface RunReplayResult {
  conversationId: string;
  outcome: LoopOutcome["kind"];
  toolCalls: { name: string; input: unknown }[];
  finalContent: ContentBlock[];
  stopReason: StopReason | null;
  usage: ModelUsage;
  steps: number;
  unmatched: number;
  /**
   * Set when an original request of the run cannot reproduce its recorded permission context from
   * the snapshot (permission context replay spec B4: original-coordinate diagnostics); the result
   * reports `permission_profile_changed`.
   */
  permissionContextDrift?: true;
  /**
   * Set when an original request of the run rebuilds another device sandbox block than its
   * recorded metadata names; the result reports `device_sandbox_changed`.
   */
  deviceSandboxDrift?: true;
  /**
   * Set when an original request of the run rebuilds other owner device rules than its recorded
   * metadata names; the result reports `device_rules_changed`.
   */
  deviceRulesDrift?: true;
}

/** Homomorphic summary of the original (baseline) run. */
export type RunBaseline = Omit<
  RunReplayResult,
  | "conversationId"
  | "outcome"
  | "unmatched"
  | "permissionContextDrift"
  | "deviceSandboxDrift"
  | "deviceRulesDrift"
>;

/** Test hooks for fault injection during replay. */
export interface EvalReplayHooks {
  /** Called after the seed is written and before the loop starts: throwing simulates a crash here. */
  afterRunSeeded?(evalRunId: string, conversationId: string): Promise<void>;
  /** Called before each pre-request check (run status and claim): throwing simulates a DB failure. */
  beforeCheck?(evalRunId: string): Promise<void>;
  /** Called before each token charge (`consumeTokens`): throwing simulates a DB failure. */
  beforeCharge?(evalRunId: string): Promise<void>;
  /** Called before deleting an eval conversation: throwing simulates a DB failure. */
  beforeDeleteConversation?(conversationId: string): Promise<void>;
  /** Called before each judge request (worker): throwing simulates a crash after result done. */
  beforeJudge?(evalRunId: string): Promise<void>;
}

export interface RunReplayDeps {
  /** The context-aware handle (reads, the eval conversation's cleanup). */
  readonly db: KernelSchemaDb;
  eventLog: EventLog;
  /** Writes the seed (the eval conversation, its events, the run) in a transaction of its own. */
  seeder: Pick<EvalReplaySeeder, "seed">;
  /** Writes the replayed run's terminal state. */
  runFinish: Pick<RunFinish, "finish">;
  config: Pick<KernelConfigService, "get">;
  log: Logger;
  registry: Pick<ProviderRegistry, "resolve">;
  media?: MediaSourceDeps;
  checkpoints?: Pick<KyselyCheckpointSaver, "deleteThread">;
  /**
   * Builds the eval loop using the same `LangGraphLoop` factory as runtime, swapping only the tool
   * pipeline, metered model registry, and media source.
   */
  loop(
    d: Pick<LoopDeps, "toolPipeline" | "registry" | "media" | "skillForks" | "permissionContext">,
  ): AgentLoop;
  /** Whether this execution still holds the result claim (lost claim stops further requests). */
  stillClaimed?: () => Promise<boolean>;
  /**
   * Called inside the seed transaction (its queries join via the context-aware handle) to attach
   * the eval conversation to the result conditionally on the claim. Returning false rolls back the
   * seed and throws `ReplayClaimLost`.
   */
  onSeeded?: (conversationId: string) => Promise<boolean>;
  hooks?: EvalReplayHooks;
}

/** Thrown when seeding detects that the claim was lost or the eval run is no longer active. */
export class ReplayClaimLost extends Error {
  constructor() {
    super("the eval result is no longer claimed by this execution");
    this.name = "ReplayClaimLost";
  }
}

/** What `EvalReplaySeeder.seed` writes. */
export interface ReplaySeed {
  evalRunId: string;
  orgId: string;
  agentId: string;
  /** The original conversation's source: the replay offers the tools of this source. */
  source: ConversationSource;
  accountId: string;
  conversationId: string;
  runId: string;
  /** The original run's `run_started` seq: the seeds are the events before it. */
  runStartedSeq: number;
  /** The conversation's `consumed_seq` when the original run started. */
  consumed: number;
  seeds: SnapshotEvent[];
  /** The run's trigger seq (its boundary: the last unconsumed message, or the waking finish). */
  trigger: number;
  agentVersion: number;
  model: ModelRef;
  /** The original run's `skills_catalog` event, its payload copied as is. */
  catalog: { payload: unknown } | undefined;
  /**
   * The original run's `run_context` event (run context spec §8), copied as is: a candidate sees
   * the original date, names and org, never the eval day's.
   */
  runContext: { payload: unknown } | undefined;
  /**
   * The original run's `plugin_context` events (memory spec §6.1), in log order, copied as is:
   * replays never call context providers.
   */
  pluginContexts: { payload: { plugin: string } }[];
  /**
   * The original run's `project_root` event (project root spec §5), copied as is: a candidate sees
   * the project as the original run read it; replays never read a device.
   */
  projectRoot: { payload: unknown } | undefined;
}

/** Reason a full-run replay stopped (`run_aborted.detail`). */
export type StopDetail = "cancelled" | "capped" | "too_many_errors" | "claim_lost" | "shutdown";
