/**
 * The vendor-neutral model contract; native protocols stay inside each vendor plugin.
 * The contract is `model-provider@2` (`ModelProvider` / `ModelInfo` / `ModelRequest`, parameters
 * declared by the plugin per model, see `model-params.ts`).
 */
import type { ModelCallPurpose } from "../hooks.js";
import type { ModelParameter, ParamValue } from "../model-params.js";
import type { LocalizedName } from "../plugin-package.js";
import type { ArkDiscovery } from "../vendor-region.js";
import type { ContentBlock, ImageMediaType } from "./media.js";

/**
 * What a model does. Absent on a `ModelInfo` means `chat`. Callable kinds: `chat` (`stream`),
 * `embedding` (`embed`) and `image_generation` (`generateImage`); the others are list-only.
 */
export type ModelKind =
  | "chat"
  | "embedding"
  | "rerank"
  | "image_generation"
  | "video_generation"
  | "speech_to_text"
  | "text_to_speech";

/** Embedding facts of a model whose `kind` is `embedding`. */
export interface ModelEmbeddingInfo {
  /** The output dimensions the model can produce (a single entry when not adjustable). */
  dimensions: number[];
  defaultDimensions: number;
  /** Most tokens one input may hold. */
  maxInputTokens: number;
  /** Most inputs one `embed` call may carry. */
  maxBatch: number;
}

/** An output size of an image generation model, in pixels. */
export interface ImageSize {
  width: number;
  height: number;
}

/** The aspect ratios a caller may ask for instead of an exact size. */
export const IMAGE_ASPECT_RATIOS = ["1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16"] as const;
export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];

/** Image generation facts of a model whose `kind` is `image_generation`. */
export interface ModelImageGenerationInfo {
  /** The output sizes the model offers. */
  sizes: ImageSize[];
  /** One of `sizes`, used when the caller asks for none. */
  defaultSize: ImageSize;
  /** Most images one `generateImage` call may produce. */
  maxImages: number;
  /** Most reference images one call may carry (0 = text to image only). */
  maxReferenceImages: number;
  /** The media types the model returns. */
  outputMediaTypes: ImageMediaType[];
}

/**
 * explicit: the plugin places breakpoints and the lifetime is known; implicit: the service caches
 * on its own (best-effort unless it declares a lifetime floor); none: no caching.
 */
export type ModelCacheMechanism = "explicit" | "implicit" | "none";

/** How a model's prompt cache behaves. Absent or `mechanism: "none"` = no caching. */
export interface ModelCacheInfo {
  /** See {@link ModelCacheMechanism}. */
  mechanism: ModelCacheMechanism;
  /**
   * Lifetimes a request can choose, in seconds ([300, 3600] Anthropic / Qwen4, [1800, 43200]
   * OpenAI 5.6+, [300] Bailian); empty when the service decides alone. Ascending and unique.
   */
  ttlOptions: number[];
  /**
   * The lifetime a request that names none gets (OpenAI 5.6+: 1800). Required, and one of
   * `ttlOptions`, when `ttlOptions` is non-empty.
   */
  defaultTtl?: number;
  /** OpenAI: the lifetime is a floor, entries may live longer; Anthropic / Bailian: exact. */
  ttlIsMinimum: boolean;
  /**
   * True only if a hit restarts the lifetime of every tier the kernel may select. The kernel
   * selects only `defaultTtl` or the smallest option of at least 1800 s, so OpenAI GPT-5.6+
   * declares true (its 30m tier refreshes on a hit; its 12h tier does not, and the kernel never
   * selects 43200). Anthropic and Bailian declare true. When unconfirmed, declare false.
   */
  refreshOnHit: boolean;
  /** When the lifetime starts counting; Anthropic: the request's start. */
  ttlClock: "request_start" | "unknown";
  /** Below this many prompt tokens nothing is cached. */
  minTokens?: number;
  /** A hit on an unchanged prefix within the lifetime is expected, not best-effort. */
  guaranteed: boolean;
}

