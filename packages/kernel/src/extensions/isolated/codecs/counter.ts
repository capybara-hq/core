import type { UsageCounterReporter, UsageReportPayload } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { CODEC_RPC_CEILING_MS, codecValue, type ExtensionCodec } from "./index.js";

export const counterCodec = {
  point: "counter@1",
  methods: { report: { maxTimeoutMs: CODEC_RPC_CEILING_MS } },
} as const satisfies ExtensionCodec;

const count = z.number().int().nonnegative();
const request = z.object({
  eventId: z.string().min(1),
  purpose: z.enum([
    "step",
    "compaction",
    "title",
    "web_fetch",
    "review",
    "image",
    "vision",
    "suggestion",
    "embedding",
  ]),
  orgId: z.string().min(1),
  accountId: z.string().optional(),
  agentId: z.string().optional(),
  conversationId: z.string().optional(),
  conversationKind: z.enum(["chat", "eval"]).optional(),
  runId: z.string().optional(),
  extension: z.string().optional(),
  parent: z
    .object({ conversationId: z.string(), runId: z.string(), callId: z.string() })
    .optional(),
  provider: z.string().min(1),
  model: z.string().min(1),
  usage: z.object({
    inputTokens: count,
    outputTokens: count,
    cacheReadTokens: count,
    cacheWriteTokens: count,
    outputImages: count.optional(),
    cacheWriteByTtl: z
      .array(z.object({ ttl: z.number().int().positive(), tokens: count }))
      .optional(),
  }),
  occurredAt: z.iso.datetime(),
});

export const counterRequest = (value: unknown): UsageReportPayload =>
  codecValue(request, value) as UsageReportPayload;
export const counterAck = (value: unknown): null => codecValue(z.null(), value);

/** The extra budget argument stays in the kernel adapter. */
export interface CounterReportAdapter extends UsageCounterReporter {
  report(
    ...args: [...Parameters<UsageCounterReporter["report"]>, deadline?: number]
  ): Promise<void>;
}
