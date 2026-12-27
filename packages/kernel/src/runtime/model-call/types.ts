import { createHash } from "node:crypto";
import type {
  ContentBlock,
  ConversationSource,
  Logger,
  ModelInfo,
  ModelUsage,
  StopReason,
} from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../../agents/definition.js";
import type { KernelConfig } from "../../config/schema.js";
import type { EventLog } from "../../conversations/event-log.js";
import type { ConversationEvent } from "../../conversations/events.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { CaseSnapshot } from "../../evals/snapshot.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { ModelBudgetErrorDetail } from "../../models/budget-admission.js";
import type { ToolRegistry, UnavailableTool } from "../../tools/registry.js";
import type { CompactionModelPort } from "../compaction-model.js";
import type { CompactionProgressSink } from "../compaction-progress.js";
import type { CompactionSettingsService } from "../compaction-settings.service.js";
import type { MediaBytes, MediaInfo, RequestTool } from "../context/build.js";
import type { ConversationKindForHooks, HookRunner, hookScope } from "../hook-calls.js";
import type { SubagentParent } from "../loop.js";
import type { MediaCache } from "../media-cache.js";
import {
  PERMISSION_CONTEXT_RUN_ERRORS,
  type PermissionContextFailureKind,
} from "../permission-context-errors.js";
import type { ProviderRegistry } from "../providers.js";
import type { StepLog } from "../step-log.js";
import type { WriteBaseReader } from "../write-base.js";

/** Trailing reminder for a final wrap-up turn (model-visible, English; spec 6 step budget wrap-up). */
export const WRAP_UP_REMINDER =
  "Step limit reached. Do not call tools. Summarize what you found and what remains for the user.";

/**
 * The tail reminder of a sub-agent's final call once its tree used its token budget (model-visible,
 * English; sub-agents spec §8.3): the child hands back what it found instead of ending with nothing.
 */
export const BUDGET_WRAP_UP_REMINDER =
  "The sub-agents' token budget is used up, so this is your last reply. Do not call tools. " +
  "Report what you found so far, with the sources and details that matter, and what remains " +
  "unfinished.";

/** Why a run makes its final, tool-less call: its step limit, or its tree's token budget. */
export type WrapUpReason = "max_steps" | "budget";

/** Prefix for the unavailable-tools reminder (model-visible, English). */
export const TOOLS_UNAVAILABLE_PREFIX = "The following tools are unavailable in this run: ";

/** Reminder when previously unavailable tools in this run are all available again (model-visible, English). */
export const TOOLS_AVAILABLE_AGAIN = "All previously unavailable tools are available again.";

/** Unavailable-tools reminder: `The following tools are unavailable in this run: <ref> (<reason>), ...`. */
export function toolsUnavailableReminder(unavailable: readonly UnavailableTool[]): string {
  return `${TOOLS_UNAVAILABLE_PREFIX}${unavailable.map((u) => `${u.ref} (${u.reason})`).join(", ")}`;
}

/**
 * `run_failed` message of a model request denied by a policy hook (user-facing, never model-visible);
 * also the message of the `model.hook_denied` error a denied `ctx.models.embed` call rejects with.
 */
export const modelDeniedText = (plugin: string, reason: string) =>
  `Model request blocked by the "${plugin}" policy hook: ${reason}`;

/**
 * The `run.context_too_large` message (user-facing, not model-visible): the hard fit guard could
 * not bring the request under `W - O - R` even after dropping all older history and truncating the
 * latest turn, so the system prompt, tools and the latest message are themselves too large
 * (context compaction spec §4.3 point 4).
 */
export const contextTooLargeText = (model: ModelInfo, target: number, estimate: number) =>
  `The request is too large for the model "${model.displayName}" (estimated ${estimate} input tokens, ` +
  `at most ${target} fit in its ${model.contextWindow}-token context window after the output cap and ` +
  "reserve). Shorten the message or choose a model with a larger context window.";

/** Page size used when reading the conversation event log. */
export const READ_PAGE = 1000;

