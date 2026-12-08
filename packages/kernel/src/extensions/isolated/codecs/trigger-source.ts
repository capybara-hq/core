import {
  TRIGGER_MAX_TYPES,
  TRIGGER_TYPE_RE,
  type TriggerEventDeclaration,
  type TriggerSource,
  type TriggerVisibilityRequest,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { IsolatedRpcError } from "../rpc-frame.js";
import { CODEC_RPC_CEILING_MS, codecValue, type ExtensionCodec } from "./index.js";

export const triggerSourceCodec = {
  point: "trigger-source@1",
  methods: {
    visible: { maxTimeoutMs: CODEC_RPC_CEILING_MS },
    subjectLink: { maxTimeoutMs: 2_000 },
  },
} as const satisfies ExtensionCodec;

const name = z.strictObject({ en: z.string(), zh: z.string() });
const declarations = z
  .array(
    z.strictObject({
      type: z.string().regex(TRIGGER_TYPE_RE),
      name,
      directed: z.boolean(),
      facts: z.record(
        z.string(),
        z.strictObject({
          type: z.enum(["string", "number", "boolean", "string[]"]),
          name,
          filterable: z.boolean(),
        }),
      ),
    }),
  )
  .max(TRIGGER_MAX_TYPES);

const subject = z.object({
  kind: z.string().min(1),
  id: z.string().min(1),
  title: z.string().min(1),
  url: z.string().optional(),
});
const linkRequest = z.object({ orgId: z.string().min(1), subject });
const visibilityRequest = linkRequest.extend({ accountIds: z.array(z.string()) });

export function triggerDeclarations(
  value: unknown,
  declared: readonly string[],
): TriggerEventDeclaration[] {
  const events = codecValue(declarations, value);
  const approved = new Set(declared);
  if (events.some(({ type }) => !approved.has(type))) throw new IsolatedRpcError("refused");
  return events;
}

export const triggerVisibilityRequest = (value: unknown) => codecValue(visibilityRequest, value);
/** Leave most of the Control envelope for the authorized subject and invocation metadata. */
const VISIBILITY_BATCH_SIZE = 256;

export function* triggerVisibilityBatches(value: TriggerVisibilityRequest) {
  const payload = triggerVisibilityRequest(value);
  if (!payload.accountIds.length) yield payload;
  for (let start = 0; start < payload.accountIds.length; start += VISIBILITY_BATCH_SIZE) {
    yield {
      ...payload,
      accountIds: payload.accountIds.slice(start, start + VISIBILITY_BATCH_SIZE),
    };
  }
}

export const triggerLinkRequest = (value: unknown) => codecValue(linkRequest, value);

export function triggerVisible(candidateIds: readonly string[], value: unknown): string[] {
  const ids = codecValue(z.array(z.string()).max(candidateIds.length), value);
  const candidates = new Set(candidateIds);
  if (ids.some((id) => !candidates.has(id))) throw new IsolatedRpcError("refused");
  return ids;
}

export function triggerLink(plugin: string, value: unknown): string | null {
  const link = codecValue(z.string().nullable(), value);
  if (link === null) return null;
  const base = "https://plugin.invalid";
  const namespace = `/p/${plugin}`;
  const parsed = URL.parse(link, base);
  const pathname = parsed?.pathname;
  if (
    Buffer.byteLength(link) > 2_048 ||
    !link.startsWith("/") ||
    link.startsWith("//") ||
    [...link].some((char) => char.charCodeAt(0) <= 32 || char === "\\") ||
    /%2f|%5c/i.test(link) ||
    parsed?.origin !== base ||
    !(pathname === namespace || pathname?.startsWith(`${namespace}/`))
  ) {
    throw new IsolatedRpcError("refused");
  }
  return link;
}

/** The deadline is selected by the kernel caller and never serialized to the plugin. */
export interface TriggerSourceWithDeadline extends TriggerSource {
  visible(args: TriggerVisibilityRequest, deadline?: number): Promise<string[]>;
}