export interface ModelInfo {
  id: string;
  displayName: string;
  /** Defaults to `chat`. Chat-only fields below stay required for every kind. */
  kind?: ModelKind;
  /** Who made the model (display only). */
  publisher?: string;
  /** Display only. */
  description?: LocalizedName | string;
  /** ISO date after which the model is retired (display only). */
  retiresAt?: string;
  /** Set when `kind` is `embedding`. */
  embedding?: ModelEmbeddingInfo;
  /** Set when `kind` is `image_generation`. */
  imageGeneration?: ModelImageGenerationInfo;
  /** Both token limits are positive integers for chat. For any non-chat kind, 0 means not applicable. */
  contextWindow: number;
  maxOutputTokens: number;
  capabilities: {
    tools: boolean;
    vision: boolean;
    reasoning: boolean;
    midConversationSystem: boolean;
    /**
     * Whether `document` blocks are accepted (default false). Images are governed by `vision`. When
     * the model does not support them the kernel replaces media blocks with English text
     * placeholders
     * (e.g. `[Attached image "<name>" — this model cannot view images. If Read is available to you, Read with file_id <id> sends it to the organization's vision model, if one is set.]`; `text/*` documents are
     * inlined as truncated text instead),
     * and never sends the bytes to it.
     */
    documents?: boolean;
  };
  /**
   * Stream idle watchdog threshold; reasoning models should use a longer one. When unset the kernel
   * uses the config default.
   */
  streamIdleTimeoutMs?: number;
  /** The model's prompt cache (must pass `validateModelCache`). Absent = mechanism `none`. */
  cache?: ModelCacheInfo;
  /**
   * The parameters this model supports (may be an empty array; must pass
   * `assertValidDeclarations`). Effort is the standard `effort` knob declared here.
   */
  parameters: ModelParameter[];
}

export type ModelMessage =
  | { role: "user"; content: ContentBlock[] }
  | { role: "assistant"; content: ContentBlock[] }
  /**
   * A mid-conversation system reminder; when the model does not support it the plugin turns it into
   * a user text block (starting with "[system] ").
   */
  | { role: "system"; content: string };

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ModelRequest {
  model: string;
  /**
   * Stable content first; after a block with cache true a cache breakpoint is placed (implemented
   * by the plugin per the native protocol).
   */
  system: { text: string; cache: boolean }[];
  messages: ModelMessage[];
  tools: ToolDefinition[];
  /**
   * `@2`: whether the model may call tools. `"none"` = this call may only reply with text and must
   * not call tools (`tools` is still sent as usual: when the history has tool calls
   * some vendors require the request to declare tools, and it keeps the cache prefix stable);
   * omitted or `"auto"` = the model decides.
   * The plugin maps it to the native field (e.g. Anthropic `tool_choice: {type: "none"}`); when
   * `tools` is empty the plugin does not send the field.
   */
  toolChoice?: "auto" | "none";
  maxOutputTokens: number;
  /**
   * The parameters of this call (already processed against the model's `parameters`), mapped to the
   * native request by the plugin.
   */
  params: Record<string, ParamValue>;
  /**
   * What this call is for, when the kernel says so: `"compaction"` for a conversation summary call,
   * `"loop_check"` for a loop classifier or `"suggestion"` for a prompt suggestion call. Absent on ordinary step calls. Informational (a
   * scripted test model keys on it); real providers ignore it and must not forward it to a vendor
   * API.
   */
  purpose?: ModelCallPurpose;
  /**
   * The prompt cache lifetime to ask for: seconds, one of the model's `ttlOptions` (the kernel
   * only ever sends one of them); a plugin of a model without options ignores it; the plugin maps
   * it to the vendor's field. Absent = the model's default.
   */
  cacheTtl?: number;
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "other";

/**
 * Token usage of one call. The three kinds of input do not overlap: the total input of this request
 * =
 * `inputTokens + cacheReadTokens + cacheWriteTokens` (the kernel uses it to correct context
 * estimates and to decide when to compact).
 * If the vendor API's input count already includes cache-hit / cache-write tokens (e.g. OpenAI's
 * `prompt_tokens`), the plugin must subtract them first.
 */
export interface ModelUsage {
  /**
   * Input tokens that neither hit the cache nor were written to it (only the uncached part, not the
   * total input).
   */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens read from the prompt cache. */
  cacheReadTokens: number;
  /** Input tokens written to the prompt cache in this call. */
  cacheWriteTokens: number;
  /** Images produced (image generation calls). */
  outputImages?: number;
  /**
   * Cache writes per lifetime tier: optional; sums to `cacheWriteTokens`; from the vendor's
   * per-tier write counts.
   */
  cacheWriteByTtl?: CacheWriteByTtl[];
}

/** Input tokens written to the prompt cache with one lifetime (`ttl`, seconds). */
export interface CacheWriteByTtl {
  ttl: number;
  tokens: number;
}

/**
 * One event of a model stream. Tool call events are display only: a provider MAY emit
 * `tool_call_start` when a tool call begins and `tool_call_delta` with raw input JSON fragments
 * (`input` is the next piece of the call's argument JSON text) for the same `id`. A `tool_call_start`
 * precedes the deltas of its `id`; calls may interleave with each other and with text and thinking.
 * The parsed concatenation of an id's deltas must equal the input of that call in
 * `message_complete`; the final `message_complete` is the only source of truth, and nothing
 * streamed ever executes. Emitting no tool call events stays valid.
 */
export type ModelStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; id: string; input: string }
  | {
      type: "message_complete";
      content: ContentBlock[];
      stopReason: StopReason;
      usage: ModelUsage;
    };