/**
 * Output sink for streamed deltas (forwarded to frontend subscribers); `step_reset` discards deltas
 * already emitted for this step and starts over. `stream_end` (the step's model stream completed)
 * and `step_end` (the step's `assistant_message` is logged) carry no delta: the run worker's sink
 * writes and then clears the step's live draft on them (spec 2026-11-07 §3.2) and publishes
 * neither. `tool_start` (`callId`, `name`), `tool_input` (`callId`, `text`: a fragment of the
 * call's JSON input), `tool_base` (`callId`, `text`, `sha256`: the file a streaming `Write`
 * replaces; `guess` when it is a guessed candidate, spec 2026-11-27 §4.4) and `tool_base_verdict`
 * (`callId`, `confirmed`: the path closed on a guess) are display only (streaming tool input spec
 * §4): nothing streamed reaches the log, the model or a hook.
 */
export type StreamSink = (delta: {
  kind:
    | "text"
    | "thinking"
    | "tool_start"
    | "tool_input"
    | "tool_base"
    | "tool_base_verdict"
    | "step_reset"
    | "stream_end"
    | "step_end";
  runId: string;
  step: number;
  text?: string;
  callId?: string;
  name?: string;
  sha256?: string;
  /** `tool_base`: the base is a guess, the candidate file at `path`. */
  guess?: { path: string };
  /** `tool_base_verdict`: whether the path confirmed the guess. */
  confirmed?: boolean;
}) => void;

export interface ModelStepDeps {
  db: KernelSchemaDb;
  eventLog: EventLog;
  /**
   * The step's transactional writes (a model call with its tool specs, a denial with its audit row,
   * usage events with their owed `usage.report` deliveries, a sub-agent's counted usage).
   */
  stepLog: Pick<StepLog, "appendCounted" | "appendReported" | "appendAudited" | "appendWithSpecs">;
  registry: Pick<ProviderRegistry, "resolve">;
  /** Tool registry: resolves the agent's referenced tools at each step (state can change between steps). */
  tools: Pick<ToolRegistry, "forAgent">;
  config: Pick<KernelConfigService, "get">;
  /**
   * The compaction settings in effect for the run's organization (context compaction spec §4.8)
   * and its prompt cache settings (idle compaction spec §9.2): both resolved once per model step
   * (`resolveStep`, one org settings read); `resolve` is the compaction settings alone, which
   * step replays read.
   */
  compactionSettings: Pick<CompactionSettingsService, "resolve" | "resolveStep">;
  /**
   * Ephemeral compaction progress (context compaction spec §4.6): display-only, never in the log.
   * Absent in eval replays and single-step replays, which have no live conversation to show it on.
   */
  compactionProgress?: CompactionProgressSink;
  /**
   * The org's `compaction` purpose (compaction model spec §4.2): read once per compaction, after
   * the trigger passed and a plan exists. Absent = unmapped (test stubs, single-step replays): every
   * compaction summarizes on the conversation model by today's rules. Live runs get it
   * (`RunSteps`); full-run replays inherit it and resolve C through their billed registry.
   */
  compactionModel?: CompactionModelPort;
  /** The kernel logger (its `debug` level is optional here: SDK loggers have none). */
  log: Logger & { debug?(msg: string, fields?: Record<string, unknown>): void };
  /**
   * Conversation attachments (resolves media refs from the log while building requests; see
   * AttachmentsService). When omitted, media refs are treated as no longer available. Both methods
   * only return absent / null for confirmed non-existence; transient failures (storage unavailable,
   * network errors) throw (Ruling M4).
   */
  media?: MediaSourceDeps;
  /**
   * Plugin hooks (`model.request` policy / observe before the call, `model.response` observe after it),
   * for every attempt of a step and for the compaction call (`purpose: "compaction"`, I-1).
   * Only chat runs get it: full-run and single-step eval replays omit it (P-18), and hooks also need
   * `conversationKind: "chat"` on the step input.
   */
  hooks?: HookRunner;
  /** Model-request hooks retained separately when replay omits other hook mounts. */
  modelRequestHooks?: HookRunner;
  /**
   * The request boundary of the recorded permission context (permission context replay spec B2):
   * before each agent-history request construction, record (live) or feed (full-run replay) the
   * permission context, then rebuild from the complete log. Called at every request construction
   * of the attempt ladder (a retry, a fallback, the rebuild after a forced compaction, wrap-up);
   * absent, no call and no reread (old requests build byte for byte). Live runs always get the
   * recorder (`RunSteps`); full-run replays strip any live one and
   * install only the recorded feeder (`evals/recorded-permission-context.ts`).
   */
  permissionContext?: PermissionContextPort;
  /**
   * Reads the display-only base of a streaming `Write` (streaming tool input spec §4.1), published
   * as `tool_base`. Only chat and sub-agent runs use it (never an eval replay); absent, no base.
   */
  writeBase?: WriteBaseReader;
  /**
   * The live snapshot of the conversation for the in-context summary (idle compaction spec §9.4,
   * `evals/snapshot.ts` `liveSnapshot`): `events` with the definitions and tool specs they
   * reference, for run `runId` (the run of the last model call) of agent `agentId`. Live runs and
   * manual compact runs get it (`RunSteps`); absent (eval replays, most tests), every compaction
   * summarizes the transcript.
   */
  liveSnapshot?: (
    orgId: string,
    conversationId: string,
    runId: string,
    agentId: string,
    events: readonly ConversationEvent[],
  ) => Promise<CaseSnapshot>;
  /**
   * How long an attempt waits for its aborted base reads (default `WRITE_BASE_SETTLE_MS`); tests
   * shorten it.
   */
  writeBaseSettleMs?: number;
}

