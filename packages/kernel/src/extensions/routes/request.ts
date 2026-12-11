import {
  HTTP_DEFAULT_REQUEST_HEADERS,
  HTTP_REQUEST_BYTES_MAX,
  type HttpPermission,
  isPrivilegedRequestHeader,
  type RouteInput,
} from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { validateRoutePart } from "../../tools/validate.js";

/**
 * The request side of a declared extension route (plan task 3.2a): what reaches the handler is
 * only what the declaration allows, validated by the kernel.
 */

/**
 * Whether a raw request path tries to escape its segments: an encoded `/`, `\` or `.` (`%2f`,
 * `%5c`, `%2e`) anywhere, or a `.` / `..` segment once decoded. Checked before matching.
 */
export function pathEscapes(rawPath: string, decodedPath: string): boolean {
  if (/%(2f|5c|2e)/i.test(rawPath)) return true;
  return decodedPath.split("/").some((segment) => segment === "." || segment === "..");
}

/**
 * The request headers a route's handler receives: {@link HTTP_DEFAULT_REQUEST_HEADERS} plus the
 * route's declared `headers`, never a privileged one (cookies, `authorization`, `host`,
 * forwarding and kernel headers). Everything else stays with the kernel.
 */
export function forwardedRequestHeaders(
  declaration: Pick<HttpPermission, "headers">,
  incoming: Record<string, string | string[] | undefined>,
): Headers {
  const allowed = new Set([...HTTP_DEFAULT_REQUEST_HEADERS, ...(declaration.headers ?? [])]);
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if (value === undefined || !allowed.has(lower) || isPrivilegedRequestHeader(lower)) continue;
    headers.set(lower, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}

/** The query string as an object: a repeated name is a list, a single one a string. */
export function queryObject(search: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of new URLSearchParams(search)) {
    const prior = out[name];
    if (prior === undefined) out[name] = value;
    else out[name] = Array.isArray(prior) ? [...prior, value] : [prior, value];
  }
  return out;
}

/** The body mode of a route: declared, else `json` with a body schema, else `raw`. */
export function bodyMode(declaration: Pick<HttpPermission, "body" | "schema">): "json" | "raw" {
  return declaration.body ?? (declaration.schema?.body ? "json" : "raw");
}

/**
 * Builds and validates the handler's input: the body within the route's limit (413), parsed JSON
 * (400 on bad JSON), and `params`, `query` and the body against the declared schemas (400
 * `validation_failed` with error paths, never values). A schema that cannot be compiled fails
 * closed (500). Throws `ApiError`.
 */
export function routeInput(
  key: string,
  declaration: HttpPermission,
  method: string,
  params: Record<string, string>,
  search: string,
  body: Buffer | undefined,
): RouteInput {
  const limit = declaration.limits?.requestBytes ?? HTTP_REQUEST_BYTES_MAX;
  if (body !== undefined && body.length > limit) {
    throw new ApiError("payload_too_large", `The request body is over ${limit} bytes`);
  }
  const query = queryObject(search);
  let parsed: unknown;
  const hasBody = method !== "GET" && method !== "HEAD" && body !== undefined && body.length > 0;
  if (hasBody) {
    if (bodyMode(declaration) === "json") {
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        throw new ApiError("validation_failed", "The request body is not valid JSON");
      }
    } else {
      parsed = new Uint8Array(body);
    }
  }
  const schema = declaration.schema ?? {};
  const parts: [string, Record<string, unknown> | undefined, unknown][] = [
    ["params", schema.params, params],
    ["query", schema.query, query],
    ["body", schema.body, parsed],
  ];
  const problems: string[] = [];
  for (const [part, partSchema, value] of parts) {
    if (!partSchema) continue;
    const errors = validateRoutePart(`${key} ${part}`, partSchema, value);
    if (errors === null) throw new ApiError("internal", "The route's schema cannot be checked");
    problems.push(...errors.map((e) => `${part}${e.startsWith("/") ? e : ` ${e}`}`));
  }
  if (!schema.params) {
    for (const [name, value] of Object.entries(params)) {
      if (Buffer.byteLength(value) > 256) problems.push(`params/${name} is longer than 256 bytes`);
    }
  }
  if (problems.length > 0) {
    throw new ApiError("validation_failed", `Invalid request: ${problems.join("; ")}`);
  }
  return { params, query, ...(parsed !== undefined && { body: parsed }) };
}