/**
 * The effective config for the caller's org, or platform config for deployment discovery.
 * For org calls, use this config with its org overrides instead of ctx.config.
 * A standalone conformance run may omit both orgId and config.
 */
export interface ModelCallOptions {
  /** Available only during a reviewed Ark listing or deployment check. */
  readonly arkDiscovery?: ArkDiscovery;
  orgId?: string;
  config?: unknown;
  /** Cancellation for catalog discovery. Streaming, embedding and image calls require it. */
  signal?: AbortSignal;
  /**
   * Present in isolation. Config contains only public fields. Each flag names a secret field
   * and reports whether it has a value for this invocation (only the selected key for a
   * model-endpoint placement). Use ctx.secrets.configReference for each authenticated fetch.
   */
  credentialPresent?: Readonly<Record<string, boolean>>;
}

export interface EmbedRequest {
  model: string;
  input: string[];
  /** One of the model's `embedding.dimensions`; the model's default when absent. */
  dimensions?: number;
  inputType?: "query" | "document";
}

export interface EmbedResult {
  /** One vector per input, in input order. */
  vectors: number[][];
  usage: { inputTokens: number };
}

export interface ImageGenerateRequest {
  model: string;
  prompt: string;
  /** One of the model's `imageGeneration.sizes`. */
  size: ImageSize;
  /** Images to produce, 1 to `imageGeneration.maxImages`. */
  n: number;
  /** Base64 reference images, at most `imageGeneration.maxReferenceImages`. */
  referenceImages?: { mediaType: ImageMediaType; data: string }[];
  params: Record<string, ParamValue>;
}

export interface ImageGenerateResult {
  /** Exactly `req.n` images, base64 encoded. */
  images: { mediaType: ImageMediaType; data: string }[];
  /** The prompt as the vendor rewrote it, when it did. */
  revisedPrompt?: string;
  usage: ModelUsage;
}

/** The `model-provider@2` implementation. */
export interface ModelProvider {
  /**
   * Every model's `parameters` must pass `assertValidDeclarations`, otherwise the kernel does not
   * use this vendor.
   */
  listModels(opts?: ModelCallOptions): Promise<ModelInfo[]>;
  /** The event sequence must end with exactly one message_complete; throw ModelError on error. */
  stream(
    req: ModelRequest,
    opts: { signal: AbortSignal } & ModelCallOptions,
  ): AsyncIterable<ModelStreamEvent>;
  /** Present only on a provider that lists `embedding` models. */
  embed?(req: EmbedRequest, opts: { signal: AbortSignal } & ModelCallOptions): Promise<EmbedResult>;
  /**
   * Present only on a provider that lists `image_generation` models. Throws `ModelError` of kind
   * `refusal` when the vendor declines the prompt.
   */
  generateImage?(
    req: ImageGenerateRequest,
    opts: { signal: AbortSignal } & ModelCallOptions,
  ): Promise<ImageGenerateResult>;
}

/** The model provider extension point (the only version since `@1` was removed before 0.1.0). */
export const MODEL_PROVIDER_EXTENSION_POINT_V2 = "model-provider@2";