/** What the request boundary passes to {@link PermissionContextPort.beforeRequest}. */
export type PermissionContextRequestInput = Pick<
  ModelStepInput,
  "orgId" | "conversationId" | "runId" | "step" | "signal"
> & {
  /** The run's actor; a step without one fails before the callback (no request is sent). */
  accountId: string;
  attempt: number;
};

/** {@link ModelStepDeps.permissionContext}: one call per request construction (spec B2). */
export interface PermissionContextPort {
  beforeRequest(input: PermissionContextRequestInput): Promise<void>;
}

/** Attachment source used when building a model request. */
export interface MediaSourceDeps {
  /** Declared attachment metadata (only ready rows bound to the conversation; missing ones omitted). */
  info(
    orgId: string,
    conversationId: string,
    ids: readonly string[],
  ): Promise<Map<string, MediaInfo>>;
  /** Attachment bytes; missing or replaced objects map to null. Entries in `caps` read only the leading bytes (`text/*` cap; see planMedia). */
  fetch(
    orgId: string,
    conversationId: string,
    ids: readonly string[],
    caps?: ReadonlyMap<string, number>,
  ): Promise<Map<string, MediaBytes | null>>;
}

/**
 * Temporary attachment storage failure during fetch (Ruling M4): instead of treating the attachment
 * as missing and sending a placeholder, fail this attempt as retryable (`run.storage_unavailable`)
 * so the degradation ladder can retry.
 */
