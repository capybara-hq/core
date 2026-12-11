import type { RouteInput } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * The `http.route` frames of a declared route served by an isolated extension (plan task 3.2a):
 * the kernel validated the request (access, schema, limits, headers) and sends one unary
 * invocation; the child rebuilds a Web `Request`, runs the same handler, and answers one frame;
 * the kernel then applies the response policy. Bodies travel as base64 within the RPC frame
 * limit, so an isolated route's request and response bodies are at most
 * {@link ISOLATED_HTTP_BODY_MAX} bytes until credit-framed bodies (plan task 3.2b).
 */

/** The largest request or response body of an isolated route (within the 256 KiB RPC frame). */
export const ISOLATED_HTTP_BODY_MAX = 128 * 1024;
/** The child's view of the kernel origin: canonical, never the request's `Host`. */
export const ISOLATED_HTTP_ORIGIN = "https://extension.invalid";
const MAX_HEADERS = 64;

const headerList = z
  .array(z.tuple([z.string().min(1).max(256), z.string().max(8192)]))
  .max(MAX_HEADERS);
const base64 = z
  .string()
  .max(Math.ceil(ISOLATED_HTTP_BODY_MAX / 3) * 4)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);

export const httpRequestFrame = z.strictObject({
  method: z.enum(["GET", "HEAD", "POST", "PUT", "DELETE"]),
  /** Path and query, relative to the kernel origin. */
  url: z.string().startsWith("/").max(4096),
  headers: headerList,
  body: base64.optional(),
  params: z.record(z.string(), z.unknown()),
  query: z.record(z.string(), z.unknown()),
  /** The validated JSON body (`body: "json"`); a raw body is `body` itself. */
  json: z.unknown().optional(),
  raw: z.boolean(),
});
export type HttpRequestFrame = z.infer<typeof httpRequestFrame>;

export const httpResponseFrame = z.strictObject({
  status: z.number().int().min(200).max(599),
  headers: headerList,
  body: base64.nullable(),
});
export type HttpResponseFrame = z.infer<typeof httpResponseFrame>;

/** Thrown when a body is over {@link ISOLATED_HTTP_BODY_MAX}. */
export class IsolatedHttpBodyTooLarge extends Error {}

async function readBody(body: ReadableStream<Uint8Array> | null): Promise<Uint8Array | null> {
  if (body === null) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > ISOLATED_HTTP_BODY_MAX) {
      await reader.cancel().catch(() => {});
      throw new IsolatedHttpBodyTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Kernel side: the frame of a validated request. */
export async function encodeHttpRequest(
  req: Request,
  input: RouteInput,
): Promise<HttpRequestFrame> {
  const url = new URL(req.url);
  const bytes = req.method === "GET" || req.method === "HEAD" ? null : await readBody(req.body);
  const raw = input.body instanceof Uint8Array;
  return {
    method: req.method as HttpRequestFrame["method"],
    url: `${url.pathname}${url.search}`,
    headers: [...req.headers],
    ...(bytes && bytes.byteLength > 0 && { body: Buffer.from(bytes).toString("base64") }),
    params: input.params,
    query: input.query,
    ...(!raw && input.body !== undefined && { json: input.body }),
    raw,
  };
}

/** Child side: the `Request` and input a handler gets from a frame. */
export function decodeHttpRequest(
  value: unknown,
  signal: AbortSignal,
): { req: Request; input: RouteInput } {
  const frame = httpRequestFrame.parse(value);
  const bytes = frame.body === undefined ? undefined : Buffer.from(frame.body, "base64");
  const req = new Request(`${ISOLATED_HTTP_ORIGIN}${frame.url}`, {
    method: frame.method,
    headers: frame.headers,
    signal,
    ...(bytes && { body: bytes }),
  });
  const body = frame.raw ? (bytes ? new Uint8Array(bytes) : undefined) : frame.json;
  return {
    req,
    input: { params: frame.params, query: frame.query, ...(body !== undefined && { body }) },
  };
}

/** Child side: the frame of a handler's response. */
export async function encodeHttpResponse(res: Response): Promise<HttpResponseFrame> {
  const bytes = await readBody(res.body);
  return {
    status: res.status,
    headers: [...res.headers].slice(0, MAX_HEADERS),
    body: bytes === null ? null : Buffer.from(bytes).toString("base64"),
  };
}

/** Kernel side: the `Response` of a child's frame (the response policy applies afterwards). */
export function decodeHttpResponse(value: unknown): Response {
  const frame = httpResponseFrame.parse(value);
  const body = frame.body === null ? null : Buffer.from(frame.body, "base64");
  const nullBody = frame.status === 204 || frame.status === 205 || frame.status === 304;
  return new Response(nullBody ? null : body, { status: frame.status, headers: frame.headers });
}
