import {
  type EmbedRequest,
  type EmbedResult,
  IMAGE_MEDIA_TYPES,
  type ImageGenerateRequest,
  type ImageGenerateResult,
  MEDIA_LIMITS,
  type ModelEmbeddingInfo,
  type ModelImageGenerationInfo,
  type ModelInfo,
  validateEmbedResult,
  validateImageGenerateResult,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { ApiError } from "../../../errors.js";
import { recordEncoder, type StreamConsumer, type StreamWriter } from "../rpc-stream.js";
import { CODEC_CONTROL_BYTES, checkControlReply } from "./framing.js";
import { checkModelCancellation } from "./model-cancellation.js";
import type { ModelDiagnostic } from "./model-diagnostic.js";
import { failure, modelError, modelFailure, modelUsage, transportFailure } from "./model-events.js";

export type ModelResultCall =
  | { method: "listModels" }
  | { method: "embed"; request: EmbedRequest; info: ModelEmbeddingInfo }
  | { method: "generateImage"; request: ImageGenerateRequest; info: ModelImageGenerationInfo };
type Result = ModelInfo[] | EmbedResult | ImageGenerateResult;
const count = z.number().int().nonnegative();
const complete = z.strictObject({ type: z.literal("complete"), count });
const embeddingUsage = z.strictObject({ inputTokens: count });
const embeddingEnd = complete.extend({ usage: embeddingUsage });
const imageEnd = complete.extend({ usage: modelUsage, revisedPrompt: z.string().optional() });
const image = z.strictObject({ mediaType: z.enum(IMAGE_MEDIA_TYPES), data: z.string() });
const page = z.strictObject({ type: z.literal("item"), index: count, value: z.unknown() });
const vector = z.array(z.number());
// Common fields used before the registry applies its per-kind declaration and cache rules.
const listingFields = z.strictObject({
  id: z.string().min(1),
  displayName: z.string().min(1),
  kind: z.string().optional(),
  publisher: z.string().optional(),
  description: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  retiresAt: z.string().optional(),
  contextWindow: count,
  maxOutputTokens: count,
  capabilities: z.strictObject({
    tools: z.boolean(),
    vision: z.boolean(),
    reasoning: z.boolean(),
    midConversationSystem: z.boolean(),
    documents: z.boolean().optional(),
  }),
  streamIdleTimeoutMs: count.positive().max(2147483647).optional(),
  parameters: z.unknown().optional(),
  embedding: z.unknown().optional(),
  imageGeneration: z.unknown().optional(),
  cache: z.unknown().optional(),
});
// Only chat parameters are validated per entry by ProviderRegistry.
const listing = listingFields.refine((m) =>
  m.kind === undefined || m.kind === "chat"
    ? m.contextWindow > 0 && m.maxOutputTokens > 0
    : Array.isArray(m.parameters),
);
const itemLimit = 16 * 1024 * 1024;
const maxBytes = 40 * 1024 * 1024;

export function validBase64(data: string, limit: number) {
  if (!data.length || data.length % 4 !== 0 || data.length > 4 * Math.ceil(limit / 3)) return false;
  const bytes = Buffer.from(data, "base64");
  return bytes.length <= limit && bytes.toString("base64") === data;
}

function invalid(): never {
  throw modelError("server");
}

function bounds(call: ModelResultCall) {
  if (call.method === "listModels")
    return { maxRecordBytes: 256 * 1024, maxBytes: itemLimit, maxEvents: 16_385 };
  if (call.method === "embed") {
    const { request, info } = call;
    const dimensions = request.dimensions ?? info.defaultDimensions;
    if (
      !request.input.length ||
      request.input.length > info.maxBatch ||
      !info.dimensions.includes(dimensions)
    )
      throw modelError("invalid_request");
    return {
      maxRecordBytes: Math.min(itemLimit, 256 + dimensions * 32),
      maxBytes,
      maxEvents: request.input.length + 1,
    };
  }
  const references = call.request.referenceImages ?? [];
  if (
    references.length > call.info.maxReferenceImages ||
    references.some(
      (item) =>
        !IMAGE_MEDIA_TYPES.includes(item.mediaType) ||
        !validBase64(item.data, MEDIA_LIMITS.imageBytes),
    )
  )
    throw modelError("invalid_request");
  if (
    !Number.isSafeInteger(call.request.n) ||
    call.request.n < 1 ||
    call.request.n > call.info.maxImages ||
    !call.info.sizes.some(
      ({ width, height }) =>
        width === call.request.size.width && height === call.request.size.height,
    )
  )
    throw modelError("invalid_request");
  return { maxRecordBytes: itemLimit, maxBytes, maxEvents: call.request.n + 1 };
}

/** The provider is called once. Pages are provisional until the final count and RPC reply agree. */
export async function writeModelResult(
  call: ModelResultCall,
  run: () => Promise<Result>,
  writer: StreamWriter,
) {
  const encode = recordEncoder(bounds(call));
  let result: Result;
  try {
    result = await run();
  } catch (error) {
    await writer.append(encode(modelFailure(error)));
    return;
  }
  let items: unknown;
  if (call.method === "listModels") {
    if (!Array.isArray(result)) invalid();
    items = result;
  } else {
    if (Array.isArray(result)) invalid();
    if (call.method === "embed") {
      if (!("vectors" in result)) invalid();
      items = result.vectors;
    } else {
      if (!("images" in result)) invalid();
      items = result.images;
    }
  }
  if (!Array.isArray(items)) invalid();
  for (const [index, value] of items.entries())
    await writer.append(encode({ type: "item", index, value }));
  await writer.append(
    encode({
      type: "complete",
      count: items.length,
      ...(!Array.isArray(result) && { usage: result.usage }),
      ...(!Array.isArray(result) &&
        "revisedPrompt" in result && { revisedPrompt: result.revisedPrompt }),
    }),
  );
}

function readItem(call: ModelResultCall, value: unknown) {
  switch (call.method) {
    case "listModels": {
      // The registry still owns declaration validation and per-entry warnings.
      return listing.parse(value);
    }
    case "embed": {
      const row = vector.parse(value);
      if (row.length !== (call.request.dimensions ?? call.info.defaultDimensions)) invalid();
      return row;
    }
    case "generateImage": {
      const row = image.parse(value);
      if (
        !validBase64(row.data, MEDIA_LIMITS.imageBytes) ||
        !call.info.outputMediaTypes.includes(row.mediaType)
      )
        invalid();
      return row;
    }
  }
}

type EmbeddingCall = Extract<ModelResultCall, { method: "embed" }>;
const inline = z.strictObject({
  type: z.literal("embedding"),
  vectors: z.array(vector),
  usage: embeddingUsage,
});

/** Catalog length and generated image sizes are unknown. Only small vectors fit a proven Control bound. */
export function inlineEmbedding(call: ModelResultCall, remainingMs: number): call is EmbeddingCall {
  const limit = bounds(call);
  return (
    call.method === "embed" &&
    remainingMs > 0 &&
    remainingMs <= 60_000 &&
    limit.maxRecordBytes * call.request.input.length + 1024 <= CODEC_CONTROL_BYTES
  );
}

function checkedEmbedding(call: EmbeddingCall, reply: EmbedResult) {
  if (
    reply.usage.inputTokens > call.info.maxInputTokens * call.request.input.length ||
    validateEmbedResult(call.request, call.info, reply)
  )
    invalid();
  return reply;
}

export async function writeInlineEmbedding(run: () => Promise<EmbedResult>) {
  try {
    const result = await run();
    return checkControlReply(
      inline.parse({ type: "embedding", vectors: result.vectors, usage: result.usage }),
    );
  } catch (error) {
    return modelFailure(error);
  }
}

export async function readInlineEmbedding(
  call: EmbeddingCall,
  parent: AbortSignal,
  dispatch: (signal: AbortSignal) => Promise<unknown>,
  diagnostic?: ModelDiagnostic,
) {
  checkModelCancellation(parent);
  try {
    if (!inlineEmbedding(call, 60_000)) throw modelError("invalid_request");
    const result = await dispatch(parent);
    checkModelCancellation(parent);
    const error = failure.safeParse(result);
    if (error.success) {
      if (diagnostic) diagnostic.stage = "child_exception";
      throw modelError(error.data.kind, error.data.retryAfterMs);
    }
    if (diagnostic) diagnostic.stage = "decode";
    const { vectors, usage } = inline.parse(result);
    const checked = checkedEmbedding(call, { vectors, usage });
    if (diagnostic) diagnostic.stage = undefined;
    return checked;
  } catch (error) {
    checkModelCancellation(parent);
    if (error instanceof ApiError) throw error;
    throw transportFailure(error);
  }
}

export async function readModelResult(
  call: ModelResultCall,
  parent: AbortSignal,
  dispatch: (consumer: StreamConsumer, signal: AbortSignal) => Promise<unknown>,
  diagnostic?: ModelDiagnostic,
): Promise<Result> {
  const items: unknown[] = [];
  let index = 0;
  let candidate: unknown;
  let incomplete = false;
  checkModelCancellation(parent);
  try {
    const result = await dispatch(
      {
        ...bounds(call),
        incomplete() {
          incomplete = true;
        },
        decode(raw) {
          if (diagnostic) diagnostic.stage = "decode";
          const row = page.safeParse(raw);
          if (row.success) {
            if (row.data.index !== index++) invalid();
            const value = readItem(call, row.data.value);
            if (diagnostic) diagnostic.stage = undefined;
            return { terminal: false, value };
          }
          const error = failure.safeParse(raw);
          if (error.success) {
            if (index !== 0) invalid();
            candidate = error.data;
          } else {
            let schema: typeof complete | typeof embeddingEnd | typeof imageEnd;
            if (call.method === "listModels") schema = complete;
            else if (call.method === "embed") schema = embeddingEnd;
            else schema = imageEnd;
            const end = schema.parse(raw);
            if (end.count !== index) invalid();
            candidate = end;
          }
          if (diagnostic) diagnostic.stage = undefined;
          return { terminal: true, value: candidate };
        },
        consume(item) {
          items.push(item);
        },
      },
      parent,
    );
    checkModelCancellation(parent);
    if (diagnostic) diagnostic.stage = "sequence";
    if (!candidate || result !== candidate || items.length !== index) invalid();
    const error = failure.safeParse(result);
    if (error.success) {
      if (diagnostic) diagnostic.stage = "child_exception";
      throw modelError(error.data.kind, error.data.retryAfterMs);
    }
    if (diagnostic) diagnostic.stage = "decode";
    if (call.method === "listModels") return items as ModelInfo[];
    if (call.method === "embed") {
      const { usage } = embeddingEnd.parse(result);
      return checkedEmbedding(call, { vectors: items as number[][], usage });
    }
    const { usage, revisedPrompt } = imageEnd.parse(result);
    const reply = { images: items, usage, ...(revisedPrompt !== undefined && { revisedPrompt }) };
    if (
      (usage.outputImages !== undefined && usage.outputImages !== call.request.n) ||
      validateImageGenerateResult(call.request, call.info, reply)
    )
      invalid();
    return reply as ImageGenerateResult;
  } catch (error) {
    checkModelCancellation(parent);
    if (error instanceof ApiError) throw error;
    if (incomplete) throw modelError("network");
    throw transportFailure(error);
  }
}