export class MediaUnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      `Attachment storage is temporarily unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "MediaUnavailableError";
  }
}

export interface ModelStepInput {
  /** Organization owning the conversation (used when resolving tools). */
  orgId: string;
  conversationId: string;
  runId: string;
  step: number;
  agent: AgentDefinition;
  agentVersion: number;
  signal: AbortSignal;
  sink: StreamSink;
  /**
   * Highest `user_message` seq absorbed by the loop at the start of this step (R31): later
   * `user_message` events are excluded from this request and absorbed on subsequent steps or runs.
   * Recorded as `model_call.request.absorbedUpToSeq` so the request can be reconstructed from the log.
   */
  absorbedUpToSeq: number;
  /** Per-run attachment byte cache shared across steps (see {@link MediaCache}); defaults to a per-step cache. */
  mediaCache?: MediaCache;
  /** Hook payload scope: the run's agent, its trigger account and the conversation kind. */
  agentId?: string;
  accountId?: string;
  /**
   * The conversation's source (memory plugin spec §6.2): extension tools limited by
   * `spec.sources` are listed by it.
   */
  source: ConversationSource;
  /** Hooks fire for `chat` and `subagent` (never for eval replays). */
  conversationKind?: ConversationKindForHooks;
  /** A sub-agent's run: where it was dispatched from (hook payloads carry it as `parent`). */
  parent?: SubagentParent;
  /** A sub-agent's run without a live parent (a child case's eval replay, `LoopContext`). */
  subagent?: boolean;
  /**
   * A sub-agent's run (phase C): the parent run whose budget run's `subagent_tokens_used` counts
   * every usage event this step writes (step, wrap-up and compaction calls; spec §8.3, agent map
   * spec §6).
   */
  parentRunId?: string;
  /**
   * The run's step limit (`LoopContext.limits.maxSteps`) for the turn-limit reminder; a child's
   * may be below `runtime.maxSteps` (final review m4). Absent: the run has no step limit, and no
   * reminder is sent.
   */
  maxSteps?: number;
  /**
   * The run's deadline in epoch ms (`LoopContext.limits.deadline`); absent: no deadline. A
   * provider's retry-after is honoured when it fits the time left.
   */
  deadline?: number;
}

export interface ModelStepResult {
  content: ContentBlock[];
  stopReason: StopReason | "aborted";
  /** True when this step's `assistant_message` already existed (idempotent hit) and no model call was made. */
  reused: boolean;
  aborted: boolean;
  usage: ModelUsage | null;
  /**
   * A sub-agent's step stopped before its request: the step's compaction call used up the
   * parent run's token budget (spec §8.3: at most one call over per active child). The loop ends
   * the run with `budget`.
   */
  budget?: boolean;
}

/**
 * Run-level failure whose `code` is written to `run_failed.error.code`. Model errors use
 * `model.<kind>`; all others use `run.<reason>` (e.g. `run.model_unavailable`,
 * `run.provider_unavailable`, `run.provider_error`).
 */
export class RunError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly budgetDetail?: ModelBudgetErrorDetail,
  ) {
    super(message);
    this.name = "RunError";
  }
}

/**
 * A failure of the permission context boundary (the callback or its complete-log refresh) before
 * any request is sent (spec B2): never a provider error, never retried or sent to a fallback; the
 * attempt ladder turns it into its named {@link RunError} before classifying anything.
 */
export class PermissionContextBeforeRequestError extends Error {
  override readonly name = "PermissionContextBeforeRequestError";
  constructor(readonly kind: PermissionContextFailureKind) {
    super(PERMISSION_CONTEXT_RUN_ERRORS[kind].message);
  }
  toRunError(): RunError {
    const v = PERMISSION_CONTEXT_RUN_ERRORS[this.kind];
    return new RunError(v.code, v.message);
  }
}

/** Idempotency key for a step's `assistant_message` (used by the tools node to find this step's tool calls). */
export const assistantIdemKey = (runId: string, step: number): string =>
  `assistant:${runId}:${step}`;

/** Idempotency key for attempt `attempt`'s `model_call` (used by the pipeline to find tools sent to the model). */
export const modelCallIdemKey = (runId: string, step: number, attempt: number): string =>
  `model_call:${runId}:${step}:${attempt}`;

/**
 * The ladder's three rungs: the main model, one same-model retry and the fallback (see `ladder`).
 * A step may make more calls than this: reactive `model.context_overflow` fix-ups retry on the same
 * rung, all within {@link MAX_STEP_MODEL_CALLS}.
 */
export const MAX_MODEL_ATTEMPTS = 3;

/**
 * The most `model_call` rows one step may write (context compaction spec §4.4): the ladder's three
 * rungs plus up to two reactive-overflow fix-up retries. The ladder stops before a further attempt,
 * so a persistent `model.context_overflow` cannot loop.
 */
export const MAX_STEP_MODEL_CALLS = MAX_MODEL_ATTEMPTS + 2;

/**
 * Per-step attachment cache: `looked` tracks queried attachment ids (absent rows are omitted from
 * `info`); `run` is the per-run byte cache reused across steps (keyed with etag).
 */
export interface StepMedia {
  looked: Set<string>;
  info: Map<string, MediaInfo>;
  bytes: Map<string, MediaBytes | null>;
  run: MediaCache;
}

/** Tools and ToolSearch flag resolved for this step (see `ToolRegistry.forAgent`), plus fetched attachment bytes. */
export interface StepTools {
  list: RequestTool[];
  toolSearch: boolean;
  /** Attachment metadata and bytes fetched during this step; shared across compaction estimation and attempts. Caches only successful fetches. */
  media: StepMedia;
}

/** What `ToolRegistry.forAgent` resolved for one request: the tools, ToolSearch and unavailable ones. */
export interface ResolvedAgentTools {
  tools: RequestTool[];
  toolSearch: boolean;
  unavailable: UnavailableTool[];
}

/** Idempotency keys for events written by a model step and its compactions. */
export const idem = {
  assistant: assistantIdemKey,
  usage: (runId: string, step: number) => `usage:${runId}:${step}`,
  reminder: (runId: string, step: number) => `reminder:${runId}:${step}`,
  toolsUnavailable: (runId: string, step: number) => `tools_unavailable:${runId}:${step}`,
  toolsUnsupported: (runId: string, step: number) => `tools_unsupported:${runId}:${step}`,
  toolsChanged: (runId: string, step: number, keys: readonly string[]) =>
    `tools_changed:${runId}:${step}:${createHash("sha256")
      .update(JSON.stringify([...keys].sort()))
      .digest("hex")
      .slice(0, 16)}`,
  modelCall: modelCallIdemKey,
  hookDenied: (runId: string, step: number, attempt: number) =>
    `hook_denied:${runId}:${step}:${attempt}`,
  /**
   * Usage of a compaction call: `n` is the compaction's ordinal in the step
   * (`compactionOrdinal`). A chunked compaction sends one call per chunk, so the chunk index
   * (1-based) is part of the key (context compaction spec §4.5); the one retry of a call cut off at
   * the output token limit adds `:retry` (spec §4.5, issue #959).
   */
  compactionUsage: (runId: string, step: number, n: number, chunk?: number, retry = false) =>
    `usage_compaction:${runId}:${step}:${n}${chunk === undefined ? "" : `:${chunk}`}${retry ? ":retry" : ""}`,
  /**
   * The outcome of one compaction: `n` is its ordinal in the step (`compactionOrdinal`), so a
   * proactive summary and a forced one in the same step are two events (spec §4.4, revision
   * 2026-11-15). Retrying the same compaction after a crash writes nothing new; a manual compact run
   * is keyed by its run id and step 0 (context compaction spec §4.7).
   */
  compactionSummary: (runId: string, step: number, n: number) =>
    `compaction_summary:${runId}:${step}:${n}`,
  compactionFailed: (runId: string, step: number, n: number) =>
    `compaction_failed:${runId}:${step}:${n}`,
  /** A manual compact run that found nothing to summarize: one per run (spec §4.7). */
  compactionSkipped: (runId: string) => `compaction_skipped:${runId}`,
  mediaExcluded: (runId: string, step: number, attempt: number, part: number) =>
    `media_excluded:${runId}:${step}:${attempt}:${part}`,
};

/** The step result of a sub-agent whose budget a compaction call used up: no step request. */
export const BUDGET_STOP: ModelStepResult = {
  content: [],
  stopReason: "end_turn",
  reused: false,
  aborted: false,
  usage: null,
  budget: true,
};

/** A forced compaction in the ladder used up the sub-agent's budget (see {@link BUDGET_STOP}). */
export class BudgetUsedUp extends Error {
  constructor() {
    super("sub-agent budget used up by a compaction call");
    this.name = "BudgetUsedUp";
  }
}

/** The reactive trim cannot reach any of its targets: no trim retry (spec §4.3 point 6). */
export class NoReactiveTrim extends Error {
  constructor() {
    super("no reachable reactive trim");
    this.name = "NoReactiveTrim";
  }
}

/** The external signal fired: the step ends as aborted. */
export class StepAborted extends Error {
  constructor() {
    super("model step aborted");
    this.name = "StepAborted";
  }
}

/** Classified failure of one attempt. */
export interface Failure {
  retryable: boolean;
  code: string;
  message: string;
  retryAfterMs: number | undefined;
}

/** Result of consuming one model stream (`consumeModelStream`). */
export interface StreamOutcome {
  content: ContentBlock[];
  stopReason: StopReason;
  usage: ModelUsage;
}

export type Runtime = KernelConfig["runtime"];

/** Return type of `hookScope`, shared by compaction and step attempt helpers. */
export type ModelHookScope = ReturnType<typeof hookScope>;
