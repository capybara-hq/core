import { HTTP_REQUEST_BYTES_MAX, type RouteInput } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * The `http.route` frames of a declared route served by an isolated extension (plan tasks 3.2a,
 * 3.2b): the kernel validated the request (access, schema, limits, headers) and sends one
 * invocation; the child rebuilds a Web `Request`, runs the same handler, and answers; the kernel
 * then applies the response policy. A body within {@link ISOLATED_HTTP_BODY_MAX} travels as
 * base64 in the frame. A larger request body (up to the route's `requestBytes`) is pulled by the
 * child in chunks (`http.read`, `bodyBytes` in the frame); a larger response, or any response of
 * a `stream` route, is written by the child (`http.respond`, `http.write`, `http.end`) and the
 * invocation answers `{ written: true }`. A `websocket` route's invocation drives the kernel's
 * socket (`http.ws.*`) and answers when it closes (`http-exchange.ts`).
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
  /** The size of a body the child pulls with `http.read` (instead of `body` and `json`). */
  bodyBytes: z.number().int().positive().max(HTTP_REQUEST_BYTES_MAX).optional(),
  /** How the child answers: `stream` writes at once, `socket` drives the kernel's socket. */
  mode: z.enum(["unary", "stream", "socket"]),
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

/** The reply of an invocation that wrote its response or drove a socket. */
export const httpWrittenReply = z.strictObject({ written: z.literal(true) });

/** Thrown when a body is over {@link ISOLATED_HTTP_BODY_MAX}. */
export class IsolatedHttpBodyTooLarge extends Error {}

async function readBody(
  body: ReadableStream<Uint8Array> | null,
  limit = ISOLATED_HTTP_BODY_MAX,
): Promise<Uint8Array | null> {
  if (body === null) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new IsolatedHttpBodyTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Kernel side: the frame of a validated request, and the body the child pulls when it is over
 * {@link ISOLATED_HTTP_BODY_MAX} (the dispatch already bounded it by the route's `requestBytes`).
 */
export async function encodeHttpRequest(
  req: Request,
  input: RouteInput,
  mode: HttpRequestFrame["mode"],
): Promise<{ frame: HttpRequestFrame; pulled?: Uint8Array }> {
  const url = new URL(req.url);
  const bytes =
    req.method === "GET" || req.method === "HEAD"
      ? null
      : await readBody(req.body, HTTP_REQUEST_BYTES_MAX);
  const raw = input.body instanceof Uint8Array;
  const pulled = bytes !== null && bytes.byteLength > ISOLATED_HTTP_BODY_MAX ? bytes : undefined;
  const frame: HttpRequestFrame = {
    method: req.method as HttpRequestFrame["method"],
    mode,
    url: `${url.pathname}${url.search}`,
    headers: [...req.headers],
    params: input.params,
    query: input.query,
    raw,
    ...(pulled
      ? { bodyBytes: pulled.byteLength }
      : {
          ...(bytes && bytes.byteLength > 0 && { body: Buffer.from(bytes).toString("base64") }),
          ...(!raw && input.body !== undefined && { json: input.body }),
        }),
  };
  return pulled ? { frame, pulled } : { frame };
}

/**
 * Child side: the `Request` and input a handler gets from a frame. A pulled body is read whole
 * first with `pull` (one `http.read` chunk at a time, at most `bodyBytes`): the kernel already
 * validated it, and a raw or JSON input needs all of it.
 */
export async function decodeHttpRequest(
  value: unknown,
  signal: AbortSignal,
  pull: () => Promise<Uint8Array | null>,
): Promise<{ frame: HttpRequestFrame; req: Request; input: RouteInput }> {
  const frame = httpRequestFrame.parse(value);
  let bytes: Buffer | undefined =
    frame.body === undefined ? undefined : Buffer.from(frame.body, "base64");
  if (frame.bodyBytes !== undefined) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      signal.throwIfAborted();
      const chunk = await pull();
      if (chunk === null) break;
      size += chunk.byteLength;
      if (size > frame.bodyBytes) throw new Error("The kernel sent more body than announced");
      chunks.push(chunk);
    }
    if (size !== frame.bodyBytes) throw new Error("The kernel sent less body than announced");
    bytes = Buffer.concat(chunks, size);
  }
  const req = new Request(`${ISOLATED_HTTP_ORIGIN}${frame.url}`, {
    method: frame.method,
    headers: frame.headers,
    signal,
    ...(bytes && { body: bytes }),
  });
  const json =
    frame.bodyBytes !== undefined && !frame.raw && bytes
      ? (JSON.parse(bytes.toString("utf8")) as unknown)
      : frame.json;
  let body: unknown;
  if (frame.raw) {
    body = bytes ? new Uint8Array(bytes) : undefined;
  } else {
    body = json;
  }
  return {
    frame,
    req,
    input: { params: frame.params, query: frame.query, ...(body !== undefined && { body }) },
  };
}

/** What the child uses of the kernel to write a response (`http.respond` / `write` / `end`). */
export interface HttpResponseWriter {
  respond(status: number, headers: [string, string][]): Promise<void>;
  /** One chunk of at most `ISOLATED_STREAM_CHUNK` bytes; resolves once the kernel took it. */
  write(chunk: Uint8Array): Promise<void>;
  end(): Promise<void>;
}

/**
 * Child side: a handler's response as one frame when it fits and the route is unary, otherwise
 * written through `writer` (answering {@link httpWrittenReply}). A `stream` route writes at once,
 * so its first chunk is not held back.
 */
export async function encodeHttpResponse(
  res: Response,
  mode: "unary" | "stream",
  writer: HttpResponseWriter,
  chunkBytes: number,
  /**
   * The invocation's signal. When it aborts (the client went away, the request ended) the body is
   * cancelled at once, so a stream that waits for its next event (an SSE route) settles instead
   * of holding the invocation past the kernel's cancel grace, which would end the whole lane.
   */
  signal?: AbortSignal,
): Promise<HttpResponseFrame | { written: true }> {
  const status = res.status;
  const headers = [...res.headers].slice(0, MAX_HEADERS);
  if (res.body === null) return { status, headers, body: null };
  const reader = res.body.getReader();
  const held: Uint8Array[] = [];
  let size = 0;
  // a pending read resolves `done` once the reader is cancelled; the body's own cancel runs
  const cancel = () => void reader.cancel(signal?.reason).catch(() => {});
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  try {
    let next = await reader.read();
    if (mode === "unary") {
      while (!next.done && size + next.value.byteLength <= ISOLATED_HTTP_BODY_MAX) {
        held.push(next.value);
        size += next.value.byteLength;
        next = await reader.read();
      }
      signal?.throwIfAborted();
      if (next.done) {
        return { status, headers, body: Buffer.concat(held, size).toString("base64") };
      }
    }
    signal?.throwIfAborted();
    await writer.respond(status, headers);
    const send = async (chunk: Uint8Array) => {
      for (let at = 0; at < chunk.byteLength; at += chunkBytes) {
        await writer.write(chunk.subarray(at, at + chunkBytes));
      }
    };
    for (const chunk of held) await send(chunk);
    while (!next.done) {
      if (next.value.byteLength > 0) await send(next.value);
      next = await reader.read();
    }
    signal?.throwIfAborted();
    await writer.end();
    return { written: true };
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
  }
}

/** Kernel side: the `Response` of a child's frame (the response policy applies afterwards). */
export function decodeHttpResponse(value: unknown): Response {
  const frame = httpResponseFrame.parse(value);
  const body = frame.body === null ? null : Buffer.from(frame.body, "base64");
  const nullBody = frame.status === 204 || frame.status === 205 || frame.status === 304;
  return new Response(nullBody ? null : body, { status: frame.status, headers: frame.headers });
}
