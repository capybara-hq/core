import {
  type ModelInfo,
  type ModelRequest,
  type ParamValue,
  sanitizeParams,
} from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../../agents/definition.js";
import type { ConversationEvent } from "../../conversations/events.js";
import { hasInvocation, skillLoadOffered } from "../../skills/catalog.js";
import {
  type BuildModelRequestInput,
  buildModelRequest,
  type MediaBytes,
  type MediaInfo,
  type ModelCallMeta,
  mediaRefs,
  planMedia,
  type RequestTool,
} from "../context/build.js";
import { applyFit, type FitPlan } from "../context/fit.js";
import { guardToolPairs } from "../context/pairing.js";
import { hasProjectSkills } from "../context/project-root.js";
import { estimateTokens } from "../context/tokens.js";
import { MediaCache } from "../media-cache.js";
import {
  MediaUnavailableError,
  type ModelStepDeps,
  type ModelStepInput,
  type ResolvedAgentTools,
  type Runtime,
  type StepTools,
} from "./types.js";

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
 * Model parameters for an attempt: `agent.modelParams` for the primary model or
 * `agent.fallbackParams` for the fallback, sanitized leniently against the model's parameter
 * declarations (dropping undeclared or invalid values and filling defaults; see `sanitizeParams`).
 * Older saved definitions without these fields default to empty objects.
 */
export function attemptParams(
  agent: AgentDefinition,
  info: ModelInfo,
  fallback: boolean,
): { value: Record<string, ParamValue>; dropped: string[] } {
  const saved = (fallback ? agent.fallbackParams : agent.modelParams) ?? {};
  return sanitizeParams(info.parameters, saved);
}

/** Input to {@link assembleModelRequest}. */
export interface AssembleModelRequestInput extends Omit<BuildModelRequestInput, "tools"> {
  /** Resolved tools for this step; omitted when the model does not support tools (`capabilities.tools` is false). */
  tools: readonly RequestTool[];
  /** Default output cap when `maxOutputTokens` is not set in params (runtime uses `runtime.maxOutputTokens`). */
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
 * Pure assembly of the model request: `buildModelRequest` (injecting `params` and step tools,
 * omitting tools when the model does not support them, and setting `toolChoice: "none"` for wrap-up
 * calls) -> `guardToolPairs` -> the recorded `fit` plan (when given). Output cap is
 * `min(model cap, knob)` when `params.maxOutputTokens` is set, else `min(model cap,
 * defaultMaxOutputTokens)`; a baseline replay with `recordedMaxOutputTokens` keeps the recorded
 * cap verbatim. Shared by the runtime (`runModelStep`) and log reconstruction
 * (`evals/reconstruct.ts`) so they never drift.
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
export interface MediaLimits {
  /** `attachments.requestMediaBytes`. */
  budgetBytes: number;
  /** `attachments.readImagesPerRequest`. */
  readImagesPerRequest: number;
}

export function mediaLimits(deps: Pick<ModelStepDeps, "config">): MediaLimits {
  const { requestMediaBytes, readImagesPerRequest } = deps.config.get().attachments;
  return { budgetBytes: requestMediaBytes, readImagesPerRequest };
}

/**
 * Builds the step's model request ({@link assembleModelRequest}) and estimates its input tokens.
 *
 * Caller invariant: never call between logging a `tool_call` and logging its `tool_result`, or the
 * pairing guard would synthesize an unknown result for the in-flight call. The run loop advances
 * to the next step only after tool results are persisted.
 */
export function buildRequest(
  limits: MediaLimits,
  events: ConversationEvent[],
  input: ModelStepInput,
  info: ModelInfo,
  params: Record<string, ParamValue>,
  runtime: Runtime,
  tools: StepTools,
  wrapUp: boolean,
  /** The prompt cache lifetime to ask for (`selectCacheTtl`); absent asks for none. */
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
 * Fetches attachments needed for this build (only those the model supports; unsupported images or
 * PDFs render as placeholders without fetching rows or bytes): queries row metadata first, plans
 * kept attachments with {@link planMedia} (using declared size, pages, and the log), then fetches
 * only the kept bytes (`text/*` capped to leading bytes) into `tools.media`. Checks the per-run
 * cache (keyed with etag) before fetching. Confirmed-missing attachments cache as null; transient
 * failures throw {@link MediaUnavailableError} without caching so the next attempt retries.
 */
export async function loadMedia(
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

/** Estimated input tokens of a plain text (a user message's only content). */
export function textTokens(text: string): number {
  return estimateTokens([{ role: "user", content: [{ type: "text", text }] }], []);
}
