import type {
  UsageCounterObservation,
  UsageCounterReporter,
  UsageCounterRequest,
  UsageReportPayload,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { usageCounterObservations } from "../../usage-counter-observations.js";
import { checkControlReply } from "./framing.js";
import { CODEC_RPC_CEILING_MS, codecValue, type ExtensionCodec } from "./index.js";

/** The admin overview's read deadline per source (`usage-counters.service.ts`). */
export const COUNTER_READ_TIMEOUT_MS = 2_500;

export const counterCodec = {
  point: "counter@1",
  methods: {
    report: { maxTimeoutMs: CODEC_RPC_CEILING_MS },
    readUsageCounters: { maxTimeoutMs: COUNTER_READ_TIMEOUT_MS },
    configured: { maxTimeoutMs: 2_000 },
  },
} as const satisfies ExtensionCodec;

const count = z.number().int().nonnegative();
const standardRequest = z.object({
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
    "loop_check",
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

// Local billing belongs to the conversation owner. Never attribute it to a native
// agent, a parent run or an extension, even when a caller supplies those fields.
const localTitleRequest = standardRequest.extend({
  conversationKind: z.literal("local"),
  purpose: z.literal("title"),
  accountId: z.string().min(1),
  conversationId: z.string().min(1),
  runId: z.literal(""),
  agentId: z.never().optional(),
  agentVersion: z.never().optional(),
  parent: z.never().optional(),
  extension: z.never().optional(),
});
const request = z.union([standardRequest, localTitleRequest]);

export const counterRequest = (value: unknown): UsageReportPayload =>
  codecValue(request, value) as UsageReportPayload;
export const counterAck = (value: unknown): null => codecValue(z.null(), value);

/** The extra budget argument stays in the kernel adapter. */
export interface CounterReportAdapter extends UsageCounterReporter {
  report(
    ...args: [...Parameters<UsageCounterReporter["report"]>, deadline?: number]
  ): Promise<void>;
}

/** At most seven calendar days per read, each bounded by UTC timestamps (`UsageCounterDay`). */
const readRequest = z.strictObject({
  orgId: z.string().min(1),
  tz: z.string().min(1).max(64),
  days: z
    .array(z.strictObject({ day: z.iso.date(), from: z.iso.datetime(), to: z.iso.datetime() }))
    .min(1)
    .max(7),
});

/** The read request carried over Control; the host binds the org's config and the signal. */
export type CounterReadRequest = Omit<UsageCounterRequest, "config" | "signal">;

export const counterReadRequest = (value: unknown): CounterReadRequest =>
  codecValue(readRequest, value);

/**
 * A provider's observations, bounded by `USAGE_COUNTER_MAX_OBSERVATIONS` and each row's shape.
 * Anything else is `invalid`: the overview drops this one source, never the report.
 */
export const counterReadReply = (value: unknown): UsageCounterObservation[] =>
  checkControlReply(codecValue(usageCounterObservations, value));
