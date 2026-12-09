import { createHash } from "node:crypto";
import {
  type ContentBlock,
  type ConversationSource,
  isModelError,
  isRetryableKind,
  type Logger,
  ModelError,
  type ModelInfo,
  type ModelRequest,
  type ModelStreamEvent,
  type ModelUsage,
  type ParamValue,
  type StopReason,
  sanitizeParams,
  validateCacheWriteByTtl,
} from "@capybara-hq/plugin-sdk";
import type { AgentDefinition, ModelRef } from "../agents/definition.js";
import type { KernelConfig } from "../config/schema.js";
import type { AppendEvent, EventLog } from "../conversations/event-log.js";
import { type ConversationEvent, MEDIA_EXCLUDED_MAX_IDS } from "../conversations/events.js";
import type { IdleMode, KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import type { CaseSnapshot } from "../evals/snapshot.js";
import { ExtensionUnloadedError } from "../extensions/inflight.js";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { type ModelBudgetErrorDetail, ModelBudgetRefused } from "../models/budget-admission.js";
import { hasInvocation, skillLoadOffered } from "../skills/catalog.js";
import type { ToolRegistry, UnavailableTool } from "../tools/registry.js";
import { type CompactionModelPort, chooseSummarizer, type Summarizer } from "./compaction-model.js";
import type { CompactionProgress, CompactionProgressSink } from "./compaction-progress.js";
import type {
  CompactionSettings,
  CompactionSettingsService,
} from "./compaction-settings.service.js";
import {
  type BuildModelRequestInput,
  buildModelRequest,
  latestSummary,
  type MediaBytes,
  type MediaInfo,
  type ModelCallMeta,
  mediaRefs,
  planMedia,
  type RequestTool,
} from "./context/build.js";
import { selectCacheTtl } from "./context/cache-ttl.js";
import {
  acceptSummary,
  buildCompactionRequest,
  chunkTranscript,
  compactionBackoff,
  compactionChunkSize,
  compactionInputBudget,
  compactionPlan,
  compactionRequestOverhead,
  extractSummary,
  MIN_COMPACTION_CHUNK_TOKENS,
  manualOpeningSeqs,
  manualTailBudget,
  nextTranscriptChunk,
  openingSeqs,
  shouldCompact,
  summarySavedTokens,
  turnsSinceSummary,
} from "./context/compaction.js";
import {
  applyFit,
  estimateAfterFit,
  type FitPlan,
  planFit,
  planningBounds,
  planReactiveTrim,
  planSqueezedFit,
  sentOutputCap,
} from "./context/fit.js";
import {
  buildInContextCompactionRequest,
  IN_CONTEXT_BOUNDARY_MODE,
  type InContextBoundary,
  type InContextSkip,
  inContextCoversUpToSeq,
  inContextSummaryAllowed,
  latestModelCall,
  unansweredAfterReply,
  unansweredOpeners,
  withInContextRetryNote,
} from "./context/in-context-compaction.js";
import { guardToolPairs } from "./context/pairing.js";
import { hasProjectSkills, overlongProjectSkills } from "./context/project-root.js";
import { TOOLS_UNSUPPORTED_REMINDER, turnLimitReminder } from "./context/reminders.js";
import { calibrate, estimateTokens } from "./context/tokens.js";
import { toolSetChange } from "./context/tool-changes.js";
import {
  type ConversationKindForHooks,
  fireObserve,
  type HookDenial,
  type HookRunner,
  hookDeniedAudit,
  hookDeniedEvent,
  hookScope,
  recordHookDenial,
} from "./hook-calls.js";
import type { SubagentParent } from "./loop.js";
import { MediaCache } from "./media-cache.js";
import {
  PERMISSION_CONTEXT_RUN_ERRORS,
  type PermissionContextFailureKind,
  permissionContextFailureKind,
  permissionContextKindOfCode,
} from "./permission-context-errors.js";
import {
  type BoundProvider,
  ModelRequestDenied,
  ProviderListError,
  type ProviderRegistry,
  prepareModelStream,
} from "./providers.js";
import { ExecutionRevoked } from "./run-execution.js";
import type { StepLog } from "./step-log.js";
import { budgetRunOf, subagentBudgetUsedUp } from "./subagents/limits.js";
import { type WriteBaseReader, writeBaseViewOf, writeBaseWatcher } from "./write-base.js";

/** 单轮收尾的尾部提醒（模型可见，英文；spec 6 轮次额度收尾）。 */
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

export { TOOLS_UNSUPPORTED_REMINDER } from "./context/reminders.js";

/** 不可用工具提醒的前缀（模型可见，英文）。 */
export const TOOLS_UNAVAILABLE_PREFIX = "The following tools are unavailable in this run: ";

/** 本 run 中此前有工具不可用、现在全部恢复时的提醒（模型可见，英文）。 */
export const TOOLS_AVAILABLE_AGAIN = "All previously unavailable tools are available again.";

/** 不可用工具提醒：`The following tools are unavailable in this run: <ref> (<reason>), ...`。 */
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

/** 可重试错误在同一模型上重试前的默认等待（供应商未给 retryAfterMs 时）。 */
const DEFAULT_RETRY_DELAY_MS = 1000;

/**
 * Longest provider-suggested wait (retryAfterMs) honoured on the same model. With a run deadline
 * the wait must also fit the time the run has left.
 */
const MAX_RETRY_AFTER_MS = 5 * 60_000;

/**
 * Whether waiting `retryAfterMs` on the same model is allowed, and which limit decided it:
 * the ceiling, or the run's remaining deadline (absent: no deadline, only the ceiling applies).
 */
function retryAfterDecision(
  retryAfterMs: number | undefined,
  deadline: number | undefined,
): { fits: boolean; limit: "ceiling" | "deadline"; remainingMs: number | undefined } {
  const wait = retryAfterMs ?? 0;
  const remainingMs = deadline === undefined ? undefined : deadline - Date.now();
  if (wait > MAX_RETRY_AFTER_MS) return { fits: false, limit: "ceiling", remainingMs };
  // the wait must leave time for the retry itself: a wait that ends at the deadline is no wait
  if (remainingMs !== undefined && wait >= remainingMs) {
    return { fits: false, limit: "deadline", remainingMs };
  }
  return { fits: true, limit: remainingMs === undefined ? "ceiling" : "deadline", remainingMs };
}

/** 读事件日志的分页大小。 */
const READ_PAGE = 1000;

/**
 * 流式增量的出口（推给前端等订阅方）；`step_reset` 表示丢弃本步已推出的增量、重新开始。
 * `stream_end` (the step's model stream completed) and `step_end` (the step's `assistant_message`
 * is logged) carry no delta: the run worker's sink writes and then clears the step's live draft on
 * them (spec 2026-11-07 §3.2) and publishes neither. `tool_start` (`callId`, `name`), `tool_input`
 * (`callId`, `text`: a fragment of the call's JSON input), `tool_base` (`callId`, `text`,
 * `sha256`: the file a streaming `Write` replaces; `guess` when it is a guessed candidate, spec
 * 2026-11-27 §4.4) and `tool_base_verdict` (`callId`, `confirmed`: the path closed on a guess) are
 * display only (streaming tool input spec §4): nothing streamed reaches the log, the model or a
 * hook.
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
  /** 工具注册表：每步开始时解析 agent 引用的工具（状态可能在步骤之间变化）。 */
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
   * 会话附件（构建请求时解析日志里的媒体引用；见 AttachmentsService）。未提供时媒体引用一律按「不再可用」处理。
   * 两个方法都只对「确定不存在」返回缺省 / null；暂时故障（存储不可用、网络错误）一律抛错（Ruling M4）。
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

/** 构建请求用到的附件来源。 */
export interface MediaSourceDeps {
  /** 附件行的声明信息（只含绑定在该会话、已 ready 的；没有行的不在结果里）。 */
  info(
    orgId: string,
    conversationId: string,
    ids: readonly string[],
  ): Promise<Map<string, MediaInfo>>;
  /** 字节；对象已不在或内容被替换为 null。`caps` 里的附件只取开头若干字节（`text/*` 封顶，见 planMedia）。 */
  fetch(
    orgId: string,
    conversationId: string,
    ids: readonly string[],
    caps?: ReadonlyMap<string, number>,
  ): Promise<Map<string, MediaBytes | null>>;
}

/**
 * 取附件时存储暂时不可用（Ruling M4）：不把它当成「附件不在」发占位，而是让本次尝试按可重试错误失败
 * （`run.storage_unavailable`），走降级梯子的重试。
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
  /** 会话所属组织（解析工具用）。 */
  orgId: string;
  conversationId: string;
  runId: string;
  step: number;
  agent: AgentDefinition;
  agentVersion: number;
  signal: AbortSignal;
  sink: StreamSink;
  /**
   * 本步开始时 loop 已吸收到的 user_message seq（R31）：seq 更大的 user_message 不进本步请求，
   * 由后续步骤吸收或触发下一轮；写入 `model_call.request.absorbedUpToSeq`，请求可由日志还原。
   */
  absorbedUpToSeq: number;
  /** 本次运行的附件字节缓存（同一次运行的各步共用，见 {@link MediaCache}）；缺省时只在本步内缓存。 */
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
  /** 本步的 `assistant_message` 已存在（幂等命中），未调用模型。 */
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
 * 运行级失败：`code` 写入 `run_failed.error.code`。模型错误为 `model.<kind>`，其余为
 * `run.<reason>`（如 `run.model_unavailable`、`run.provider_unavailable`、`run.provider_error`）。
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

/**
 * The request boundary of one construction (spec B2): only when `deps.permissionContext` exists,
 * awaits its `beforeRequest` and returns the complete ordered log read once after it; undefined
 * without one (no call, no reread). A revoked execution keeps its identical `ExecutionRevoked`, an
 * abort its own error (the ladder turns it into `StepAborted`); every other failure of the
 * callback or the refresh is a {@link PermissionContextBeforeRequestError}.
 */
async function permissionContextBoundary(
  deps: ModelStepDeps,
  input: ModelStepInput,
  attempt: number,
): Promise<ConversationEvent[] | undefined> {
  const port = deps.permissionContext;
  if (!port) return undefined;
  try {
    if (input.accountId === undefined) throw new PermissionContextBeforeRequestError("actor");
    await port.beforeRequest({
      orgId: input.orgId,
      conversationId: input.conversationId,
      runId: input.runId,
      accountId: input.accountId,
      step: input.step,
      signal: input.signal,
      attempt,
    });
    return await readAllEvents(deps.eventLog, input.conversationId);
  } catch (error) {
    if (error instanceof ExecutionRevoked || error instanceof PermissionContextBeforeRequestError)
      throw error;
    if (input.signal.aborted) throw error;
    const kind =
      error instanceof RunError
        ? (permissionContextKindOfCode(error.code) ?? "invalid")
        : permissionContextFailureKind(error);
    throw new PermissionContextBeforeRequestError(kind);
  }
}

/** 幂等键。`usage` 与 `assistant_message` 同批写入，带键保证重放时不重复记账。 */
/** 某步 assistant_message 的幂等键（tools 节点据此找到本步的工具调用）。 */
export const assistantIdemKey = (runId: string, step: number): string =>
  `assistant:${runId}:${step}`;

/** 某步第 attempt 次模型调用的 model_call 幂等键（管线据此找到模型实际收到的工具）。 */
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

/** 本步解析出的工具与是否启用 ToolSearch（见 `ToolRegistry.forAgent`），以及本步已取的附件字节。 */
export interface StepTools {
  list: RequestTool[];
  toolSearch: boolean;
  /** 本步已取到的附件信息与字节；同一步的多次构建（压缩估算、各次尝试）共用。只缓存成功的结果。 */
  media: StepMedia;
}

/** What `ToolRegistry.forAgent` resolved for one request: the tools, ToolSearch and unavailable ones. */
export interface ResolvedAgentTools {
  tools: RequestTool[];
  toolSearch: boolean;
  unavailable: UnavailableTool[];
}

/**
 * The agent's tools for one request, resolved now (connectors and extensions can change between
 * steps): disabled tools and disabled sub-agent tools, a sub-agent's narrower roster, sandbox
 * scoping and replay mode, with `Skill` offered when the log has a catalog snapshot or an
 * invocation. The automatic step path and a manual compact run resolve them the same way, so the
 * compaction sees the same history a step would.
 */
export async function resolveAgentTools(
  deps: Pick<ModelStepDeps, "tools">,
  input: Pick<
    ModelStepInput,
    | "orgId"
    | "conversationId"
    | "agent"
    | "parent"
    | "parentRunId"
    | "subagent"
    | "source"
    | "conversationKind"
  >,
  events: readonly ConversationEvent[],
): Promise<ResolvedAgentTools> {
  const resolved = await deps.tools.forAgent(input.orgId, {
    disabledTools: input.agent.disabledTools,
    subagentTools: input.agent.subagentTools,
    subagents: input.agent.subagents,
    child: input.parent !== undefined || input.parentRunId !== undefined || input.subagent === true,
    forkChild: input.parent?.forSkill === true,
    sandboxConversationId: input.parent?.rootConversationId ?? input.conversationId,
    replay: input.conversationKind === "eval",
    source: input.source,
    skillLoad: skillLoadOffered(
      events.findLast(
        (e): e is Extract<ConversationEvent, { type: "skills_catalog" }> =>
          e.type === "skills_catalog",
      ),
      hasInvocation(events),
      hasProjectSkills(events),
    ),
  });
  return {
    tools: resolved.tools,
    toolSearch: resolved.toolSearch === true,
    unavailable: resolved.unavailable,
  };
}

/** The step's {@link StepTools} from resolved tools: a fresh attachment cache unless one is shared. */
export function stepToolsOf(
  resolved: ResolvedAgentTools,
  input: Pick<ModelStepInput, "mediaCache">,
  deps: Pick<ModelStepDeps, "config">,
): StepTools {
  return {
    list: resolved.tools,
    toolSearch: resolved.toolSearch,
    media: {
      looked: new Set(),
      info: new Map(),
      bytes: new Map(),
      run: input.mediaCache ?? new MediaCache(deps.config.get().attachments.requestMediaBytes),
    },
  };
}

/**
 * 本步的附件缓存：`looked` 是已查过行的 id（没有行的不在 `info` 里）；`run` 是本次运行的字节缓存
 * （跨步复用，键含 etag）。
 */
interface StepMedia {
  looked: Set<string>;
  info: Map<string, MediaInfo>;
  bytes: Map<string, MediaBytes | null>;
  run: MediaCache;
}

const idem = {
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
   * ({@link compactionOrdinal}). A chunked compaction sends one call per chunk, so the chunk index
   * (1-based) is part of the key (context compaction spec §4.5); the one retry of a call cut off at
   * the output token limit adds `:retry` (spec §4.5, issue #959).
   */
  compactionUsage: (runId: string, step: number, n: number, chunk?: number, retry = false) =>
    `usage_compaction:${runId}:${step}:${n}${chunk === undefined ? "" : `:${chunk}`}${retry ? ":retry" : ""}`,
  /**
   * The outcome of one compaction: `n` is its ordinal in the step ({@link compactionOrdinal}), so a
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
const BUDGET_STOP: ModelStepResult = {
  content: [],
  stopReason: "end_turn",
  reused: false,
  aborted: false,
  usage: null,
  budget: true,
};

/** A forced compaction in the ladder used up the sub-agent's budget (see {@link BUDGET_STOP}). */
class BudgetUsedUp extends Error {
  constructor() {
    super("sub-agent budget used up by a compaction call");
    this.name = "BudgetUsedUp";
  }
}

/**
 * A sub-agent checks its budget again after a compaction call, so the step's own request is not a
 * second call over the cap (review M5; the loop checks before each step); the budget wrap-up is the
 * one call allowed over it.
 */
async function budgetUsedUpAfterCompaction(
  deps: ModelStepDeps,
  input: ModelStepInput,
  wrapUpReason: WrapUpReason | null,
): Promise<boolean> {
  if (wrapUpReason === "budget" || input.parentRunId === undefined) return false;
  return subagentBudgetUsedUp(
    deps.db,
    deps.config,
    input.orgId,
    input.parent?.budgetRunId ?? (await budgetRunOf(deps.db, input.parentRunId)),
  );
}

/** The reactive trim cannot reach any of its targets: no trim retry (spec §4.3 point 6). */
class NoReactiveTrim extends Error {
  constructor() {
    super("no reachable reactive trim");
    this.name = "NoReactiveTrim";
  }
}

/** The external signal fired: the step ends as aborted. */
class StepAborted extends Error {
  constructor() {
    super("model step aborted");
    this.name = "StepAborted";
  }
}

/** 一次尝试的失败分类。 */
interface Failure {
  retryable: boolean;
  code: string;
  message: string;
  retryAfterMs: number | undefined;
}

/** 一次模型流的结果（{@link consumeModelStream}）。 */
export interface StreamOutcome {
  content: ContentBlock[];
  stopReason: StopReason;
  usage: ModelUsage;
}

type Runtime = KernelConfig["runtime"];

/**
 * 一步模型调用：幂等 → 读日志 → 压缩 → 尾部提醒 → 构建请求 → 流式（看门狗）→ 降级梯子 → 写事件。
 * 模型看到的一切先写进日志（`model_call` / `reminder` / `compaction_summary`），请求可由日志还原。
 */
export function runModelStep(deps: ModelStepDeps, input: ModelStepInput): Promise<ModelStepResult> {
  return runStep(deps, input, null);
}

/**
 * 单轮收尾：到达步数上限时调用一次。写入收尾 `reminder`（位于请求末尾）；照常带工具（历史里有工具调用时
 * 部分供应商要求请求声明工具，也保持缓存前缀稳定），但 `toolChoice: "none"`——模型只能回复文本。
 * 其余与 `runModelStep` 相同（幂等、降级、中止）。
 *
 * `reason: "budget"`: a sub-agent whose tree used its token budget makes this one call to hand back
 * what it found (sub-agents spec §8.3); it is not stopped by the budget again (one call over).
 */
export function runFinalWrapUp(
  deps: ModelStepDeps,
  input: ModelStepInput,
  reason: WrapUpReason = "max_steps",
): Promise<ModelStepResult> {
  return runStep(deps, input, reason);
}

/**
 * Project root spec §4.5: a project skill whose callable name `project:<name>` is longer than the
 * `Skill` schema takes is left out of the rendered list; said once, at the first step of the run
 * that recorded the `project_root` (the rendering itself is pure and logs nothing).
 */
function logOverlongProjectSkills(
  deps: Pick<ModelStepDeps, "log">,
  input: Pick<ModelStepInput, "conversationId" | "runId">,
  events: readonly ConversationEvent[],
): void {
  const { conversationId, runId } = input;
  const recorded = events.findLast((e) => e.type === "project_root");
  if (recorded?.type !== "project_root" || recorded.runId !== runId) return;
  if (events.some((e) => e.type === "model_call" && e.runId === runId)) return;
  const names = overlongProjectSkills(recorded.payload);
  if (names.length === 0) return;
  deps.log.warn("project skills left out: their project:<name> is longer than Skill takes", {
    conversationId,
    runId,
    project: recorded.payload.project,
    skills: names,
  });
}

async function runStep(
  deps: ModelStepDeps,
  input: ModelStepInput,
  /** The final call's reason, or null for an ordinary step. */
  wrapUpReason: WrapUpReason | null,
): Promise<ModelStepResult> {
  const wrapUp = wrapUpReason !== null;
  const { conversationId, runId, step, signal, sink } = input;
  const existing = await findExisting(deps.eventLog, conversationId, runId, step);
  if (existing) {
    // a crash between the assistant_message and clearing its draft leaves one behind
    sink({ kind: "step_end", runId, step });
    return existing;
  }

  const runtime = deps.config.get().runtime;
  /** 本次尝试已流出的文本；中止时写进 aborted 的 assistant_message。 */
  const streamed = { text: "" };
  try {
    if (signal.aborted) throw new StepAborted();
    let events = await readAllEvents(deps.eventLog, conversationId);
    // an earlier execution of this run already sent this step (it streamed, then crashed or was
    // handed over): this one starts at offset 0, so viewers drop that attempt's draft first
    if (
      events.some((e) => e.type === "model_call" && e.runId === runId && e.payload.step === step)
    ) {
      sink({ kind: "step_reset", runId, step });
    }
    logOverlongProjectSkills(deps, input, events);
    // sticky (M-4): a model.request denial already logged for this step (any attempt, e.g. a crash
    // after recording it) is final: fail the same way, before compaction or any model call. Read from
    // the events just loaded, so it costs no query (M-2).
    if (hookScope(deps.hooks, input)) {
      const prior = stickyModelDenial(events, runId, step);
      if (prior) {
        throw new RunError(
          "run.hook_denied",
          modelDeniedText(prior.payload.plugin, prior.payload.reason),
        );
      }
    }
    // 每步实时解析（连接器 / 插件状态可能在步骤之间变化），解析结果记在 model_call；收尾调用同样带工具
    // a skills catalog snapshot (Ruling M17; an empty one too) or a person's skill invocation in the
    // log → Skill is offered (see skillLoadOffered)
    const resolved = await resolveAgentTools(deps, input, events);
    const tools: StepTools = stepToolsOf(resolved, input, deps);
    const beforeCompaction = events.length;
    // the org's effective compaction and prompt cache settings, once for this step (org >
    // platform > built-in)
    const { compaction, promptCache } = await deps.compactionSettings.resolveStep(input.orgId);
    events = await maybeCompact(deps, input, events, runtime, compaction, tools);
    // a sub-agent checks its budget again after a compaction call, so the step's own request is
    // not a second call over the cap (review M5; the loop checks before each step); the budget
    // wrap-up is the one call allowed over it
    if (
      events.length !== beforeCompaction &&
      (await budgetUsedUpAfterCompaction(deps, input, wrapUpReason))
    ) {
      return BUDGET_STOP;
    }

    // the tool set changed since the previous request (an extension switched on, a sub-agent
    // roster added): tell the model before this request (tool naming spec §9.1). Keyed by the new
    // set, so a retried step finds it in the log (previousToolSet applies it) and writes nothing
    const toolKeys = resolved.tools.map((t) => t.key);
    const change = toolSetChange(events, toolKeys);
    if (change !== null) {
      events = await appendLocal(deps.eventLog, conversationId, events, {
        type: "tools_changed",
        runId,
        idemKey: idem.toolsChanged(runId, step, toolKeys),
        payload: { step, ...change },
      });
    }

    const last = lastToolsReminder(events, runId);
    // 有不可用工具 → 列出；此前列过、现在全部恢复 → 说明已恢复，避免过时的「不可用」成为最后一句
    // （收尾调用不得调用工具，可用性变化不写）。
    const text = wrapUp
      ? null
      : resolved.unavailable.length > 0
        ? toolsUnavailableReminder(resolved.unavailable)
        : last !== null
          ? TOOLS_AVAILABLE_AGAIN
          : null;
    if (text !== null) {
      // 本 run 里模型仍能看到的上一条同类提醒内容相同 → 不重复写（避免每步追加同样的提醒）。
      if (last !== text) {
        events = await appendLocal(deps.eventLog, conversationId, events, {
          type: "reminder",
          runId,
          idemKey: idem.toolsUnavailable(runId, step),
          payload: { step, text },
        });
      }
    }

    let laddered: Awaited<ReturnType<typeof ladder>>;
    try {
      laddered = await ladder(
        deps,
        input,
        events,
        runtime,
        compaction,
        promptCache.longTtl,
        tools,
        wrapUpReason,
        streamed,
      );
    } catch (e) {
      // a forced compaction inside the ladder used up a sub-agent's budget (the same check as
      // after the proactive compaction above)
      if (e instanceof BudgetUsedUp) return BUDGET_STOP;
      throw e;
    }
    const { outcome, ref } = laddered;
    // assistant_message and usage in one append = one transaction, which also owes the usage's
    // usage.report delivery (transactional outbox spec §8.1)
    await appendCounted(deps, input, [
      {
        type: "assistant_message",
        runId,
        idemKey: idem.assistant(runId, step),
        payload: { step, content: outcome.content, stopReason: outcome.stopReason },
      },
      {
        type: "usage",
        runId,
        idemKey: idem.usage(runId, step),
        payload: { step, provider: ref.provider, model: ref.model, ...outcome.usage },
      },
    ]);
    sink({ kind: "step_end", runId, step });
    return {
      content: outcome.content,
      stopReason: outcome.stopReason,
      reused: false,
      aborted: false,
      usage: outcome.usage,
    };
  } catch (e) {
    if (!(e instanceof StepAborted)) throw e;
    // 中止：已流出的文本组装成 aborted 消息；一个字都没流出时 content 为 []（构建请求时不回放）。
    const content: ContentBlock[] =
      streamed.text === "" ? [] : [{ type: "text", text: streamed.text }];
    await deps.eventLog.append(conversationId, [
      {
        type: "assistant_message",
        runId,
        idemKey: idem.assistant(runId, step),
        payload: { step, content, stopReason: "aborted" },
      },
    ]);
    sink({ kind: "step_end", runId, step });
    return { content, stopReason: "aborted", reused: false, aborted: true, usage: null };
  }
}

/**
 * Appends a model call's events (its reply or compaction outcome with its `usage`; also the usage
 * of a `WebFetch` extraction call, `tools/builtins/web/extract.ts`) in one transaction that also
 * owes the `usage.report` delivery of the usage events it newly wrote (transactional outbox spec
 * §8.1). For a sub-agent's run (`input.parentRunId`) that transaction also adds their tokens to the
 * budget run's `subagent_tokens_used` (sub-agents spec §8.3): a usage event already in the log (an
 * idempotent hit after a crash) adds nothing, so each call counts and is reported exactly once.
 */
export async function appendCounted(
  deps: {
    eventLog: Pick<EventLog, "notify">;
    stepLog: Pick<StepLog, "appendCounted" | "appendReported">;
  },
  input: {
    conversationId: string;
    parentRunId?: string | undefined;
    /** The run's budget window (agent map spec §6), when known; else the parent run's. */
    budgetRunId?: string | undefined;
    parent?: { budgetRunId?: string | undefined } | undefined;
  },
  events: AppendEvent[],
): Promise<ConversationEvent[]> {
  const { conversationId, parentRunId } = input;
  const budgetRunId = input.budgetRunId ?? input.parent?.budgetRunId;
  const out =
    parentRunId === undefined
      ? await deps.stepLog.appendReported(conversationId, events)
      : await deps.stepLog.appendCounted(
          conversationId,
          { parentRunId, ...(budgetRunId !== undefined && { budgetRunId }) },
          events,
        );
  if (out.toSeq !== null) await deps.eventLog.notify(conversationId, out.toSeq);
  return out.written;
}

/** The `hook_denied` of a `model.request` denial already logged for this run step (any attempt). */
function stickyModelDenial(
  events: readonly ConversationEvent[],
  runId: string,
  step: number,
): Extract<ConversationEvent, { type: "hook_denied" }> | undefined {
  return events.findLast(
    (e): e is Extract<ConversationEvent, { type: "hook_denied" }> =>
      e.type === "hook_denied" &&
      e.runId === runId &&
      e.payload.mount === "model.request" &&
      e.payload.step === step,
  );
}

/** 幂等命中：返回已写入的 assistant_message（与同批的 usage）对应的结果。 */
async function findExisting(
  eventLog: EventLog,
  conversationId: string,
  runId: string,
  step: number,
): Promise<ModelStepResult | null> {
  const msg = await eventLog.findByIdem(conversationId, idem.assistant(runId, step));
  if (msg?.type !== "assistant_message") return null;
  const u = await eventLog.findByIdem(conversationId, idem.usage(runId, step));
  const usage: ModelUsage | null =
    u?.type === "usage"
      ? {
          inputTokens: u.payload.inputTokens,
          outputTokens: u.payload.outputTokens,
          cacheReadTokens: u.payload.cacheReadTokens,
          cacheWriteTokens: u.payload.cacheWriteTokens,
        }
      : null;
  const { stopReason } = msg.payload;
  return {
    content: msg.payload.content as ContentBlock[],
    stopReason,
    reused: true,
    aborted: stopReason === "aborted",
    usage,
  };
}

/** 本 run 中、最近摘要之后的最后一条工具可用性提醒（不可用 / 已恢复）的文本；没有则 null。 */
function lastToolsReminder(events: ConversationEvent[], runId: string): string | null {
  const floor = latestSummary(events)?.payload.coversUpToSeq ?? Number.NEGATIVE_INFINITY;
  let text: string | null = null;
  for (const e of events) {
    if (
      e.seq > floor &&
      e.type === "reminder" &&
      e.runId === runId &&
      (e.payload.text.startsWith(TOOLS_UNAVAILABLE_PREFIX) ||
        e.payload.text === TOOLS_AVAILABLE_AGAIN)
    ) {
      text = e.payload.text;
    }
  }
  return text;
}

/** 读会话的全部事件（读到当前 last_seq），按 seq 升序。A manual compact run reads it the same way. */
export async function readAllEvents(
  eventLog: Pick<EventLog, "readAfter">,
  conversationId: string,
): Promise<ConversationEvent[]> {
  const out: ConversationEvent[] = [];
  let after = 0;
  for (;;) {
    const page = await eventLog.readAfter(conversationId, after, READ_PAGE);
    out.push(...page);
    const last = page.at(-1);
    if (page.length < READ_PAGE || !last) return out;
    after = last.seq;
  }
}

/**
 * Appends one event and merges it into the step's local event list (an idempotent hit already in
 * the list is not added twice). The gap merge is {@link mergeWritten}'s: events written elsewhere
 * after `readAll` have a lower seq than this one, and a list that skipped them would claim to
 * include them through the request's `toSeq`.
 */
async function appendLocal(
  eventLog: EventLog,
  conversationId: string,
  events: ConversationEvent[],
  event: AppendEvent,
): Promise<ConversationEvent[]> {
  const [written] = await eventLog.append(conversationId, [event]);
  if (!written) return events;
  return mergeWritten(eventLog, conversationId, events, [written]);
}

/**
 * 某次尝试的模型参数：主模型尝试用 `agent.modelParams`，兜底尝试用 `agent.fallbackParams`，
 * 按该模型的声明宽松处理（丢弃未声明 / 不再合法的项并补默认值，见 `sanitizeParams`）。
 * 较早保存的定义可能没有这两个字段，按空处理。
 */
function attemptParams(
  agent: AgentDefinition,
  info: ModelInfo,
  fallback: boolean,
): { value: Record<string, ParamValue>; dropped: string[] } {
  const saved = (fallback ? agent.fallbackParams : agent.modelParams) ?? {};
  return sanitizeParams(info.parameters, saved);
}

/** {@link assembleModelRequest} 的输入。 */
export interface AssembleModelRequestInput extends Omit<BuildModelRequestInput, "tools"> {
  /** 本步解析出的工具；模型不支持工具（`capabilities.tools` 为 false）时不带。 */
  tools: readonly RequestTool[];
  /** 参数里没有 `maxOutputTokens` 旋钮时的输出上限（运行时为 `runtime.maxOutputTokens`）。 */
  defaultMaxOutputTokens: number;
  /**
   * The cap recorded in `model_call.request.maxOutputTokens` (a baseline replay only): the runtime
   * may have clamped it below the knob (context compaction spec §4.3), so a replay that recomputed
   * it from the knob would send a larger cap than the recorded one. Given, it wins over the knob.
   */
  recordedMaxOutputTokens?: number;
  /**
   * A recorded hard-fit plan (context compaction spec §4.3/§4.9): applied after the pairing guard,
   * so a replayed request equals the one that was sent. The plan's message indexes refer to the
   * assembled (post-guard) request; the runtime computes it on the same list.
   */
  fit?: FitPlan;
}

/**
 * 发给模型的请求（纯函数）：`buildModelRequest`（注入 `params` 与本步工具：模型不支持工具时不带；收尾调用带
 * `toolChoice: "none"`）→ `guardToolPairs` → the recorded `fit` plan (when given). 输出上限：参数里有
 * `maxOutputTokens` 旋钮时取 `min(模型上限, 旋钮)`，否则 `min(模型上限, defaultMaxOutputTokens)`；记录了输出
 * 上限的基线回放（`recordedMaxOutputTokens`）原样取记录值，旋钮不再覆盖。
 * 运行时（{@link runModelStep}）与由日志还原请求（`evals/reconstruct.ts`）共用这一份，二者不会漂移。
 */
export function assembleModelRequest(input: AssembleModelRequestInput): {
  request: ModelRequest;
  meta: ModelCallMeta;
  mediaTokens: number;
} {
  const { defaultMaxOutputTokens, recordedMaxOutputTokens, tools, fit, ...rest } = input;
  const built = buildModelRequest({
    ...rest,
    tools: input.model.capabilities.tools ? [...tools] : [],
  });
  const { request } = built;
  // the omission is recorded, so readers never infer it from the reminder text
  if (tools.length > 0 && !input.model.capabilities.tools) built.meta.toolsOmitted = true;
  request.messages = guardToolPairs(request.messages);
  const knob = request.params.maxOutputTokens;
  request.maxOutputTokens = Math.min(
    input.model.maxOutputTokens,
    typeof knob === "number" ? knob : defaultMaxOutputTokens,
  );
  // the recorded cap already carries the clamp against the recorded window and estimate
  if (recordedMaxOutputTokens !== undefined) request.maxOutputTokens = recordedMaxOutputTokens;
  if (fit !== undefined) request.messages = applyFit(request, fit).messages;
  return built;
}

/**
 * The media limits of one request construction, read from the config once, so the fetches
 * ({@link loadMedia}) and the build ({@link buildRequest}) plan with the same values even when a
 * hot reload lands between them.
 */
interface MediaLimits {
  /** `attachments.requestMediaBytes`. */
  budgetBytes: number;
  /** `attachments.readImagesPerRequest`. */
  readImagesPerRequest: number;
}

function mediaLimits(deps: Pick<ModelStepDeps, "config">): MediaLimits {
  const { requestMediaBytes, readImagesPerRequest } = deps.config.get().attachments;
  return { budgetBytes: requestMediaBytes, readImagesPerRequest };
}

/**
 * 由事件构建本步的模型请求（{@link assembleModelRequest}）并给出输入 token 估算。
 *
 * 调用方不变式：不得在「已记录 tool_call、尚未记录其 tool_result」之间构建请求——
 * 否则配对守卫会给进行中的调用补上 unknown 结果并发给模型。运行循环在工具结果落日志后才进入下一步。
 */
function buildRequest(
  limits: MediaLimits,
  events: ConversationEvent[],
  input: ModelStepInput,
  info: ModelInfo,
  params: Record<string, ParamValue>,
  runtime: Runtime,
  tools: StepTools,
  wrapUp: boolean,
  /** The prompt cache lifetime to ask for ({@link selectCacheTtl}); absent asks for none. */
  cacheTtl?: number,
): { request: ModelRequest; meta: ModelCallMeta; estimate: number } {
  const { request, meta, mediaTokens } = assembleModelRequest({
    events,
    agent: input.agent,
    agentVersion: input.agentVersion,
    model: info,
    step: input.step,
    absorbedUpToSeq: input.absorbedUpToSeq,
    params,
    tools: tools.list,
    toolSearch: tools.toolSearch,
    ...(wrapUp && { toolChoice: "none" as const }),
    ...(cacheTtl !== undefined && { cacheTtl }),
    mediaInfo: tools.media.info,
    media: tools.media.bytes,
    mediaBudgetBytes: limits.budgetBytes,
    readImagesPerRequest: limits.readImagesPerRequest,
    defaultMaxOutputTokens: runtime.maxOutputTokens,
  });
  return {
    request,
    meta,
    estimate: estimateTokens(request.messages, request.system, request.tools, mediaTokens),
  };
}

/**
 * 取本次构建要用到的附件（只取该模型会用到的：不支持的图片 / PDF 只发占位，行与字节都不取）：先查行信息，
 * 按 {@link planMedia}（只看声明大小、页数与日志）决定保留哪些，再只取保留的字节（`text/*` 只取开头），
 * 并入 `tools.media`。先查本次运行的缓存（键含 etag），未命中才取。
 * 取不到（确定不存在）的缓存为 null；暂时故障抛 {@link MediaUnavailableError}，不缓存，下一次尝试重新取。
 */
async function loadMedia(
  deps: ModelStepDeps,
  limits: MediaLimits,
  input: ModelStepInput,
  events: ConversationEvent[],
  info: ModelInfo,
  tools: StepTools,
): Promise<void> {
  const cache = tools.media;
  const look = mediaRefs(events, info, limits.readImagesPerRequest).filter(
    (id) => !cache.looked.has(id),
  );
  if (look.length > 0) {
    if (deps.media) {
      let rows: Map<string, MediaInfo>;
      try {
        rows = await deps.media.info(input.orgId, input.conversationId, look);
      } catch (err) {
        throw new MediaUnavailableError(err);
      }
      for (const [id, row] of rows) cache.info.set(id, row);
    }
    for (const id of look) cache.looked.add(id);
  }
  const plan = planMedia(events, info, cache.info, limits.budgetBytes, limits.readImagesPerRequest);
  const runKey = (id: string) =>
    MediaCache.key(id, cache.info.get(id) as MediaInfo, plan.caps.get(id));
  const need: string[] = [];
  for (const id of plan.fetch) {
    if (cache.bytes.has(id)) continue;
    const hit = cache.run.get(runKey(id));
    if (hit) cache.bytes.set(id, hit);
    else need.push(id);
  }
  if (need.length === 0 || !deps.media) return;
  const caps = new Map(
    need.flatMap((id) => (plan.caps.has(id) ? [[id, plan.caps.get(id) as number]] : [])),
  );
  let got: Map<string, MediaBytes | null>;
  try {
    got = await deps.media.fetch(
      input.orgId,
      input.conversationId,
      need,
      caps.size > 0 ? caps : undefined,
    );
  } catch (err) {
    throw new MediaUnavailableError(err);
  }
  for (const id of need) {
    const b = got.get(id) ?? null;
    cache.bytes.set(id, b);
    if (b) cache.run.set(runKey(id), b);
  }
}

/**
 * 上一次成功调用的「未校正估算 vs 真实输入 token」：最近的 usage 及其之前最近的 model_call。
 * 真实输入取 `inputTokens + cacheReadTokens + cacheWriteTokens`（`inputTokens` 只是未缓存部分，
 * 见 plugin-sdk `ModelUsage`）；只用 `inputTokens` 会在大量缓存命中时把估算压到下限，压缩永不触发。
 */
function lastActual(events: ConversationEvent[]): { estimate: number; inputTokens: number } | null {
  let usage: (ConversationEvent & { type: "usage" }) | undefined;
  // compaction calls have their own request (not a model_call): only step usage calibrates
  for (const e of events) if (e.type === "usage" && e.payload.purpose === undefined) usage = e;
  if (!usage) return null;
  let estimate: number | undefined;
  for (const e of events) {
    if (e.seq >= usage.seq) break;
    if (e.type === "model_call") estimate = e.payload.request.estimatedInputTokens;
  }
  if (estimate === undefined) return null;
  const { inputTokens, cacheReadTokens, cacheWriteTokens } = usage.payload;
  return { estimate, inputTokens: inputTokens + cacheReadTokens + cacheWriteTokens };
}

/** 最近一条摘要之后连续失败的压缩次数。 */
function consecutiveCompactionFailures(events: ConversationEvent[]): number {
  let n = 0;
  for (const e of events) {
    if (e.type === "compaction_summary") n = 0;
    else if (e.type === "compaction_failed") n++;
  }
  return n;
}

/**
 * The ordinal of the next compaction of this run's `step`: 1 + the `compaction_summary` /
 * `compaction_failed` events the step already wrote (context compaction spec §4.4, revision
 * 2026-11-15). It keys the compaction's events (summary, failure, usage, hook denial), so every
 * compaction of a step writes its own, while a crash-retried compaction (nothing written yet) gets
 * the same keys again. The backoff keeps counting consecutive failures
 * ({@link consecutiveCompactionFailures}).
 */
function compactionOrdinal(
  events: readonly ConversationEvent[],
  runId: string,
  step: number,
): number {
  let recorded = 0;
  for (const e of events) {
    if (e.runId !== runId) continue;
    if (e.type !== "compaction_summary" && e.type !== "compaction_failed") continue;
    if (e.payload.step === step) recorded++;
  }
  return recorded + 1;
}

/** Estimated input tokens of a plain text (a user message's only content). */
function textTokens(text: string): number {
  return estimateTokens([{ role: "user", content: [{ type: "text", text }] }], []);
}

/** Options of {@link runCompaction} and {@link prepareCompaction}. */
export interface CompactOptions {
  /**
   * The reactive path (context compaction spec §4.4): summarise regardless of the trigger,
   * `enabled: false` and the failure backoff. A proactive call leaves all of them in force.
   */
  force?: boolean;
  /**
   * The model to summarise with (default the agent's main model). The reactive path passes the rung
   * that overflowed: a fallback rung may have a smaller window and the summary must fit it.
   */
  ref?: ModelRef;
  /** Whether `ref` is the fallback rung (its saved params are `fallbackParams`). */
  fallback?: boolean;
  /**
   * A manual compact run (spec §4.7, with `force`): it plans with the manual rule (every turn before
   * the latest summarized, at most {@link manualTailBudget} of the latest turn kept; maintainer
   * decision 2026-11-28), which the reactive path (`force` alone) does not. An outcome the automatic
   * paths keep silent is recorded, so the person sees what their action did: nothing to summarize
   * writes `compaction_skipped`, a model or storage that cannot be reached right now writes
   * `compaction_failed`.
   */
  manual?: boolean;
  /**
   * Summarize the transcript, never the in-context request (idle compaction spec §9.4): the
   * reactive path sets it, since its last request is the one that overflowed.
   */
  transcriptOnly?: boolean;
  /**
   * The idle compact run's mode (idle compaction spec §4.3 check 9, compaction model spec §6.3).
   * `cache`: an in-context skip ends the compaction with nothing written; never the transcript
   * request (a compaction model mapped since arming skips the in-context build, so it writes
   * nothing either: spec issue C3). `compaction_model`: the summarizer must be the compaction
   * model, else the compaction ends with nothing written (`no_compaction_model`); never V. Implies
   * nothing about `manual` (ruling R13: a manual compaction is transcript-only, so the idle run
   * never sets it).
   */
  idle?: IdleMode;
}

/** What one compaction execution wrote: the events, the summary's seq and whether it failed. */
export interface CompactionOutcome {
  /** The step's event list with what the compaction wrote merged in (unchanged when it wrote none). */
  events: ConversationEvent[];
  /** The seq of the `compaction_summary` written; null when none was (skipped or failed). */
  summarySeq: number | null;
  /** Whether a `compaction_failed` was written (a failed call, a denial or a failed acceptance). */
  failed: boolean;
}

/**
 * Why a compaction summarizes the transcript instead of the in-context request (idle compaction
 * spec §9.4): the builder's skips, plus the runtime's own reasons. Logged as a `debug` line with
 * `context=Compaction`.
 */
export type InContextFallback =
  | InContextSkip
  /**
   * `CompactOptions.manual`: a manual compact run keeps the #990 plan on the transcript path
   * (ruling R13).
   */
  | "manual"
  /** `CompactOptions.transcriptOnly` (the reactive path: its last request overflowed). */
  | "transcript_only"
  /** The model is not in the quality-gate table ({@link inContextSummaryAllowed}). */
  | "quality_gate"
  /** No `ModelStepDeps.liveSnapshot` (eval replays). */
  | "no_snapshot"
  /** No agent id on the step input, or a last call without a run. */
  | "no_agent"
  | "snapshot_failed"
  /** The builder threw (a bug: it never throws for a snapshot's content). */
  | "build_failed"
  /** Boundary mode `all` would cover less than the plan: a covered message is not absorbed. */
  | "covers_unabsorbed"
  /**
   * Input the model has not answered follows the last reply (ruling R9, {@link
   * unansweredAfterReply}): a tool result, or an absorbed message other than a run opener.
   */
  | "pending_input"
  /**
   * A configured, usable, eligible compaction model summarizes instead (compaction model spec
   * §4.4, decision Q2): always the transcript.
   */
  | "compaction_model";

/** The in-context summary call of one compaction. */
export interface InContextSummary {
  request: ModelRequest;
  /** The same request with the retry note, sent after a reply cut off at the output limit. */
  retryRequest: ModelRequest;
  /** What the summary covers (boundary mode `all`: every event the request includes). */
  coversUpToSeq: number;
  /** The unanswered run openers re-rendered after the summary ({@link unansweredOpeners}). */
  opening: number[];
}

/**
 * The in-context summary request of a compaction (idle compaction spec §9.4), or why the
 * compaction summarizes the transcript: a manual compact run (ruling R13: it keeps the #990 plan),
 * the reactive path's `transcriptOnly`, a model the quality
 * gate does not list, a compaction model other than the last call's, no live snapshot, or a skip of
 * {@link buildInContextCompactionRequest}. Media come from the step's own media cache (what the
 * next step would send). Never throws.
 */
async function inContextSummary(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  ref: ModelRef,
  info: ModelInfo,
  tools: StepTools,
  settings: { reserveTokens: number; summaryCap: number },
  plan: { coversUpToSeq: number },
  opts: CompactOptions,
): Promise<InContextSummary | { skip: InContextFallback }> {
  // ruling R13: only automatic compactions summarize in context; conditioned on `manual`, never
  // on `force` (the reactive path forces too, and phase 2's idle compact run is not manual)
  if (opts.manual === true) return { skip: "manual" };
  if (opts.transcriptOnly) return { skip: "transcript_only" };
  if (!inContextSummaryAllowed(ref.provider, info.id)) return { skip: "quality_gate" };
  if (deps.liveSnapshot === undefined) return { skip: "no_snapshot" };
  const call = latestModelCall(events);
  if (call === undefined) return { skip: "no_model_call" };
  // The compaction's ref (provider + configured model name) against the last call's recorded one;
  // the builder compares the resolved `info.id` again. The two can differ only for an alias the
  // registry resolves to another id: either mismatch skips to the transcript, so it fails safe.
  if (call.payload.provider !== ref.provider || call.payload.model !== ref.model) {
    return { skip: "model_mismatch" };
  }
  // cheap checks before the snapshot read (the builder repeats this one)
  if (call.payload.request.fit !== undefined) return { skip: "fit_plan" };
  if (input.agentId === undefined || call.runId === null) return { skip: "no_agent" };

  let boundary: InContextBoundary;
  let coversUpToSeq: number;
  if (IN_CONTEXT_BOUNDARY_MODE === "all") {
    boundary = { mode: "all" };
    coversUpToSeq = inContextCoversUpToSeq(events, input.absorbedUpToSeq);
    if (coversUpToSeq < plan.coversUpToSeq) return { skip: "covers_unabsorbed" };
  } else {
    const kept = events.find((e) => e.type === "user_message" && e.seq > plan.coversUpToSeq);
    if (kept === undefined) return { skip: "boundary_ambiguous" };
    boundary = { mode: "marked", firstKeptSeq: kept.seq };
    coversUpToSeq = plan.coversUpToSeq;
  }
  // the openers the summary re-renders, and so the ones the settled-point check admits (what is
  // checked is what is re-rendered): only those after the reference call's reply, which the model
  // has not answered (a turn-start compaction's)
  const opening = unansweredOpeners(
    events,
    openingSeqs(events, input.runId, coversUpToSeq, input.absorbedUpToSeq),
  );
  // ruling R9: only at a settled point; a run opener is re-rendered after the summary (R9a)
  if (
    unansweredAfterReply(events, {
      coversUpToSeq,
      absorbedUpToSeq: input.absorbedUpToSeq,
      openers: opening,
    })
  ) {
    return { skip: "pending_input" };
  }
  // review M1: the request holds only what the summary covers, so no event after an unabsorbed
  // message is both summarized and kept in the tail
  const included = events.filter((e) => e.seq <= coversUpToSeq);

  let snapshot: CaseSnapshot;
  try {
    snapshot = await deps.liveSnapshot(
      input.orgId,
      input.conversationId,
      call.runId,
      input.agentId,
      events,
    );
  } catch (err) {
    deps.log.warn("in-context summary snapshot failed", {
      context: "Compaction",
      conversationId: input.conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { skip: "snapshot_failed" };
  }
  try {
    const built = buildInContextCompactionRequest({
      snapshot,
      events: included,
      absorbedUpToSeq: input.absorbedUpToSeq,
      model: info,
      mediaInfo: tools.media.info,
      media: tools.media.bytes,
      reserveTokens: settings.reserveTokens,
      summaryCap: settings.summaryCap,
      boundary,
      retry: false,
      // the fit check calibrates like the trigger does
      calibration: lastActual(events),
    });
    if ("skip" in built) return built;
    return {
      request: built.request,
      // review M2: built once; the retry form only appends the note (the fit check above did not
      // count its few tokens, which the reserve absorbs)
      retryRequest: withInContextRetryNote(built.request, settings.summaryCap),
      coversUpToSeq,
      opening,
    };
  } catch (err) {
    deps.log.warn("in-context summary request failed to build", {
      context: "Compaction",
      conversationId: input.conversationId,
      err,
    });
    return { skip: "build_failed" };
  }
}

/**
 * What {@link prepareCompaction} decided and built for one compaction, written nowhere: the call
 * part of {@link runCompaction} sends it, `CompactionService.probeIdle` only reads it (idle
 * compaction spec §4.3 checks 8 and 9).
 */
export interface PreparedCompaction {
  /** The conversation model V: what the next request is built for (`opts.ref` or the agent's). */
  info: ModelInfo;
  /** V's ref (`opts.ref` or the agent's main model): the estimate, the plan and the fit use it. */
  ref: ModelRef;
  /**
   * Who writes the summary (compaction model spec §3): the compaction model C, or V. The call
   * part uses only it (request, hooks, usage, stream, chunk budget).
   */
  summarizer: Summarizer;
  /** The calibrated estimate of the next step's request (what the trigger compares). */
  estimate: number;
  /** V's context window. */
  window: number;
  /** The estimated tokens of the plan's transcript: what no summary covers yet. */
  growthTokens: number;
  plan: { coversUpToSeq: number; transcript: string };
  /** Whether the manual rule planned it (`opts.manual`). */
  manual: boolean;
  /** The summary call's output cap (context compaction spec §4.8): `summarizer.cap`. */
  summaryCap: number;
  /** The in-context summary request, or why the compaction would summarize the transcript. */
  inContext: InContextSummary | { skip: InContextFallback };
}

/** Why {@link prepareCompaction} found no compaction to run. */
export type CompactionPrepareSkip =
  /** Below the proactive trigger (never with `force`). */
  | { skipped: "trigger" }
  /** The failure backoff holds a proactive attempt (never with `force`). */
  | { skipped: "backoff" }
  /** Nothing precedes the kept tail. */
  | { skipped: "no_plan"; estimate: number; window: number }
  /** The model or the attachment storage cannot be reached right now. */
  | { skipped: "unavailable"; reason: string }
  /**
   * `opts.idle === "compaction_model"` and the summarizer is not the compaction model (unmapped,
   * unavailable or too small now): the idle run never falls back to V (compaction model spec §6.3).
   */
  | { skipped: "no_compaction_model" };

/**
 * The preparation of one compaction (idle compaction spec §4.3): resolve the model, load the media,
 * build the next step's request and calibrate its estimate, apply the trigger and the backoff (unless
 * `opts.force`), plan, choose the summarizer ({@link chooseSummarizer}: the org's compaction model
 * when it is usable and eligible, else V), and build the in-context summary request
 * ({@link inContextSummary}; skipped when the compaction model summarizes). It writes nothing and
 * sends no model call; the outcomes a manual compaction records (`compaction_skipped`,
 * `compaction_failed` for an unavailable model) are {@link runCompaction}'s. `hooks.planned` runs
 * once the summarizer is chosen (an idle run in compaction-model mode without one ends before it),
 * before the in-context build reads the live snapshot.
 */
export async function prepareCompaction(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  runtime: Runtime,
  compaction: CompactionSettings,
  tools: StepTools,
  opts: CompactOptions = {},
  hooks: { planned?: () => void } = {},
): Promise<PreparedCompaction | CompactionPrepareSkip> {
  const modelRef = opts.ref ?? input.agent.model;
  let provider: BoundProvider;
  let info: ModelInfo;
  try {
    ({ provider, info } = await deps.registry.resolve(input.orgId, modelRef));
  } catch (err) {
    deps.log.warn("compaction skipped: model unavailable", { model: modelRef, err });
    return { skipped: "unavailable", reason: "the model is unavailable" };
  }
  const limits = mediaLimits(deps);
  try {
    await loadMedia(deps, limits, input, events, info, tools);
  } catch (err) {
    if (!(err instanceof MediaUnavailableError)) throw err;
    // storage is temporarily unavailable: skip compaction for this step and leave it to the
    // fallback ladder, which treats it as a retryable error
    deps.log.warn("compaction skipped: attachment storage unavailable", {
      conversationId: input.conversationId,
      err,
    });
    return { skipped: "unavailable", reason: "attachment storage is unavailable" };
  }
  const { request: built, estimate: raw } = buildRequest(
    limits,
    events,
    input,
    info,
    attemptParams(input.agent, info, opts.fallback === true).value,
    runtime,
    tools,
    false,
  );
  const estimate = calibrate(raw, lastActual(events));
  // The trigger's output cap is the step's own cap, min(agent max, model max) (spec §4.1), not the
  // settings' maxOutputTokens — that one caps the summary call (spec §4.8).
  const output = built.maxOutputTokens;
  // planned with the bounds every step request uses (spec §4.1): O_p and R_p
  const bounds = planningBounds(info.contextWindow, output, compaction.reserveTokens);
  // The hard line ignores both gates: enabled: false turns proactive early compaction off only,
  // and backoff only delays proactive attempts (context compaction spec §4.1). The reactive path
  // (`force`) ignores the trigger entirely (spec §4.4).
  if (!opts.force) {
    if (estimate + bounds.output <= info.contextWindow && compactionBackoff(events))
      return { skipped: "backoff" };
    if (!shouldCompact(estimate, info.contextWindow, { ...compaction, maxOutputTokens: output })) {
      return { skipped: "trigger" };
    }
  }
  // the input room left for the kept tail: the planning target `W - O_p - R_p`, minus the system
  // prompt and tool definitions every request carries
  const tailBudget = bounds.target - estimateTokens([], built.system, built.tools);
  // a manual compaction ignores keepRecentTurns and keeps at most about a fifth of the window of
  // the latest turn (spec §4.7, maintainer decision 2026-11-28); the reactive path (`force`
  // without `manual`) plans like the proactive one. A manual compaction always summarizes the
  // transcript with this plan (ruling R13); an automatic one may summarize in context below
  const manual = opts.manual === true;
  const plan = manual
    ? compactionPlan(events, compaction, manualTailBudget(info.contextWindow, tailBudget), {
        manual: true,
      })
    : compactionPlan(events, compaction, tailBudget);
  if (!plan) return { skipped: "no_plan", estimate, window: info.contextWindow };
  // compaction model spec §4.2: the purpose is read only now (the trigger passed, a plan exists),
  // so a step that does not compact pays nothing; the plan above is V's either way
  let summarizer: Summarizer;
  try {
    ({ summarizer } = await chooseSummarizer(
      deps,
      input.orgId,
      { ref: modelRef, provider, info },
      compaction,
    ));
  } catch (err) {
    // the purpose could not be read (not "unconfigured": that is V by today's rules): the
    // compaction ends as an unavailable model does, never on V, and the step continues
    deps.log.warn("compaction skipped: the compaction model is unavailable", {
      context: "Compaction",
      conversationId: input.conversationId,
      err,
    });
    return { skipped: "unavailable", reason: "the compaction model is unavailable" };
  }
  if (opts.idle === "compaction_model" && summarizer.source !== "compaction_model") {
    return { skipped: "no_compaction_model" };
  }
  hooks.planned?.();
  // the summary call's output cap: the org's effective setting, never above V's own cap nor, on
  // the compaction model, above its cap (context compaction spec §4.8, compaction model spec §5.1)
  const summaryCap = summarizer.cap;
  // idle compaction spec §9.4: an automatic compaction tries the summary from the conversation's
  // last request first (its cached prefix); a skip (always for a manual one, ruling R13)
  // summarizes the transcript exactly as before, or ends a cache-mode idle one. A compaction
  // model always summarizes the transcript (compaction model spec §4.4, Q2).
  const inContext: InContextSummary | { skip: InContextFallback } =
    summarizer.source === "compaction_model"
      ? { skip: "compaction_model" }
      : await inContextSummary(
          deps,
          input,
          events,
          modelRef,
          info,
          tools,
          { reserveTokens: compaction.reserveTokens, summaryCap },
          plan,
          opts,
        );
  return {
    info,
    ref: modelRef,
    summarizer,
    estimate,
    window: info.contextWindow,
    growthTokens: textTokens(plan.transcript),
    plan,
    manual,
    summaryCap,
    inContext,
  };
}

/**
 * Compaction: summarize the earlier conversation with the main model (consumed non-streaming) when
 * the calibrated estimate crosses the trigger (context compaction spec §4.1). The hard line
 * (`estimate + output > window`) ignores `enabled: false` and the failure backoff; the proactive
 * trigger respects both. Accepted → `compaction_summary`; too short or an error →
 * `compaction_failed` (attempt from 1, consecutive failures increment), and the step continues
 * unchanged. When the main model cannot be resolved right now, compaction is skipped and the
 * fallback ladder handles the step.
 *
 * `opts.force` (the reactive path, spec §4.4, and a manual compact run, spec §4.7) bypasses the
 * trigger, `enabled` and the backoff, and `opts.ref` makes it summarise with the rung's model rather
 * than the agent's main model. `opts.idle` (the idle compact run, idle compaction spec §4.3)
 * ends the compaction with nothing written when its summarizer does not apply: the in-context
 * summary in `cache` mode, the compaction model in `compaction_model` mode. The summary calls go
 * to the prepared summarizer (compaction model spec §3): the org's compaction model when one is
 * usable and eligible, else the conversation model; a failed or denied call on it is never
 * retried on the other (decision Q1).
 *
 * The one execution every path runs: the automatic step path through {@link maybeCompact} and a
 * compact run (manual or idle) through `CompactionService.force`. The preparation is
 * {@link prepareCompaction}; this adds the outcomes a manual run records and the call part.
 */
export async function runCompaction(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  runtime: Runtime,
  compaction: CompactionSettings,
  tools: StepTools,
  opts: CompactOptions = {},
): Promise<CompactionOutcome> {
  /** Nothing was written (the compaction was skipped): the step's own path just continues. */
  const skipped = (evs: ConversationEvent[]): CompactionOutcome => ({
    events: evs,
    summarySeq: null,
    failed: false,
  });
  /**
   * A manual compact run's early end that the automatic paths keep silent: recorded as its
   * outcome (`compaction_failed` with a fixed reason), else just skipped.
   */
  const unavailable = async (reason: string): Promise<CompactionOutcome> => {
    if (opts.manual !== true) return skipped(events);
    const written = await appendCounted(deps, input, [
      {
        type: "compaction_failed",
        runId: input.runId,
        idemKey: idem.compactionFailed(
          input.runId,
          input.step,
          compactionOrdinal(events, input.runId, input.step),
        ),
        payload: {
          attempt: consecutiveCompactionFailures(events) + 1,
          step: input.step,
          reason,
        },
      },
    ]);
    const merged = await mergeWritten(deps.eventLog, input.conversationId, events, written);
    return { events: merged, summarySeq: null, failed: true };
  };
  // §4.6 progress: from the plan on the compaction is certain, so the conversation may show a row.
  // It is display-only (Redis + a bus message, never the log); a lost update costs nothing. A
  // cache-mode idle compaction is certain only once its in-context request exists, so it shows the
  // row after it; a compaction-model one once its summarizer is chosen (the planned hook).
  let startedAt = 0;
  const progressOf = (progress: CompactionProgress): void => {
    deps.compactionProgress?.update({
      runId: input.runId,
      conversationId: input.conversationId,
      ...(input.agentId !== undefined && { agentId: input.agentId }),
      progress,
    });
  };
  const preparing = (): void => {
    startedAt = Date.now();
    progressOf({ phase: "preparing", step: input.step, startedAt });
  };
  const prepared = await prepareCompaction(deps, input, events, runtime, compaction, tools, opts, {
    planned: () => {
      if (opts.idle !== "cache") preparing();
    },
  });
  if ("skipped" in prepared) {
    if (prepared.skipped === "unavailable") return unavailable(prepared.reason);
    // an idle run in compaction-model mode without the compaction model: nothing written
    if (prepared.skipped === "no_compaction_model") return skipped(events);
    if (prepared.skipped !== "no_plan" || opts.manual !== true) return skipped(events);
    // a manual compaction that finds nothing to summarize says so (display only, never
    // model-visible): nothing precedes the kept tail
    const written = await appendCounted(deps, input, [
      {
        type: "compaction_skipped",
        runId: input.runId,
        idemKey: idem.compactionSkipped(input.runId),
        payload: {
          reason: "nothing_to_summarize",
          turns: turnsSinceSummary(events),
          step: input.step,
        },
      },
    ]);
    return {
      events: await mergeWritten(deps.eventLog, input.conversationId, events, written),
      summarySeq: null,
      failed: false,
    };
  }
  // the call part uses only the summarizer: the plan above was V's (compaction model spec §5.1)
  const { summarizer, plan, manual, summaryCap, inContext } = prepared;
  const { provider, info } = summarizer;
  const ic = "skip" in inContext ? null : inContext;
  if ("skip" in inContext) {
    deps.log.debug?.("in-context summary skipped", {
      context: "Compaction",
      conversationId: input.conversationId,
      reason: inContext.skip,
    });
    // the cache-mode idle compact run never falls back to the transcript request (idle compaction
    // spec §4.3 check 9): it ends with nothing written
    if (opts.idle === "cache") return skipped(events);
  } else if (opts.idle === "cache") {
    preparing();
  }

  const { runId, step, signal, conversationId } = input;
  const ref = summarizer.ref;
  /** The model a summary or a failed call names (compaction model spec §7.1; not model-visible). */
  const writtenBy = { provider: ref.provider, model: ref.model };
  // review M6: the preparation awaited the snapshot read; an abort meanwhile sends no call
  if (signal.aborted) {
    deps.compactionProgress?.clear(runId);
    throw new StepAborted();
  }
  const coversUpToSeq = ic?.coversUpToSeq ?? plan.coversUpToSeq;
  // decided now and recorded in the summary (spec §4.2): the request never depends on later events;
  // a manual compact run is started by no message: the turn it cuts into is the latest message run's
  const opening =
    ic?.opening ??
    (manual
      ? manualOpeningSeqs(events, coversUpToSeq, input.absorbedUpToSeq)
      : openingSeqs(events, input.runId, coversUpToSeq, input.absorbedUpToSeq));
  // the payload's attempt drives the backoff; the keys use the compaction's ordinal in the step
  const attemptNo = consecutiveCompactionFailures(events) + 1;
  const ordinal = compactionOrdinal(events, runId, step);
  // hooks see compaction calls like step attempts (I-1): same scope, chat runs only
  const scope = hookScope(deps.hooks, input);
  const hookBase = scope && {
    ...scope,
    purpose: "compaction" as const,
    step,
    attempt: 1,
    provider: ref.provider,
    model: ref.model,
  };
  // §4.5: one summary call's input room is B = Wc - Cmax - R. The room the running summary takes
  // in the next call (at least half of the output cap) and the request's fixed overhead (the
  // instruction and the transcript wrapper) are subtracted from it, leaving the chunk size. A
  // transcript over it is summarised chunk by chunk, each call sent the running summary before its
  // chunk; the actual running summary can be up to the full output cap, so each call after the
  // first shrinks its chunk to that estimate. A degenerate budget (a window smaller than the cap,
  // the reserve, the overhead and the allowance, or one that leaves less than a usable chunk)
  // leaves the single call as before: a chunk below the floor would fail the first call instead.
  const budget = compactionInputBudget(info.contextWindow, summaryCap, compaction.reserveTokens);
  const overhead = compactionRequestOverhead();
  const allowance = Math.ceil(summaryCap / 2);
  const baseChunkSize = compactionChunkSize(budget, summaryCap);
  // the whole transcript is one call unless it is over a usable base chunk size; the in-context
  // request is never chunked (spec §4.5): it is one request the model already accepted
  let remaining: string | null =
    ic === null &&
    baseChunkSize >= MIN_COMPACTION_CHUNK_TOKENS &&
    textTokens(plan.transcript) > baseChunkSize
      ? plan.transcript
      : null;
  /** Whether this compaction is chunked (real `i/N` progress only in this path). */
  const chunked = remaining !== null;
  /** The chunk count the current chunk size plans (updated when the running summary shrinks it). */
  let plannedChunks = chunked ? chunkTranscript(plan.transcript, baseChunkSize).length : 0;
  let lastChunkSize = baseChunkSize;

  let failure: string | null = null;
  let budgetRefusal: ModelBudgetRefused | undefined;
  /** The 1-based chunk whose call failed or was denied, when the compaction was chunked. */
  let failedChunk: number | null = null;
  let denial: { verdict: HookDenial; chunk: number } | null = null;
  let summary = "";
  /** Whether the compaction really took more than one call. */
  let multiChunk = false;
  /** The chunks sent (a retried chunk counts once); the total is known only when the compaction ends. */
  let attempted = 0;
  const usages: { chunk: number | undefined; retry: boolean; usage: ModelUsage }[] = [];
  for (;;) {
    let chunkText: string;
    if (remaining === null) {
      chunkText = plan.transcript;
    } else {
      // this call's chunk: the previous call's summary may be longer than the allowance, so
      // reserve its real estimate (the allowance is only the floor)
      const held = Math.max(
        allowance,
        summary === "" ? 0 : textTokens(`[Earlier summary]\n${summary}\n\n`),
      );
      const size = Math.min(baseChunkSize, budget - overhead - held);
      // A chunk below the floor would make nextTranscriptChunk clamp to one token: fail with a
      // clear reason instead of a call storm (context compaction spec §4.5).
      if (size < MIN_COMPACTION_CHUNK_TOKENS) {
        failure = `the running summary leaves too little room for a chunk (${Math.max(0, size)} tokens, at least ${MIN_COMPACTION_CHUNK_TOKENS} needed)`;
        failedChunk = attempted + 1;
        break;
      }
      const next = nextTranscriptChunk(remaining, size);
      if (next === null) break;
      chunkText = next.chunk;
      remaining = next.rest.length === 0 ? null : next.rest;
      if (remaining !== null) multiChunk = true;
      // the real total, recomputed only when the running summary shrank this call's chunk
      if (size !== lastChunkSize) {
        lastChunkSize = size;
        plannedChunks =
          attempted + 1 + (remaining === null ? 0 : chunkTranscript(remaining, size).length);
      }
    }
    attempted++;
    const chunkNo = attempted;
    const current = {
      phase: "summarizing" as const,
      step,
      startedAt,
      ...(chunked ? { chunk: chunkNo, chunks: plannedChunks } : {}),
      chars: 0,
    };
    progressOf(current);
    // call 1 summarises chunk 1; call i carries the running summary before its chunk, which the
    // instruction merges (compactionPlan formats a previous summary the same way)
    const callInput = summary === "" ? chunkText : `[Earlier summary]\n${summary}\n\n${chunkText}`;
    // A call that stops at the output token limit returns a cut-off summary that extractSummary
    // would still pass on (an unclosed <analysis> or a dangling <summary> is stripped): it is a
    // failed attempt, asked once more for a shorter summary from the start; a second cut-off fails
    // the compaction (spec §4.5, issue #959)
    let retry = false;
    for (;;) {
      const request =
        ic !== null
          ? retry
            ? ic.retryRequest
            : ic.request
          : buildCompactionRequest(callInput, info.id, summaryCap, {
              retry,
              params: summarizer.params,
            });
      let stream: Awaited<ReturnType<typeof prepareModelStream>>;
      try {
        stream = await prepareModelStream(
          provider,
          request,
          {
            ...ref,
            orgId: input.orgId,
            purpose: input.conversationKind === "eval" ? "eval" : "compaction",
            budgetSite: { conversationId, runId },
            scope,
            step,
            attempt: retry ? 2 : 1,
            hooks: deps.modelRequestHooks ?? deps.hooks,
          },
          signal,
          deps.log,
        );
      } catch (err) {
        if (signal.aborted) {
          deps.compactionProgress?.clear(runId);
          throw new StepAborted();
        }
        if (err instanceof ModelBudgetRefused) {
          budgetRefusal = err;
          break;
        }
        if (!(err instanceof ModelRequestDenied)) throw err;
        denial = { verdict: err.verdict, chunk: chunkNo };
        break;
      }
      const sentAt = Date.now();
      try {
        let partial = "";
        const out = await consumeModelStream(
          stream,
          request.model,
          info.streamIdleTimeoutMs ?? runtime.streamIdleMs,
          signal,
          (ev) => {
            if (ev.type !== "text_delta") return;
            partial += ev.text;
            // throttled by the sink (≤ once per 200 ms); real characters, never a percentage
            progressOf({
              phase: "summarizing",
              step,
              startedAt,
              ...(chunked ? { chunk: chunkNo, chunks: plannedChunks } : {}),
              chars: partial.length,
            });
          },
          deps.log,
        );
        usages.push({ chunk: multiChunk ? chunkNo : undefined, retry, usage: out.usage });
        if (hookBase && deps.hooks) {
          fireObserve(
            deps.hooks,
            "model.response",
            {
              ...hookBase,
              attempt: retry ? 2 : 1,
              outcome: "ok",
              content: out.content,
              stopReason: out.stopReason,
              usage: out.usage,
              latencyMs: Date.now() - sentAt,
            },
            signal,
            deps.log,
          );
        }
        // the in-context request declares the conversation's tools under toolChoice "none": a
        // reply that calls one anyway is no summary (idle compaction spec §9.4)
        if (out.content.some((b) => b.type === "tool_call")) {
          failure = "summary reply called a tool";
          failedChunk = multiChunk ? chunkNo : null;
          break;
        }
        if (out.stopReason === "max_tokens") {
          if (!retry) {
            deps.log.warn("compaction summary cut off at the output token limit; asking again", {
              conversationId,
              ...(multiChunk ? { chunk: chunkNo } : {}),
            });
            retry = true;
            continue;
          }
          failure = `summary cut off at the output token limit (${summaryCap} tokens), also when asked again for a shorter one`;
          failedChunk = multiChunk ? chunkNo : null;
          break;
        }
        const final = out.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
        // store only the <summary> block: the <analysis> scratchpad must not enter later requests
        summary = extractSummary(final || partial);
        // an intermediate call with nothing to carry forward would silently drop every chunk before
        // it: fail the compaction instead (spec §4.5), no partial summary
        if (remaining !== null && summary === "") {
          failure = "a chunk produced no summary";
          failedChunk = multiChunk ? chunkNo : null;
          break;
        }
        // the last call's text is the summary, accepted against the full transcript (spec §4.5)
        if (remaining === null && !acceptSummary(summary, plan.transcript)) {
          failure = `summary too short (${summary.length} chars)`;
          failedChunk = multiChunk ? chunkNo : null;
        }
      } catch (err) {
        if (err instanceof StepAborted) {
          // aborted mid-call: clear the progress key here (the success and failure paths clear at
          // the end; the abort path throws past them)
          deps.compactionProgress?.clear(runId);
          throw err;
        }
        if (hookBase && deps.hooks) {
          fireObserve(
            deps.hooks,
            "model.response",
            {
              ...hookBase,
              attempt: retry ? 2 : 1,
              outcome: "failed",
              content: [],
              stopReason: null,
              usage: null,
              latencyMs: Date.now() - sentAt,
              errorCode: classify(err).code,
            },
            signal,
            deps.log,
          );
        }
        failure = err instanceof Error ? err.message : String(err);
        failedChunk = multiChunk ? chunkNo : null;
        break;
      }
      break;
    }
    if (failure !== null || denial !== null || budgetRefusal) break;
    // the whole transcript was this one call, or its last chunk is done
    if (remaining === null) break;
  }

  // only a compaction that still has something to write shows the writing phase: a failed or denied
  // one jumps straight to its failure event (folded review Minor)
  if (failure === null && denial === null && !budgetRefusal) {
    progressOf({ phase: "writing", step, startedAt });
  }

  /** The chunk a failure stopped at, for the reason (empty when the compaction was not chunked). */
  const chunkNote = (chunk: number | null): string => (chunk === null ? "" : ` (chunk ${chunk})`);

  /** One usage event per completed call (spec §4.5); a chunked call carries its chunk index. */
  const usageEvents = (): AppendEvent[] =>
    usages.map(({ chunk, retry, usage }) => ({
      type: "usage" as const,
      runId,
      idemKey: idem.compactionUsage(runId, step, ordinal, chunk, retry),
      payload: {
        step,
        provider: ref.provider,
        model: ref.model,
        ...usage,
        purpose: "compaction" as const,
        ...(chunk !== undefined ? { chunk, chunks: attempted } : {}),
      },
    }));

  if (budgetRefusal) {
    try {
      if (usages.length > 0) await appendCounted(deps, input, usageEvents());
    } finally {
      deps.compactionProgress?.clear(runId);
    }
    throw new RunError(budgetRefusal.code, budgetRefusal.message, budgetRefusal.budgetDetail);
  }

  if (denial !== null) {
    // compaction fails (generic reason in the log, raw detail only in the audit row, R12); the
    // step continues and its own request meets the hooks next
    const verdict = denial.verdict;
    const site = {
      orgId: input.orgId,
      conversationId,
      runId,
      ...(input.accountId !== undefined && { accountId: input.accountId }),
      ...(input.agentId !== undefined && { agentId: input.agentId }),
      idemKey: `hook_denied_compaction:${runId}:${step}:${ordinal}`,
    };
    const denied = hookDeniedEvent(site, "model.request", verdict, { step, attempt: 1 });
    const entry = hookDeniedAudit(site, denied.payload, verdict);
    entry.detail = {
      ...entry.detail,
      purpose: input.conversationKind === "eval" ? "eval" : "compaction",
    };
    const failed: AppendEvent = {
      type: "compaction_failed",
      runId,
      idemKey: idem.compactionFailed(runId, step, ordinal),
      payload: {
        attempt: attemptNo,
        step,
        reason: `compaction request blocked by the "${verdict.plugin}" policy hook (${verdict.cause})${chunkNote(multiChunk ? denial.chunk : null)}`,
        model: writtenBy,
      },
    };
    deps.log.warn("compaction blocked by a policy hook", {
      conversationId,
      plugin: verdict.plugin,
      cause: verdict.cause,
    });
    // the chunk calls that completed before the denial are still billed and reported
    const billed = usages.length > 0 ? await appendCounted(deps, input, usageEvents()) : [];
    const written = await deps.stepLog.appendAudited(conversationId, [failed], entry);
    if (written.length > 0) {
      await deps.eventLog.notify(conversationId, Math.max(...written.map((e) => e.seq)));
    }
    const merged = await mergeWritten(deps.eventLog, conversationId, events, [
      ...billed,
      ...written,
    ]);
    deps.compactionProgress?.clear(runId);
    return { events: merged, summarySeq: null, failed: true };
  }

  if (failure !== null) {
    deps.log.warn("compaction failed", { conversationId, reason: failure });
  }
  // review M4: an in-context summary (boundary mode all) covers more than the plan's transcript:
  // what it saved is estimated from the transcript of everything it covers
  const savedFrom =
    ic === null
      ? plan.transcript
      : (compactionPlan(
          events.filter((e) => e.seq <= coversUpToSeq),
          { ...compaction, keepRecentTurns: 0 },
          Number.POSITIVE_INFINITY,
        )?.transcript ?? plan.transcript);
  const event: AppendEvent =
    failure === null
      ? {
          type: "compaction_summary",
          runId,
          // the manual compact run's run id is in it; a crash-retried attempt writes nothing twice
          idemKey: idem.compactionSummary(runId, step, ordinal),
          payload: {
            coversUpToSeq,
            text: summary,
            // the run's opening messages the summary covers: request building re-renders them
            ...(opening.length > 0 && { openingSeqs: opening }),
            // what compaction saved: the estimated transcript input minus the stored summary
            // output (context compaction spec §4.9)
            savedTokens: summarySavedTokens(savedFrom, summary),
            method: ic !== null ? "in_context" : "transcript",
            step,
            model: writtenBy,
          },
        }
      : {
          type: "compaction_failed",
          runId,
          idemKey: idem.compactionFailed(runId, step, ordinal),
          payload: {
            attempt: attemptNo,
            step,
            reason: `${failure}${chunkNote(failedChunk)}`,
            model: writtenBy,
          },
        };
  // the compaction calls' usage (I-1): logged with the outcome in one append (one transaction),
  // marked `purpose: "compaction"` so step consumers (calibration, trajectory steps, replay plans)
  // skip it; a chunked compaction writes one per call, each keyed by its chunk
  const batch: AppendEvent[] = [event, ...usageEvents()];
  const written = await appendCounted(deps, input, batch);
  const merged = await mergeWritten(deps.eventLog, conversationId, events, written);
  deps.compactionProgress?.clear(runId);
  return {
    events: merged,
    summarySeq:
      failure === null ? (written.find((e) => e.type === "compaction_summary")?.seq ?? null) : null,
    failed: failure !== null,
  };
}

/**
 * The automatic path's compaction: {@link runCompaction} under the trigger's gates, returning only
 * the step's event list (the step does not care whether a summary was written).
 */
async function maybeCompact(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  runtime: Runtime,
  compaction: CompactionSettings,
  tools: StepTools,
  opts: CompactOptions = {},
): Promise<ConversationEvent[]> {
  return (await runCompaction(deps, input, events, runtime, compaction, tools, opts)).events;
}

/**
 * Merges events we just wrote into the step's local list, reading any gap first (the guarantee
 * {@link appendLocal} gives): another writer may have appended an event between the local maximum
 * and a seq we wrote, and a request built from a list that skipped it would claim (through its
 * `toSeq`) to include an event it does not carry. Idempotent hits already in the list are not added
 * twice; the result is ordered by seq.
 */
async function mergeWritten(
  eventLog: Pick<EventLog, "readAfter">,
  conversationId: string,
  events: ConversationEvent[],
  written: readonly ConversationEvent[],
): Promise<ConversationEvent[]> {
  const fresh = written
    .filter((w) => !events.some((e) => e.seq === w.seq))
    .sort((a, b) => a.seq - b.seq);
  if (fresh.length === 0) return events;
  const out = [...events];
  let after = events.reduce((m, e) => Math.max(m, e.seq), 0);
  for (const w of fresh) {
    while (w.seq > after + 1) {
      const page = await eventLog.readAfter(
        conversationId,
        after,
        Math.min(READ_PAGE, w.seq - after - 1),
      );
      const inGap = page.filter((e) => e.seq > after && e.seq < w.seq);
      out.push(...inGap);
      const last = inGap.at(-1);
      if (!last || inGap.length < page.length) break;
      after = last.seq;
    }
    out.push(w);
    after = w.seq;
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/**
 * The degradation ladder: the main model -> one retry of the main model (waiting
 * `retryAfterMs ?? 1000`, abortable) -> `agent.fallback` (when set). The same-model retry is
 * skipped when the suggested wait does not fit the run's remaining time or exceeds
 * `MAX_RETRY_AFTER_MS`. After each attempt resolves its model and before it writes `model_call`,
 * the step's trailing reminders are written (each idempotent per step, written once): the model has
 * no tool support while the step has tools -> {@link TOOLS_UNSUPPORTED_REMINDER}; then the turn
 * reminder or the wrap-up reminder (which therefore ends the request). Every real attempt writes
 * its own `model_call` (attempt counts up from 1, skipped ones not counted); a retry first sends
 * `step_reset` through the sink. A non-retryable failure or an exhausted ladder -> `RunError`; except that the agent's own model failing to resolve as
 * `agent.model_unavailable` (gone from the list, disabled since the agent was saved, its provider
 * not configured in the org: spec B §5.3) goes straight to `agent.fallback` when there is one,
 * without the same-model retry.
 */
async function ladder(
  deps: ModelStepDeps,
  input: ModelStepInput,
  events: ConversationEvent[],
  runtime: Runtime,
  compaction: CompactionSettings,
  /** `promptCache.longTtl` for the run's organization: each rung picks its model's tier from it. */
  longTtl: boolean,
  tools: StepTools,
  wrapUpReason: WrapUpReason | null,
  streamed: { text: string },
): Promise<{ outcome: StreamOutcome; ref: ModelRef }> {
  const { conversationId, runId, step, signal, sink, agent } = input;
  const wrapUp = wrapUpReason !== null;
  const turnReminder =
    wrapUpReason === "budget"
      ? BUDGET_WRAP_UP_REMINDER
      : wrapUp
        ? WRAP_UP_REMINDER
        : input.maxSteps === undefined
          ? null
          : turnLimitReminder(step, input.maxSteps);
  let evs = events;
  const rungs: { ref: ModelRef; fallback: boolean }[] = [
    { ref: agent.model, fallback: false },
    { ref: agent.model, fallback: false },
  ];
  if (agent.fallback) rungs.push({ ref: agent.fallback, fallback: true });

  let last: Failure | undefined;
  /** The agent's model did not resolve (`agent.model_unavailable`): only the fallback is left. */
  let mainUnavailable = false;
  /** A reactive overflow used up this step's fix-ups: only the fallback (a different window) is left. */
  let skipToFallback = false;
  let attempt = 0;
  // hooks fire only for chat runs that have a registry (eval replays omit it, P-18)
  const scope = hookScope(deps.hooks, input);
  /** The attachments whose bytes the last sent request carried (a provider rejection excludes them). */
  let sentMedia: string[] = [];
  for (const rung of rungs) {
    if ((mainUnavailable || skipToFallback) && !rung.fallback) continue;
    if (last && !rung.fallback) {
      const d = retryAfterDecision(last.retryAfterMs, input.deadline);
      if (!d.fits) {
        deps.log.warn("model retry skipped: suggested wait exceeds the limit", {
          conversationId,
          runId,
          step,
          retryAfterMs: last.retryAfterMs,
          limit: d.limit,
          ...(d.remainingMs !== undefined && { remainingMs: d.remainingMs }),
        });
        continue;
      }
    }
    // reactive `model.context_overflow` fix-ups, at most one of each per rung (context compaction
    // spec §4.4): media exclusion, forced compaction, then a progressive trim
    let mediaFixup = false;
    let compactFixup = false;
    let trimFixup = false;
    /** Force a compaction call before this rung's next attempt. */
    let forceCompact = false;
    /** Apply the progressive reactive trim to this rung's next attempt. */
    let trimPending = false;
    /** This attempt is a same-rung overflow fix-up (no same-model retry delay). */
    let sameRung = false;
    for (;;) {
      // a step writes at most MAX_STEP_MODEL_CALLS model_call rows, then stops: never a loop
      if (attempt >= MAX_STEP_MODEL_CALLS) break;
      attempt++;
      if (last) {
        sink({ kind: "step_reset", runId, step });
        streamed.text = "";
        if (!rung.fallback && !sameRung) {
          await abortableSleep(last.retryAfterMs ?? DEFAULT_RETRY_DELAY_MS, signal);
        }
      }
      sameRung = false;
      sentMedia = [];
      /** Whether this attempt applies the reactive trim. */
      const trimForAttempt = trimPending;
      trimPending = false;
      /** When the request went out (model.response fires only for sent requests). */
      let sentAt: number | undefined;
      /** Whether this attempt resolved its model (a failure before it is a resolve failure). */
      let resolved = false;
      try {
        const { provider, info } = await deps.registry.resolve(input.orgId, rung.ref);
        resolved = true;
        if (forceCompact) {
          forceCompact = false;
          // the rung's model, not the agent's: a fallback may have a smaller window (spec §4.4)
          const before = evs;
          evs = await maybeCompact(deps, input, evs, runtime, compaction, tools, {
            force: true,
            ref: rung.ref,
            fallback: rung.fallback,
            transcriptOnly: true,
          });
          if (evs !== before && (await budgetUsedUpAfterCompaction(deps, input, wrapUpReason))) {
            throw new BudgetUsedUp();
          }
        }
        if (tools.list.length > 0 && !info.capabilities.tools) {
          evs = await appendLocal(deps.eventLog, conversationId, evs, {
            type: "reminder",
            runId,
            idemKey: idem.toolsUnsupported(runId, step),
            payload: { step, text: TOOLS_UNSUPPORTED_REMINDER },
          });
        }
        if (turnReminder !== null) {
          evs = await appendLocal(deps.eventLog, conversationId, evs, {
            type: "reminder",
            runId,
            idemKey: idem.reminder(runId, step),
            payload: { step, text: turnReminder },
          });
        }
        const params = attemptParams(agent, info, rung.fallback);
        // the hard fit guard (context compaction spec §4.3): the target is `W - O_p - R_p` (the
        // planning bounds, §4.1), a request over it is trimmed deterministically, and only then is
        // the cap clamped from the input actually sent, keeping the reserve (`clamp(O, 1, W - input
        // - R_p)`). The plan is recorded and replayed byte-for-byte. The last resorts, in order
        // (§4.3 point 5): one forced compaction with this rung's model, the squeezed fit, then
        // `run.context_too_large` before any call.
        const fit = async () => {
          // the permission context boundary of this construction (spec B2): record (or feed) the
          // context, then build from the complete log read once after it; absent, `evs` stays
          const refreshed = await permissionContextBoundary(deps, input, attempt);
          if (refreshed !== undefined) evs = refreshed;
          const limits = mediaLimits(deps);
          await loadMedia(deps, limits, input, evs, info, tools);
          const built = buildRequest(
            limits,
            evs,
            input,
            info,
            params.value,
            runtime,
            tools,
            wrapUp,
            // the rung's own model decides the tier (a fallback may offer none)
            selectCacheTtl(info.cache, longTtl),
          );
          const { request, estimate } = built;
          const fitInput = {
            events: evs,
            request,
            model: info,
            maxOutputTokens: request.maxOutputTokens,
            reserveTokens: compaction.reserveTokens,
            estimate,
          };
          const { target } = planningBounds(
            info.contextWindow,
            request.maxOutputTokens,
            compaction.reserveTokens,
          );
          const planned = trimForAttempt ? planReactiveTrim(fitInput) : planFit(fitInput);
          const reached =
            planned === null || estimateAfterFit(request, estimate, planned) <= target;
          return { ...built, fitInput, target, planned, reached };
        };
        let fitted = await fit();
        // the reactive trim reaches none of its targets (or there is nothing to trim): no retry,
        // the overflow surfaces (spec §4.3 point 6)
        if (trimForAttempt && fitted.planned === null) throw new NoReactiveTrim();
        if (!trimForAttempt && !fitted.reached && !compactFixup) {
          // the strict plan cannot reach the target (a fallback rung with a smaller window, a huge
          // latest turn): compact once with this rung's model (a fallback's window may be smaller,
          // spec §4.4), rebuild and plan again within this attempt. It is the rung's compaction
          // fix-up, so a later context_overflow on this rung goes to the trim.
          compactFixup = true;
          const before = evs;
          evs = await maybeCompact(deps, input, evs, runtime, compaction, tools, {
            force: true,
            ref: rung.ref,
            fallback: rung.fallback,
            transcriptOnly: true,
          });
          if (evs !== before) {
            if (await budgetUsedUpAfterCompaction(deps, input, wrapUpReason)) {
              throw new BudgetUsedUp();
            }
            fitted = await fit();
          }
        }
        const { request, meta, estimate, fitInput } = fitted;
        /** `O`: the configured cap (min of the agent's and the model's), before the clamp. */
        const output = request.maxOutputTokens;
        let target = fitted.target;
        let planned = fitted.planned;
        if (!trimForAttempt && !fitted.reached) {
          // still out of reach: plan against `W - 1 - R_p` (the output takes what is left, the
          // reserve stays); the cap sent is clamped after it like any other
          ({ plan: planned, target } = planSqueezedFit(fitInput));
        }
        let sentEstimate = estimate;
        if (planned !== null) {
          const after = estimateAfterFit(request, estimate, planned);
          // a reactive trim plan reached its target; the ordinary guard stays strict and fails
          // before any provider call
          if (!trimForAttempt && after > target) {
            throw new RunError("run.context_too_large", contextTooLargeText(info, target, after));
          }
          sentEstimate = after;
        }
        // O' = clamp(O, 1, W - inputAfterFit - R_p): recorded as the request's maxOutputTokens
        request.maxOutputTokens = sentOutputCap(
          info.contextWindow,
          output,
          sentEstimate,
          compaction.reserveTokens,
        );
        const sentRequest = planned === null ? request : applyFit(request, planned);
        sentMedia = (meta.media ?? []).flatMap((m) =>
          m.outcome === "bytes" ? [m.attachmentId] : [],
        );
        // Record the request only after policy allowed it, before opening the provider stream.
        let stream: Awaited<ReturnType<typeof prepareModelStream>>;
        try {
          stream = await prepareModelStream(
            provider,
            sentRequest,
            {
              ...rung.ref,
              orgId: input.orgId,
              purpose: input.conversationKind === "eval" ? "eval" : "step",
              budgetSite: { conversationId, runId },
              scope,
              step,
              attempt,
              hooks: deps.modelRequestHooks ?? deps.hooks,
            },
            signal,
            deps.log,
          );
        } catch (err) {
          if (signal.aborted) throw new StepAborted();
          if (!(err instanceof ModelRequestDenied)) throw err;
          const { verdict } = err;
          await recordHookDenial(
            deps,
            {
              orgId: input.orgId,
              conversationId,
              runId,
              ...(input.accountId !== undefined && { accountId: input.accountId }),
              ...(input.agentId !== undefined && { agentId: input.agentId }),
              idemKey: idem.hookDenied(runId, step, attempt),
            },
            "model.request",
            verdict,
            { step, attempt, ...(input.conversationKind === "eval" && { purpose: "eval" }) },
          );
          throw new RunError("run.hook_denied", modelDeniedText(verdict.plugin, verdict.reason));
        }
        // 请求里的工具定义（含目录里的）按指纹存进 tool_specs，与 model_call 同一事务
        // （请求可由日志 + tool_specs 还原）
        const sent = new Set([...meta.tools, ...(meta.catalog ?? [])].map((t) => t.specHash));
        const written = await deps.stepLog.appendWithSpecs(
          conversationId,
          tools.list.filter((x) => sent.has(x.specHash)),
          [
            {
              type: "model_call",
              runId,
              idemKey: idem.modelCall(runId, step, attempt),
              payload: {
                step,
                attempt,
                provider: rung.ref.provider,
                model: rung.ref.model,
                fallback: rung.fallback,
                request: {
                  ...meta,
                  maxOutputTokens: request.maxOutputTokens,
                  ...(params.dropped.length > 0 && { droppedParams: params.dropped }),
                  ...(planned !== null && { fit: planned }),
                  // the request actually sent (post-fit): calibration and the trigger read this value
                  estimatedInputTokens: sentEstimate,
                },
              },
            },
          ],
        );
        await deps.eventLog.notify(conversationId, Math.max(...written.map((e) => e.seq)));
        sentAt = Date.now();
        // this attempt's pending base reads end with its stream (a reset, the end, an abort)
        const baseStop = new AbortController();
        const bases = baseWatcher(deps, input, tools, baseStop.signal, rung.ref);
        let outcome: StreamOutcome;
        try {
          outcome = await consumeModelStream(
            stream,
            sentRequest.model,
            info.streamIdleTimeoutMs ?? runtime.streamIdleMs,
            signal,
            (ev) => {
              if (ev.type === "text_delta") {
                streamed.text += ev.text;
                sink({ kind: "text", runId, step, text: ev.text });
              } else if (ev.type === "thinking_delta") {
                sink({ kind: "thinking", runId, step, text: ev.text });
              } else if (ev.type === "tool_call_start") {
                sink({ kind: "tool_start", runId, step, callId: ev.id, name: ev.name });
                bases?.onStart(ev.id, ev.name);
              } else {
                sink({ kind: "tool_input", runId, step, callId: ev.id, text: ev.input });
                bases?.onInput(ev.id, ev.input);
              }
            },
            deps.log,
          );
        } finally {
          // the attempt's base reads end with it: aborted, then waited for (the abort reaches
          // the lease and provider waits, so this is short), at most WRITE_BASE_SETTLE_MS
          baseStop.abort();
          await bases?.settle();
        }
        // the draft's last write, before the assistant_message is logged
        sink({ kind: "stream_end", runId, step });
        if (scope && deps.hooks) {
          fireObserve(
            deps.hooks,
            "model.response",
            {
              ...scope,
              purpose: "step",
              step,
              attempt,
              provider: rung.ref.provider,
              model: rung.ref.model,
              outcome: "ok",
              content: outcome.content,
              stopReason: outcome.stopReason,
              usage: outcome.usage,
              latencyMs: Date.now() - sentAt,
            },
            signal,
            deps.log,
          );
        }
        return { outcome, ref: rung.ref };
      } catch (err) {
        // a revoked or replaced execution reaches the worker as the identical object, before the
        // abort and any classification (it must never write a stale terminal event)
        if (err instanceof ExecutionRevoked) throw err;
        if (err instanceof StepAborted) throw err;
        if (signal.aborted) throw new StepAborted();
        // the permission context boundary sent nothing: its named run error, no provider fallback
        if (err instanceof PermissionContextBeforeRequestError) throw err.toRunError();
        // a hook denial is final (not retried, not reclassified)
        if (err instanceof RunError) throw err;
        if (err instanceof ModelBudgetRefused)
          throw new RunError(err.code, err.message, err.budgetDetail);
        if (err instanceof BudgetUsedUp) throw err;
        if (err instanceof NoReactiveTrim) {
          // nothing was sent for this attempt: it takes no number, and the overflow that asked for
          // the trim is what the rung ends with (a fallback model, a different window, may remain)
          attempt--;
          if (!rung.fallback && agent.fallback) {
            skipToFallback = true;
            break;
          }
          const f = last as Failure;
          throw new RunError(f.code, f.message);
        }
        const f = classify(err);
        if (scope && deps.hooks && sentAt !== undefined) {
          fireObserve(
            deps.hooks,
            "model.response",
            {
              ...scope,
              purpose: "step",
              step,
              attempt,
              provider: rung.ref.provider,
              model: rung.ref.model,
              outcome: "failed",
              content: [],
              stopReason: null,
              usage: null,
              latencyMs: Date.now() - sentAt,
              errorCode: f.code,
            },
            signal,
            deps.log,
          );
        }
        deps.log.warn("model call attempt failed", {
          conversationId,
          runId,
          step,
          attempt,
          code: f.code,
          retryable: f.retryable,
          error: f.message,
        });
        // Only resolution failures can skip to the fallback here. If the provider was paused
        // after resolution, the invocation guard refuses the selected attempt without a fallback.
        if (
          !resolved &&
          !rung.fallback &&
          agent.fallback &&
          err instanceof ApiError &&
          !(err instanceof ProviderListError) &&
          err.code === "agent.model_unavailable"
        ) {
          mainUnavailable = true;
          last = f;
          break;
        }
        if (f.code === "model.context_overflow") {
          // reactive fix-ups, one of each per rung (context compaction spec §4.4). Each retries this
          // rung in the same step, so it consumes one attempt.
          if (sentMedia.length > 0 && !mediaFixup) {
            mediaFixup = true;
            // record the rejection and merge it in: the retry rebuilds from the log and the bytes
            // become "rejected" placeholders. A failed write cannot change the log, so retrying
            // the same bytes would overflow again: skip the media retry and fall through to the
            // forced compaction instead.
            let recorded = false;
            try {
              evs = await mergeWritten(
                deps.eventLog,
                conversationId,
                evs,
                await excludeMedia(deps, input, attempt, sentMedia),
              );
              recorded = true;
            } catch (e) {
              deps.log.warn("cannot record media_excluded", {
                conversationId,
                runId,
                step,
                err: e,
              });
            }
            if (recorded) {
              last = f;
              sameRung = true;
              continue;
            }
          }
          if (!compactFixup) {
            compactFixup = true;
            forceCompact = true;
            last = f;
            sameRung = true;
            continue;
          }
          if (!trimFixup) {
            trimFixup = true;
            trimPending = true;
            last = f;
            sameRung = true;
            continue;
          }
          // exhausted: a fallback model (a different window) is the only rung worth trying
          if (!rung.fallback && agent.fallback) {
            skipToFallback = true;
            last = f;
            break;
          }
          throw new RunError(f.code, f.message);
        }
        if (!f.retryable) {
          if (REJECTS_MEDIA.has(f.code) && sentMedia.length > 0) {
            // recording the failure must not hide the original code: log only, and fail the run
            // with the original error as before
            try {
              await excludeMedia(deps, input, attempt, sentMedia);
            } catch (e) {
              deps.log.warn("cannot record media_excluded", {
                conversationId,
                runId,
                step,
                err: e,
              });
            }
          }
          throw new RunError(f.code, f.message);
        }
        last = f;
        break;
      }
    }
  }
  const f = last as Failure;
  throw new RunError(f.code, f.message);
}

/** 不可重试、且可能由请求里的媒体引起的失败：带了媒体字节时写 `media_excluded`（Ruling M8）。 */
const REJECTS_MEDIA = new Set(["model.invalid_request"]);

/**
 * 供应商拒收了带媒体的请求：把这些附件记进 `media_excluded`（每条最多 {@link MEDIA_EXCLUDED_MAX_IDS} 个），
 * 之后的请求一律换成占位，会话不会因同一个附件永久卡住（可由日志推出）。
 *
 * The reactive path merges the returned events into the step's local list and retries in the same
 * step (context compaction spec §4.4); the non-retryable path lets the run fail as before.
 */
async function excludeMedia(
  deps: ModelStepDeps,
  input: ModelStepInput,
  attempt: number,
  ids: readonly string[],
): Promise<ConversationEvent[]> {
  const { conversationId, runId, step } = input;
  const events: AppendEvent[] = [];
  for (let i = 0; i < ids.length; i += MEDIA_EXCLUDED_MAX_IDS) {
    events.push({
      type: "media_excluded",
      runId,
      idemKey: idem.mediaExcluded(runId, step, attempt, i / MEDIA_EXCLUDED_MAX_IDS),
      payload: {
        attachmentIds: ids.slice(i, i + MEDIA_EXCLUDED_MAX_IDS),
        reason: "provider_rejected",
      },
    });
  }
  deps.log.warn("model provider rejected a request with media; excluding the attachments", {
    conversationId,
    runId,
    step,
    attachmentIds: ids,
  });
  return deps.eventLog.append(conversationId, events);
}

function classify(err: unknown): Failure {
  if (isModelError(err)) {
    return {
      retryable: isRetryableKind(err.kind),
      code: `model.${err.kind}`,
      message: err.message,
      retryAfterMs: err.retryAfterMs,
    };
  }
  if (err instanceof MediaUnavailableError) {
    return {
      retryable: true,
      code: "run.storage_unavailable",
      message: err.message,
      retryAfterMs: undefined,
    };
  }
  // 供应商插件在调用途中被撤销 / 升级 / 重新加载（排空时限到了，或调用落在正在撤销的实例上）：同模型重试会实时
  // 向注册表取到新实例（I2）；插件真的停用了时重试解析失败，按 model_unavailable 结束
  if (
    err instanceof ExtensionUnloadedError ||
    (err instanceof Error && err.cause instanceof ExtensionUnloadedError)
  ) {
    return {
      retryable: true,
      code: "run.provider_unavailable",
      message: err.message,
      retryAfterMs: undefined,
    };
  }
  if (err instanceof ProviderListError) {
    return {
      retryable: true,
      code: "run.provider_unavailable",
      message: err.message,
      retryAfterMs: undefined,
    };
  }
  if (err instanceof ApiError && err.code === "agent.model_unavailable") {
    return {
      retryable: false,
      code: "run.model_unavailable",
      message: err.message,
      retryAfterMs: undefined,
    };
  }
  return {
    retryable: false,
    code: "run.provider_error",
    message: err instanceof Error ? err.message : String(err),
    retryAfterMs: undefined,
  };
}

/**
 * The `Write` base watcher of one stream attempt (streaming tool input spec §4.1), or none: only a
 * chat or sub-agent run with a reader gets one (an eval replay never reads a device). Its reads
 * stop when `stop` fires or the run aborts; a base found in time goes out as `tool_base`.
 */
function baseWatcher(
  deps: Pick<ModelStepDeps, "writeBase" | "writeBaseSettleMs" | "log">,
  input: Pick<
    ModelStepInput,
    "conversationId" | "runId" | "step" | "signal" | "sink" | "conversationKind"
  >,
  tools: Pick<StepTools, "list">,
  stop: AbortSignal,
  model: { provider: string; model: string },
): ReturnType<typeof writeBaseWatcher> | undefined {
  const reader = deps.writeBase;
  const kind = input.conversationKind;
  if (reader === undefined || (kind !== "chat" && kind !== "subagent")) return undefined;
  const { conversationId, runId, step, sink } = input;
  // abort-any(short): roots are the run's signals and a per-attempt stop controller
  return writeBaseWatcher({
    reader,
    // the resolved tools carry their source (`ResolvedTool`): only the builtin Write reads
    inputViewOf: (name) => writeBaseViewOf(tools.list, name),
    emit: (callId, base) =>
      sink({
        kind: "tool_base",
        runId,
        step,
        callId,
        text: base.text,
        sha256: base.sha256,
        ...(base.guess !== undefined && { guess: base.guess }),
      }),
    verdict: (callId, confirmed) =>
      sink({ kind: "tool_base_verdict", runId, step, callId, confirmed }),
    conversationId,
    model: { provider: model.provider, model: model.model },
    signal: AbortSignal.any([input.signal, stop]),
    log: deps.log,
    ...(deps.writeBaseSettleMs !== undefined && { settleMs: deps.writeBaseSettleMs }),
  });
}

/** 可被中止的等待（本进程发起的模型调用自己的计时器，结束即清除）；中止 → StepAborted。 */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new StepAborted());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new StepAborted());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Characters one streamed delta carries, for the idle and size accounting of a stream. */
export function deltaChars(ev: Exclude<ModelStreamEvent, { type: "message_complete" }>): number {
  switch (ev.type) {
    case "text_delta":
    case "thinking_delta":
      return ev.text.length;
    case "tool_call_delta":
      return ev.input.length;
    case "tool_call_start":
      return 0;
  }
}

/**
 * The provider's usage as the kernel records it: a `cacheWriteByTtl` that fails
 * `validateCacheWriteByTtl` is dropped with a warn (the rest of the usage stays), so the `usage`
 * event's schema never rejects a call the model already answered.
 */
export function trustedUsage(
  usage: ModelUsage,
  model: string,
  log?: Pick<Logger, "warn">,
): ModelUsage {
  if (usage.cacheWriteByTtl === undefined) return usage;
  const problem = validateCacheWriteByTtl(usage);
  if (problem === null) return usage;
  log?.warn("invalid cacheWriteByTtl from the provider; dropped", { model, problem });
  const { cacheWriteByTtl: _dropped, ...rest } = usage;
  return rest;
}

/**
 * 消费一次模型流，带空闲看门狗：两次事件之间超过 `idleMs` → 本地中止并按 `ModelError("timeout")` 抛出。
 * 外部 `signal` 触发 → `StepAborted`。每次 `next()` 都与停止信号竞速，供应商不响应 signal 也不会卡住。
 * 运行时与评测单步回放（`evals/step-replay.ts`）、评委共用。
 * The usage goes through {@link trustedUsage}, so a malformed `cacheWriteByTtl` never fails a call
 * after the model replied.
 */
export async function consumeModelStream(
  stream: (signal: AbortSignal) => AsyncIterable<ModelStreamEvent>,
  model: string,
  idleMs: number,
  signal: AbortSignal,
  onDelta: (ev: Exclude<ModelStreamEvent, { type: "message_complete" }>) => void,
  /** Where a dropped `cacheWriteByTtl` is reported. */
  log?: Pick<Logger, "warn">,
): Promise<StreamOutcome> {
  if (signal.aborted) throw new StepAborted();
  const local = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(new StepAborted());
  });
  stopped.catch(() => {});
  const halt = () => {
    if (local.signal.aborted) return;
    local.abort();
    stop();
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      halt();
    }, idleMs);
  };
  signal.addEventListener("abort", halt, { once: true });

  let it: AsyncIterator<ModelStreamEvent> | undefined;
  try {
    arm();
    it = stream(local.signal)[Symbol.asyncIterator]();
    for (;;) {
      const next = it.next();
      next.catch(() => {});
      const r = await Promise.race([next, stopped]);
      if (r.done) break;
      arm();
      const ev = r.value;
      if (ev.type === "message_complete") {
        return {
          content: ev.content,
          stopReason: ev.stopReason,
          usage: trustedUsage(ev.usage, model, log),
        };
      }
      onDelta(ev);
    }
    throw new ModelError("server", "Model stream ended without message_complete");
  } catch (err) {
    if (signal.aborted) throw new StepAborted();
    if (timedOut) {
      throw new ModelError("timeout", `Model stream idle for more than ${idleMs}ms`, {
        cause: err,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", halt);
    // 提前结束（完成、出错、超时、中止）都通知生成器收尾；不等待，避免卡在不响应的供应商上。
    it?.return?.()?.catch(() => {});
  }
}
