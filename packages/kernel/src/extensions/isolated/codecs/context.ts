import {
  CONTEXT_LIMITS,
  CONVERSATION_SOURCES,
  type ContextCodecRequest,
  type ContextResult,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { codecValue, type ExtensionCodec } from "./index.js";

export const contextCodec = {
  point: "context@1",
  methods: { provide: { maxTimeoutMs: CONTEXT_LIMITS.timeoutMs } },
} as const satisfies ExtensionCodec;

const request = z.object({
  orgId: z.string().min(1),
  accountId: z.string().min(1),
  agentId: z.string().min(1),
  agentName: z.string(),
  conversationId: z.string().min(1),
  runId: z.string().min(1),
  source: z.enum(CONVERSATION_SOURCES),
  role: z.enum(["owner", "admin", "member", "guest"]),
  ownerAccountId: z.string().min(1),
  ownerName: z.string(),
  tools: z.array(z.string()),
});
const reply = z
  .strictObject({
    text: z.string().refine((text) => Buffer.byteLength(text) <= CONTEXT_LIMITS.maxBytes),
  })
  .nullable();

export const contextRequest = (value: unknown): ContextCodecRequest => codecValue(request, value);
export const contextReply = (value: unknown): ContextResult => codecValue(reply, value);
