import {
  ToolError,
  WEB_FETCH_EXTENSION_POINT,
  type WebFetchPage,
  WebProviderError,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { IsolatedRpcError } from "../rpc-frame.js";
import {
  CODEC_SINK_CHUNK_BYTES,
  CODEC_SINK_MAX_BYTES,
  type CodecSink,
  codecValue,
  type ExtensionCodec,
} from "./index.js";

/**
 * The `web-fetch@1` codec (plan task 3.2e). `fetch` is a leased method: it may run past the unary
 * RPC ceiling, up to {@link WEB_FETCH_MAX_MS} after its lane is ready and never past the WebFetch
 * call's own deadline, in a stream slot of the lane. The page's markdown, up to `maxChars`, travels
 * in chunks through the invocation's result sink (`codec.write`) before the reply, which carries
 * the rest of the page and the markdown's length. The extension's `net.fetch` requests are bounded
 * per call ({@link WEB_FETCH_NET_LIMIT}; each redirect hop is one).
 */

/**
 * The method limit of `fetch`: the codec's own ceiling on a provider's fetch after its lane is
 * ready, whatever `web.fetch.timeoutMs` says (the WebFetch call's deadline caps it further).
 */
export const WEB_FETCH_MAX_MS = 600_000;
/** The `net.fetch` requests one fetch may make: the first and its redirect hops. */
export const WEB_FETCH_NET_LIMIT = 10;

export const webFetchCodec = {
  point: WEB_FETCH_EXTENSION_POINT,
  methods: {
    configured: { maxTimeoutMs: 2_000 },
    fetch: { maxTimeoutMs: WEB_FETCH_MAX_MS, lease: true },
  },
} as const satisfies ExtensionCodec;

/** `web.fetch.maxPageChars`' default, for a revision built without the kernel config (tests). */
export const WEB_FETCH_DEFAULT_CHARS = 400_000;
/**
 * The most characters one isolated fetch returns, whatever `web.fetch.maxPageChars` says: four
 * UTF-8 bytes a character must fit the sink's hard cap ({@link CODEC_SINK_MAX_BYTES}).
 */
export const WEB_FETCH_MAX_CHARS = Math.floor(CODEC_SINK_MAX_BYTES / 4);

/** The characters an isolated fetch asks for: the configured page limit, within the sink's cap. */
export function webFetchChars(maxPageChars: number): number {
  return Math.max(1, Math.min(maxPageChars, WEB_FETCH_MAX_CHARS));
}

/** The sink of one fetch: four UTF-8 bytes a character, at most {@link CODEC_SINK_MAX_BYTES}. */
export function webFetchSinkBytes(maxChars: number): number {
  return Math.min(maxChars * 4, CODEC_SINK_MAX_BYTES);
}

const URL_MAX = 8_192;
const request = z.strictObject({
  url: z.string().min(1).max(URL_MAX),
  orgId: z.string().min(1),
  maxChars: z.number().int().min(1).max(WEB_FETCH_MAX_CHARS),
  // the org's public config and the presence of its credentials (3.3a prerequisite (a)): the key
  // stays with the kernel, which places it on the provider's request through a reference
  config: z.record(z.string(), z.unknown()),
  credentialPresent: z.record(z.string(), z.boolean()).optional(),
});

const kind = z.enum(["not_found", "blocked", "auth", "rate_limited", "unavailable", "invalid"]);
const page = z.strictObject({
  finalUrl: z.string().min(1).max(URL_MAX),
  title: z.string().max(1_000).optional(),
  contentType: z.string().max(255).optional(),
  chars: z.number().int().min(0),
});

export type WebFetchRequest = z.infer<typeof request>;

/** Both sides: the fetch request, checked. */
export function fetchRequest(value: unknown): WebFetchRequest {
  return codecValue(request, value);
}

/**
 * Child side: runs the provider's fetch, cuts the markdown to `maxChars`, writes it through the
 * sink in chunks and answers the rest of the page (or the error kind; anything else is
 * `unavailable`).
 */
export async function runFetch(
  call: WebFetchRequest,
  run: () => Promise<WebFetchPage>,
  write: (chunk: Uint8Array) => Promise<void>,
): Promise<z.infer<typeof page> | { error: z.infer<typeof kind> }> {
  let fetched: WebFetchPage;
  try {
    fetched = await run();
  } catch (error) {
    // a request the broker refused (a closed address, the request bound) failed the page, not the
    // call; the call's own end (closed, deadline, cancelled) still ends it
    if (error instanceof IsolatedRpcError && error.code !== "refused") throw error;
    const allowed = kind.safeParse(error instanceof WebProviderError ? error.kind : undefined);
    return { error: allowed.success ? allowed.data : "unavailable" };
  }
  if (typeof fetched?.markdown !== "string" || typeof fetched.finalUrl !== "string") {
    return { error: "unavailable" };
  }
  const markdown = [...fetched.markdown].slice(0, call.maxChars).join("");
  const bytes = Buffer.from(markdown, "utf8");
  try {
    for (let at = 0; at < bytes.byteLength; at += CODEC_SINK_CHUNK_BYTES) {
      await write(bytes.subarray(at, at + CODEC_SINK_CHUNK_BYTES));
    }
  } catch {
    // the kernel refused the page (its replica's sink budget, an ended call): the fetch failed;
    // the kernel decides from its own sink, never from this answer
    return { error: "unavailable" };
  }
  return {
    finalUrl: fetched.finalUrl.slice(0, URL_MAX),
    ...(typeof fetched.title === "string" && { title: fetched.title.slice(0, 1_000) }),
    ...(typeof fetched.contentType === "string" && {
      contentType: fetched.contentType.slice(0, 255),
    }),
    chars: [...markdown].length,
  };
}

/** The provider error of a fetch whose page did not fit the replica's sink budget. */
export function sinkFullError(): WebProviderError {
  return new WebProviderError("The replica has no room for another fetched page now", {
    kind: "unavailable",
  });
}

/** The tool error of a fetch that needed more than {@link WEB_FETCH_NET_LIMIT} requests. */
export function netLimitError(): ToolError {
  return new ToolError(
    `The page needed more than ${WEB_FETCH_NET_LIMIT} network requests (redirects included); fetch the final URL directly or use another source.`,
  );
}

/**
 * Kernel side: the page of a reply and the markdown the sink holds. The markdown must be exactly
 * `chars` characters of valid UTF-8, at most the `maxChars` asked for; a provider error becomes its
 * `WebProviderError` kind. A fetch refused for making too many requests is a fixed, actionable
 * tool error instead.
 */
export function fetchReply(
  value: unknown,
  sink: CodecSink | undefined,
  net: { exceeded: boolean },
  maxChars: number,
): WebFetchPage {
  const bytes = sink?.take() ?? Buffer.alloc(0);
  // the replica's sinks were full: the page did not arrive whole, whatever the child answers
  if (sink?.overloaded) throw sinkFullError();
  if (net.exceeded) throw netLimitError();
  const reply = codecValue(z.union([page, z.strictObject({ error: kind })]), value);
  if ("error" in reply)
    throw new WebProviderError("Isolated fetch provider failed", { kind: reply.error });
  // the sink allows four bytes a character, so a child could send more single-byte characters
  if (reply.chars > maxChars) throw new IsolatedRpcError("invalid");
  let markdown: string;
  try {
    markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new IsolatedRpcError("invalid");
  }
  if ([...markdown].length !== reply.chars) throw new IsolatedRpcError("invalid");
  return {
    finalUrl: reply.finalUrl,
    markdown,
    ...(reply.title !== undefined && { title: reply.title }),
    ...(reply.contentType !== undefined && { contentType: reply.contentType }),
  };
}
