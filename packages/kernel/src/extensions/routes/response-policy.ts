import { HTTP_RESPONSE_BYTES_MAX, type HttpPermission } from "@capybara-hq/plugin-sdk";

/**
 * The response side of a declared extension route (plan task 3.2a), for both execution tiers:
 * only allowlisted headers pass, the kernel adds its own CSP, framing and nosniff headers, and a
 * unary body is bounded.
 */

/** Response headers a route's handler may set; everything else is removed. */
const ALLOWED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "content-length",
  "content-encoding",
  "content-language",
  "content-disposition",
  "cache-control",
  "etag",
  "last-modified",
  "expires",
  "vary",
  "content-security-policy",
  "location",
]);

/** A response after the policy: its status, the headers to send, and its body. */
export interface PolicedResponse {
  status: number;
  headers: [string, string][];
  /** A unary body (bytes, already within the limit), a stream (`response: "stream"`) or none. */
  body: Uint8Array | ReadableStream<Uint8Array> | null;
}

/** Thrown when a handler's response breaks the policy: the kernel answers 502. */
export class ResponsePolicyError extends Error {}

/**
 * Whether `location` stays within the extension: resolved against the request's own path (so a
 * relative `../` is followed exactly as a browser would), the result must be on the kernel's
 * origin under `/plugins/<name>/`. A scheme, a `//` authority or a backslash is refused outright.
 */
export function locationAllowed(location: string, plugin: string, requestPath: string): boolean {
  if (location.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(location)) return false;
  if (location.includes("\\")) return false;
  const origin = "http://kernel.invalid";
  let resolved: URL;
  try {
    resolved = new URL(location, `${origin}${requestPath}`);
  } catch {
    return false;
  }
  return resolved.origin === origin && resolved.pathname.startsWith(`/plugins/${plugin}/`);
}

/**
 * The headers the kernel adds to every extension route response. An HTML response (or one with
 * no `content-type`) outside `/ui/` is also sandboxed (`sandbox allow-forms`, no
 * `allow-same-origin`, no scripts), defence in depth against a deployment that serves the kernel
 * on the web app's origin. `/ui/` pages are not: the browser gets them only through the web app's
 * `/plugin-ui` proxy, which replaces their CSP with its own sandboxed embed policy and answers
 * their cross-origin requests (`lib/plugin-ui-proxy.ts`); a kernel sandbox there would only break
 * a page opened on the kernel directly.
 */
export function kernelResponseHeaders(
  declaredPath: string,
  contentType: string | null,
): [string, string][] {
  const ui = declaredPath.startsWith("/ui/");
  const html = contentType === null || /^\s*text\/html\b/i.test(contentType);
  const policy = [
    ui ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
    ...(html && !ui ? ["sandbox allow-forms"] : []),
  ].join("; ");
  return [
    ["content-security-policy", policy],
    ...(ui ? [] : ([["x-frame-options", "DENY"]] as [string, string][])),
    ["x-content-type-options", "nosniff"],
  ];
}

/**
 * Applies the policy to a handler's response: allowlisted headers (a `location` outside the
 * extension, or a unary body over the route's `responseBytes`, is a {@link ResponsePolicyError}),
 * the kernel's own headers, and the body read whole for a unary route or passed on for `stream`.
 */
export async function policeResponse(
  res: Response,
  plugin: string,
  declaration: Pick<HttpPermission, "path" | "response" | "limits">,
  /** The request's own path (`/plugins/<name>/…`), against which a relative `location` resolves. */
  requestPath: string,
): Promise<PolicedResponse> {
  const headers: [string, string][] = [];
  for (const [name, value] of res.headers) {
    if (!ALLOWED_RESPONSE_HEADERS.has(name)) continue;
    if (name === "location" && !locationAllowed(value, plugin, requestPath)) {
      await res.body?.cancel().catch(() => {});
      throw new ResponsePolicyError("The route redirected outside its extension");
    }
    // the kernel's own length for a unary body; a stream sends none
    if (name === "content-length") continue;
    headers.push([name, value]);
  }
  headers.push(...kernelResponseHeaders(declaration.path, res.headers.get("content-type")));
  if (res.body === null) return { status: res.status, headers, body: null };
  if (declaration.response === "stream") {
    // a proxy in front of the kernel must not buffer a stream (nginx honours this header)
    headers.push(["x-accel-buffering", "no"]);
    return { status: res.status, headers, body: res.body };
  }
  const limit = declaration.limits?.responseBytes ?? HTTP_RESPONSE_BYTES_MAX;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new ResponsePolicyError(`The route's response is over ${limit} bytes`);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: res.status, headers, body };
}
