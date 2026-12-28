import { isDeepStrictEqual } from "node:util";
import {
  isModelError,
  ModelError,
  type ModelErrorKind,
  type ModelStreamEvent,
  type ModelUsage,
  validateCacheWriteByTtl,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { ISOLATED_MODEL_RESULT_BYTES } from "../child-protocol.js";
import { IsolatedRpcError } from "../rpc-frame.js";

export const MODEL_EVENTS = {
  maxRecordBytes: ISOLATED_MODEL_RESULT_BYTES,
  maxBytes: 2 * ISOLATED_MODEL_RESULT_BYTES,
  maxEvents: 1_000_000,
};

const count = z.number().int().nonnegative();
export const modelUsage = z
  .strictObject({
    inputTokens: count,
    outputTokens: count,
    cacheReadTokens: count,
    cacheWriteTokens: count,
    outputImages: count.optional(),
    cacheWriteByTtl: z.array(z.strictObject({ ttl: count.positive(), tokens: count })).optional(),
  })
  .refine((value) => validateCacheWriteByTtl(value as ModelUsage) === null);
const id = z.string().min(1).max(1024);
const opaque = z.strictObject({ provider: id, model: id, data: z.unknown() }).optional();
const text = z.string().max(MODEL_EVENTS.maxRecordBytes);
const event = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text_delta"), text: text.min(1) }),
  z.strictObject({ type: z.literal("thinking_delta"), text: text.min(1) }),
  z.strictObject({ type: z.literal("tool_call_start"), id, name: id }),
  z.strictObject({ type: z.literal("tool_call_delta"), id, input: text.min(1) }),
  z.strictObject({
    type: z.literal("message_complete"),
    content: z.array(
      z.discriminatedUnion("type", [
        z.strictObject({ type: z.literal("text"), text, opaque }),
        z.strictObject({ type: z.literal("thinking"), text, opaque }),
        z.strictObject({ type: z.literal("tool_call"), id, name: id, input: z.unknown(), opaque }),
      ]),
    ),
    stopReason: z.enum(["end_turn", "tool_use", "max_tokens", "refusal", "other"]),
    usage: modelUsage,
  }),
]);
const kinds = [
  "rate_limited",
  "overloaded",
  "server",
  "timeout",
  "network",
  "auth",
  "invalid_request",
  "context_overflow",
  "refusal",
  "aborted",
] as const satisfies readonly ModelErrorKind[];
export const failure = z.strictObject({
  type: z.literal("model_error"),
  kind: z.enum(kinds),
  retryAfterMs: count.optional(),
});
export type ModelFailure = z.infer<typeof failure>;

export function modelFailure(error: unknown): ModelFailure {
  // A child can receive a typed broker failure while acquiring a credential. Authority
  // cancellation is independently checked by the host before it accepts this record.
  if (error instanceof IsolatedRpcError)
    return { type: "model_error", kind: transportFailure(error).kind };
  const retry = isModelError(error) ? error.retryAfterMs : undefined;
  return {
    type: "model_error",
    kind: isModelError(error) ? error.kind : "server",
    ...(retry !== undefined &&
      Number.isSafeInteger(retry) &&
      retry >= 0 && { retryAfterMs: retry }),
  };
}
export function modelError(kind: ModelErrorKind, retryAfterMs?: number) {
  return new ModelError(
    kind,
    "Isolated model provider call failed",
    retryAfterMs === undefined ? {} : { retryAfterMs },
  );
}
export function transportFailure(error: unknown) {
  if (isModelError(error)) return modelError(error.kind, error.retryAfterMs);
  if (error instanceof IsolatedRpcError) {
    switch (error.code) {
      case "closed":
        return modelError("network");
      case "deadline":
        return modelError("timeout");
      case "overloaded":
        return modelError("overloaded");
      case "draining":
      case "cancelled":
        return modelError("aborted");
      case "failed":
        // Includes kernel lane routing faults. Replacing vendor credentials cannot fix them.
        return modelError("server");
      case "refused":
        return modelError("auth");
    }
  }
  return modelError("server");
}

function invalid(): never {
  throw modelError("server");
}
function badInput(): never {
  throw modelError("invalid_request");
}

/** One validator per side and invocation. Display fragments confer no tool authority. */
export class ModelSequence {
  private readonly text: string[] = [];
  private readonly tools = new Map<string, { name: string; parts: string[] }>();
  terminal = false;
  accept(value: unknown): ModelStreamEvent {
    if (this.terminal) invalid();
    const parsed = event.safeParse(value);
    if (!parsed.success) invalid();
    const item = parsed.data;
    switch (item.type) {
      case "text_delta":
        this.text.push(item.text);
        break;
      case "thinking_delta":
        break;
      case "tool_call_start":
        if (this.tools.has(item.id)) invalid();
        this.tools.set(item.id, { name: item.name, parts: [] });
        break;
      case "tool_call_delta": {
        const tool = this.tools.get(item.id);
        if (!tool) invalid();
        tool.parts.push(item.input);
        break;
      }
      case "message_complete":
        this.verifyComplete(item.content);
        break;
    }
    return item as ModelStreamEvent;
  }

  private verifyComplete(
    content: Extract<z.infer<typeof event>, { type: "message_complete" }>["content"],
  ): void {
    const seen = new Set<string>();
    const finalText: string[] = [];
    for (const block of content) {
      if (block.type === "text") finalText.push(block.text);
      else if (block.type === "tool_call") this.verifyToolCallBlock(block, seen);
    }
    // Display-only starts can be abandoned, even mid-argument. Only final calls execute.
    this.tools.clear();
    if (this.text.join("") !== finalText.join("")) invalid();
    this.terminal = true;
  }

  private verifyToolCallBlock(
    block: { id: string; name: string; input: unknown },
    seen: Set<string>,
  ): void {
    if (seen.has(block.id)) invalid();
    seen.add(block.id);
    if (!block.input || typeof block.input !== "object" || Array.isArray(block.input)) badInput();
    const streamed = this.tools.get(block.id);
    if (!streamed) return;
    if (streamed.name !== block.name) invalid();
    let input: unknown;
    try {
      input = JSON.parse(streamed.parts.join(""));
    } catch {
      badInput();
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) badInput();
    if (!isDeepStrictEqual(input, block.input)) invalid();
    this.tools.delete(block.id);
  }
}

/** Only a pre-terminal failure can be sent as a terminal record. Never forward vendor text. */
export async function* checkedModelEvents(source: () => AsyncIterable<ModelStreamEvent>) {
  const sequence = new ModelSequence();
  try {
    for await (const item of source()) yield sequence.accept(item);
    if (!sequence.terminal) yield modelFailure(modelError("network"));
  } catch (error) {
    if (sequence.terminal) throw new IsolatedRpcError("invalid");
    yield modelFailure(error);
  }
}
