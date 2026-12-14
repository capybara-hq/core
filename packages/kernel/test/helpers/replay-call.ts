import type { ModelRequest } from "@capybara-hq/plugin-sdk";
import { expect } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { reconstructRequest } from "../../src/evals/reconstruct.js";

export function expectReplayedCall(
  c: Extract<ConversationEvent, { type: "model_call" }>,
  out: ReturnType<typeof reconstructRequest>,
  sent: ModelRequest | undefined,
) {
  expect(out.drift, `model_call seq ${c.seq}`).toEqual([]);
  expect(out.request, `model_call seq ${c.seq}`).toEqual(sent);
  // what a provider renders into the prompt, byte for byte with key order: a reordered tool
  // schema is a different prompt (a prompt cache miss) even when deep-equal. `params` are read
  // key by key by providers, so their order is not compared
  const rendered = (r: ModelRequest | undefined) =>
    JSON.stringify([r?.system, r?.messages, r?.tools]);
  expect(rendered(out.request), `model_call seq ${c.seq} bytes`).toBe(rendered(sent));
  const {
    maxOutputTokens: _m,
    droppedParams: _d,
    estimatedInputTokens: _e,
    fit: _f,
    ...meta
  } = c.payload.request;
  expect(out.meta).toEqual(meta);
}
