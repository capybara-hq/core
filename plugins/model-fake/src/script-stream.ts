import { createHash } from "node:crypto";
import type {
  ContentBlock,
  ModelError,
  ModelRequest,
  ModelStreamEvent,
  StopReason,
} from "@capybara-hq/plugin-sdk";
import type { Sleep } from "./script.js";

export type ToolPlan = {
  kind: "tool";
  name: string;
  input: unknown;
  more?: { name: string; input: unknown }[];
  delayMs?: number;
  streamMs?: number;
  ignoresToolChoice?: true;
};

export type TextPlan = {
  kind: "text";
  text: string;
  chunk: number;
  delayMs: number;
  failAfter?: ModelError;
};

export type UsageBuilder = (outChars: number) => {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWriteByTtl?: { ttl: number; tokens: number }[];
};

export async function* streamToolPlan(
  p: ToolPlan,
  req: ModelRequest,
  signal: AbortSignal,
  chunkChars: number,
  sleep: Sleep,
  abortError: () => Error,
  usage: UsageBuilder,
): AsyncGenerator<ModelStreamEvent> {
  if (p.delayMs !== undefined && p.delayMs > 0) await sleep(p.delayMs, signal);
  const calls = [{ name: p.name, input: p.input }, ...(p.more ?? [])];
  const content: ContentBlock[] = calls.map((c, i) => ({
    type: "tool_call",
    id: `call_${createHash("sha256")
      .update(
        `${req.messages.length}:${i === 0 ? "" : `${i}:`}${c.name}:${JSON.stringify(c.input)}`,
      )
      .digest("hex")
      .slice(0, 12)}`,
    name: c.name,
    input: c.input,
  }));
  for (const c of content) {
    if (c.type !== "tool_call") continue;
    yield { type: "tool_call_start", id: c.id, name: c.name };
    const json = JSON.stringify(c.input ?? null);
    for (let i = 0; i < json.length; i += chunkChars) {
      if (i > 0 && p.streamMs !== undefined && p.streamMs > 0) await sleep(p.streamMs, signal);
      if (signal.aborted) throw abortError();
      yield { type: "tool_call_delta", id: c.id, input: json.slice(i, i + chunkChars) };
    }
  }
  yield {
    type: "message_complete",
    content,
    stopReason: "tool_use",
    usage: usage(
      calls.reduce((n, c) => n + c.name.length + JSON.stringify(c.input ?? null).length, 0),
    ),
  };
}

export async function* streamTextPlan(
  p: TextPlan,
  req: ModelRequest,
  signal: AbortSignal,
  sleep: Sleep,
  abortError: () => Error,
  usage: UsageBuilder,
): AsyncGenerator<ModelStreamEvent> {
  let text = req.params["model-fake.style"] === "shout" ? p.text.toUpperCase() : p.text;
  let stopReason: StopReason = "end_turn";
  if (text.length > req.maxOutputTokens * 4) {
    text = text.slice(0, req.maxOutputTokens * 4);
    stopReason = "max_tokens";
  }
  for (let i = 0; i < text.length; i += p.chunk) {
    if (i > 0 && p.delayMs > 0) await sleep(p.delayMs, signal);
    if (signal.aborted) throw abortError();
    yield { type: "text_delta", text: text.slice(i, i + p.chunk) };
  }
  if (p.failAfter) {
    // slowfail: pause once more after streaming the text, then fail without message_complete.
    if (p.delayMs > 0) await sleep(p.delayMs, signal);
    throw p.failAfter;
  }
  if (signal.aborted) throw abortError();
  yield {
    type: "message_complete",
    content: text === "" ? [] : [{ type: "text", text }],
    stopReason,
    usage: usage(text.length),
  };
}
