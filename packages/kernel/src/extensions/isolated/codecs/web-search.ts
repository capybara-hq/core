import {
  WEB_SEARCH_EXTENSION_POINT,
  WebProviderError,
  type WebSearchResult,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { usable } from "../../../tools/builtins/web/search-results.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { checkControlReply } from "./framing.js";
import { CODEC_RPC_CEILING_MS, codecValue, type ExtensionCodec } from "./index.js";

export const webSearchCodec = {
  point: WEB_SEARCH_EXTENSION_POINT,
  methods: { configured: { maxTimeoutMs: 2_000 }, search: { maxTimeoutMs: CODEC_RPC_CEILING_MS } },
} as const satisfies ExtensionCodec;

const domains = z.array(z.string().min(1).max(253)).max(50);
const request = z
  .strictObject({
    query: z.string().min(2).max(500),
    orgId: z.string().min(1),
    config: z.record(z.string(), z.unknown()),
    credentialPresent: z.record(z.string(), z.boolean()).optional(),
    allowedDomains: domains.optional(),
    blockedDomains: domains.optional(),
    maxResults: z.number().int().min(1).max(20),
  })
  .refine((value) => value.allowedDomains === undefined || value.blockedDomains === undefined);

const kind = z.enum(["not_found", "blocked", "auth", "rate_limited", "unavailable", "invalid"]);
const hit = z.object({
  title: z.string(),
  url: z.string(),
  publishedAt: z.string().optional(),
  snippet: z.string().optional(),
});

export function searchRequest(value: unknown) {
  const { allowedDomains, blockedDomains, credentialPresent, ...rest } = codecValue(request, value);
  return {
    ...rest,
    ...(credentialPresent && { credentialPresent }),
    ...(allowedDomains && { allowedDomains }),
    ...(blockedDomains && { blockedDomains }),
  };
}

export function searchReply(value: unknown, max: number): { results: WebSearchResult[] } {
  const reply = codecValue(
    z.union([z.strictObject({ results: z.array(hit).max(max) }), z.strictObject({ error: kind })]),
    value,
  );
  if ("error" in reply)
    throw new WebProviderError("Isolated search provider failed", { kind: reply.error });
  return {
    results: reply.results.map(({ publishedAt, snippet, ...rest }) => ({
      ...rest,
      ...(publishedAt !== undefined && { publishedAt }),
      ...(snippet !== undefined && { snippet }),
    })),
  };
}

export async function runSearch(
  call: ReturnType<typeof searchRequest>,
  run: () => Promise<{ results: WebSearchResult[] }>,
) {
  try {
    const { results } = await run();
    // The child prefilters to bound the reply. The kernel WebSearch tool must still apply its
    // authoritative filters to the returned results.
    const accepted = usable(results, call.allowedDomains, call.blockedDomains, call.maxResults);
    return checkControlReply({
      results: accepted.map(({ date, ...hit }) => ({
        ...hit,
        ...(date !== undefined && { publishedAt: date }),
      })),
    });
  } catch (error) {
    if (error instanceof IsolatedRpcError) throw error;
    const allowed = kind.safeParse(error instanceof WebProviderError ? error.kind : undefined);
    return { error: allowed.success ? allowed.data : "unavailable" };
  }
}
