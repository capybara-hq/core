import type { UiRole } from "./ui.js";

/**
 * Who may call an extension route (declared per route in `permissions.http`, enforced by the
 * kernel before the handler runs and before the body is read):
 *
 * - `public`: anyone; unsafe methods are rate-limited per client IP. Mounted at
 *   `/plugins/<name><path>`.
 * - `embed`: the holder of an embed token (see `ctx.ui`); path under `/ui/`. Mounted at
 *   `/plugins/<name><path>`.
 * - `member` / `admin`: an org member (admin: org admin and up) with a personal access token.
 *   Mounted at `/plugins/<name>/orgs/:orgId<path>`.
 */
export const HTTP_ACCESS = ["public", "embed", "member", "admin"] as const;
export type HttpAccess = (typeof HTTP_ACCESS)[number];

export const HTTP_METHODS = ["GET", "POST", "PUT", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** How the kernel reads a request body: parsed `json` (the default with `schema.body`) or `raw` bytes. */
export const HTTP_BODY_MODES = ["json", "raw"] as const;
export type HttpBodyMode = (typeof HTTP_BODY_MODES)[number];
/**
 * `unary`: one bounded response; `stream`: a streamed body (SSE, chunked); `websocket`: a GET that
 * upgrades to a kernel-owned WebSocket (the handler gets a {@link RouteSocket}).
 */
export const HTTP_RESPONSE_MODES = ["unary", "stream", "websocket"] as const;
export type HttpResponseMode = (typeof HTTP_RESPONSE_MODES)[number];

/** The largest request body a route may accept (and the default). */
export const HTTP_REQUEST_BYTES_MAX = 1024 * 1024;
/** The largest unary response a route may send (and the default). */
export const HTTP_RESPONSE_BYTES_MAX = 16 * 1024 * 1024;
/** The longest declared path. */
export const HTTP_PATH_MAX = 256;
/** At most this many extra request headers per route. */
export const HTTP_HEADERS_MAX = 16;

/** Request headers every route receives (when the request has them). */
export const HTTP_DEFAULT_REQUEST_HEADERS: readonly string[] = [
  "accept",
  "accept-language",
  "content-type",
  "content-length",
  "user-agent",
  "if-none-match",
  "if-modified-since",
];

/**
 * Request headers a route may never declare: credentials, the host, forwarding and proxy
 * information, kernel headers and hop-by-hop headers stay with the kernel.
 */
export function isPrivilegedRequestHeader(name: string): boolean {
  return (
    [
      "cookie",
      "authorization",
      "host",
      "forwarded",
      "x-real-ip",
      "connection",
      "keep-alive",
      "te",
      "trailer",
      "transfer-encoding",
      "upgrade",
      "via",
    ].includes(name) ||
    name.startsWith("x-forwarded-") ||
    name.startsWith("proxy-") ||
    name.startsWith("x-capybara-") ||
    name.startsWith("sec-websocket-")
  );
}

/** What the kernel validates before the handler (JSON Schema, the isolated tool-input subset). */
export interface HttpRouteSchema {
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
}

/**
 * One entry of `permissions.http`: the route the kernel serves and checks. Its permission key (and
 * so approval) is `permissions.http.<access>:<METHOD> <path>`: changing `access` needs a review.
 * The other fields are bound to the revision, enforced by the kernel and shown in the review, but
 * require no approval of their own.
 */
export interface HttpPermission {
  method: HttpMethod;
  /**
   * Relative to the mount: static segments, `:name` parameters (a whole segment each) and at most
   * one final `*`; no `.` / `..` segments, `//`, `\`, `%` or non-ASCII.
   */
  path: string;
  access: HttpAccess;
  /** Validated by the kernel before the handler runs: a failure is 400 `validation_failed`. */
  schema?: HttpRouteSchema;
  /** `json` (default when `schema.body` is set) or `raw` (exact bytes, e.g. a webhook signature). */
  body?: HttpBodyMode;
  /** Request headers forwarded beyond {@link HTTP_DEFAULT_REQUEST_HEADERS}; never a privileged one. */
  headers?: string[];
  /**
   * Lower only. Bytes: at most {@link HTTP_REQUEST_BYTES_MAX} / {@link HTTP_RESPONSE_BYTES_MAX}.
   * The rest (plan task 3.2b) are capped by the deployment's `extensionHost.routes` ceilings (a
   * higher declared value is logged at load, and the ceiling applies): `perMinute` (requests or
   * upgrades per caller
   * per route), `concurrent` (open streams or sockets per caller per route, per replica),
   * `streamSeconds` (a stream's or socket's longest life), `messageBytes` and
   * `messagesPerSecond` (WebSocket).
   */
  limits?: {
    requestBytes?: number;
    responseBytes?: number;
    perMinute?: number;
    concurrent?: number;
    streamSeconds?: number;
    messageBytes?: number;
    messagesPerSecond?: number;
  };
  /** `unary` (default), `stream` or `websocket` (GET only). */
  response?: HttpResponseMode;
  /**
   * Required on `access: "embed"` routes, refused on every other (plan task 3.2c): the ids of this
   * manifest's `kind: "embed"` contributions whose pages call the route, at most
   * {@link HTTP_SURFACES_MAX}. The kernel accepts an embed ticket here only when it was minted
   * for one of them.
   */
  surfaces?: string[];
}

/** The most embed surfaces one route may name. */
export const HTTP_SURFACES_MAX = 16;

/** A route's handler ID: exactly `METHOD path` as declared. */
export function routeKey(route: Pick<HttpPermission, "method" | "path">): string {
  return `${route.method} ${route.path}`;
}

/** What the kernel validated for a request, passed to the handler as its third argument. */
export interface RouteInput {
  /** The path parameters, validated against `schema.params` (strings without one). */
  params: Record<string, unknown>;
  /** The query, validated against `schema.query` when declared. */
  query: Record<string, unknown>;
  /** The parsed JSON body (`body: "json"`), the exact bytes (`raw`), or undefined without a body. */
  body?: unknown;
}

/**
 * A route handler: the Web request, the verified caller and the validated input. `req.url` has a
 * fixed origin (`https://extension.invalid`), never the client's `Host`: build external links from
 * config, not from `req.url`.
 */
export type RouteHandler = (
  req: Request,
  caller: RouteCaller,
  input: RouteInput,
) => Promise<Response>;

/** A WebSocket message: text, or binary bytes. */
export type RouteSocketMessage = string | Uint8Array;

/**
 * The socket of a `websocket` route, owned by the kernel. The kernel enforces the route's
 * `messageBytes` and `messagesPerSecond` both ways, pings the client and closes the socket at its
 * longest life (`streamSeconds`, or an embed token's expiry), when the route stops being served or
 * at shutdown. Close codes the kernel sends: 1009 (a message over `messageBytes`), 1008 (over
 * `messagesPerSecond`, a client that does not read, or the route no longer served: revoked,
 * replaced or withdrawn), 1001 (life over, shutdown), 1011 (the handler failed).
 */
export interface RouteSocket {
  /** Sends a message; one over the route's `messageBytes` closes the socket (1009) instead. */
  send(message: RouteSocketMessage): void;
  /** Closes the socket: `code` 1000 (default) or 3000–4999. */
  close(code?: number, reason?: string): void;
  /** Called for each client message, in order. */
  onMessage(listener: (message: RouteSocketMessage) => void): void;
  /** Called once when the socket has closed, by either side. */
  onClose(listener: (code: number, reason: string) => void): void;
  /** Aborted when the socket closes. */
  readonly signal: AbortSignal;
}

/**
 * The handler of a `websocket` route: called once the kernel accepted the upgrade (the access,
 * rate and concurrency checks ran before it), with the socket, the Web request, the verified
 * caller and the validated input. The socket stays open until either side closes it.
 */
export type SocketHandler = (
  socket: RouteSocket,
  req: Request,
  caller: RouteCaller,
  input: RouteInput,
) => void | Promise<void>;

/** What `ctx.http.registerRouter` binds to a `websocket` route. */
export interface RouteSocketHandler {
  websocket: SocketHandler;
}

const PARAM_SEGMENT = /^:[A-Za-z_][A-Za-z0-9_]*$/;
const STATIC_SEGMENT = /^[A-Za-z0-9._~-]*$/;
const ROUTE_KEYS = new Set([
  "method",
  "path",
  "access",
  "schema",
  "body",
  "headers",
  "limits",
  "response",
  "surfaces",
]);

function checkRouteHeaders(headers: unknown, label: string, problems: string[]): void {
  if (headers === undefined) return;
  if (!Array.isArray(headers) || headers.length > HTTP_HEADERS_MAX) {
    problems.push(`${label} headers must be a list of at most ${HTTP_HEADERS_MAX} names`);
    return;
  }
  for (const header of headers) {
    if (typeof header !== "string" || !/^[a-z0-9-]{1,64}$/.test(header)) {
      problems.push(`${label} header "${String(header)}" must be a lower-case header name`);
    } else if (isPrivilegedRequestHeader(header)) {
      problems.push(`${label} may not receive the privileged header "${header}"`);
    }
  }
}

function checkRouteLimits(
  limits: HttpPermission["limits"],
  label: string,
  problems: string[],
): void {
  if (limits === undefined) return;
  const {
    requestBytes,
    responseBytes,
    perMinute,
    concurrent,
    streamSeconds,
    messageBytes,
    messagesPerSecond,
    ...rest
  } = limits as Record<string, unknown>;
  if (Object.keys(rest).length > 0) problems.push(`${label} limits has unknown fields`);
  for (const [name, value, max] of [
    ["requestBytes", requestBytes, HTTP_REQUEST_BYTES_MAX],
    ["responseBytes", responseBytes, HTTP_RESPONSE_BYTES_MAX],
    ["perMinute", perMinute, 100_000],
    ["concurrent", concurrent, 1_000],
    ["streamSeconds", streamSeconds, 86_400],
    ["messageBytes", messageBytes, HTTP_REQUEST_BYTES_MAX],
    ["messagesPerSecond", messagesPerSecond, 1_000],
  ] as const) {
    if (
      value !== undefined &&
      (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max)
    ) {
      problems.push(`${label} limits.${name} must be a whole number from 1 to ${max}`);
    }
  }
}

function checkRouteSurfaces(route: HttpPermission, label: string, problems: string[]): void {
  // which embed surfaces may call it (plan task 3.2c); `embedSurfaceProblems` checks the ids
  // against the manifest's contributions
  if (route.access === "embed") {
    const surfaces = route.surfaces as unknown;
    if (
      !Array.isArray(surfaces) ||
      surfaces.length === 0 ||
      surfaces.length > HTTP_SURFACES_MAX ||
      surfaces.some((s) => typeof s !== "string" || s === "" || s.length > 100) ||
      new Set(surfaces).size !== surfaces.length
    ) {
      problems.push(
        `${label} is an embed route and must list the embed contributions that call it in surfaces (1 to ${HTTP_SURFACES_MAX} distinct ids)`,
      );
    }
  } else if (route.surfaces !== undefined) {
    problems.push(`${label} declares surfaces, which only an embed route may`);
  }
}

function checkRouteSchema(route: HttpPermission, label: string, problems: string[]): void {
  if (route.schema === undefined) return;
  const schema = route.schema as Record<string, unknown>;
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    problems.push(`${label} schema must be an object`);
    return;
  }
  for (const [part, value] of Object.entries(schema)) {
    if (!["params", "query", "body"].includes(part)) {
      problems.push(`${label} schema has an unknown part "${part}"`);
    } else if (typeof value !== "object" || value === null || Array.isArray(value)) {
      problems.push(`${label} schema.${part} must be a JSON Schema object`);
    }
  }
  if (schema.body !== undefined && route.method === "GET") {
    problems.push(`${label} is a GET and takes no body schema`);
  }
  if (schema.body !== undefined && route.body === "raw") {
    problems.push(`${label} has a raw body and takes no body schema`);
  }
}

function checkSingleRoute(
  route: HttpPermission,
  shapes: Map<string, string>,
  problems: string[],
): void {
  const key = routeKey(route);
  const label = `permissions.http route "${key}"`;
  for (const field of Object.keys(route)) {
    if (!ROUTE_KEYS.has(field)) problems.push(`${label} has an unknown field "${field}"`);
  }
  problems.push(...pathProblems(route.path).map((p) => `${label} ${p}`));
  // the same shape with other parameter names would match the same requests
  const shape = `${route.method} ${route.path
    .split("/")
    .map((segment) => (segment.startsWith(":") || segment === "*" ? ":" : segment))
    .join("/")}`;
  const other = shapes.get(shape);
  if (other !== undefined) problems.push(`${label} is ambiguous with "${other}"`);
  else shapes.set(shape, key);
  checkRouteHeaders(route.headers, label, problems);
  checkRouteLimits(route.limits, label, problems);
  if (route.body !== undefined && !(HTTP_BODY_MODES as readonly string[]).includes(route.body)) {
    problems.push(`${label} body must be json or raw`);
  }
  if (
    route.response !== undefined &&
    !(HTTP_RESPONSE_MODES as readonly string[]).includes(route.response)
  ) {
    problems.push(`${label} response must be unary, stream or websocket`);
  }
  if (route.response === "websocket" && route.method !== "GET") {
    problems.push(`${label} is a websocket route and must be a GET`);
  }
  checkRouteSurfaces(route, label, problems);
  checkRouteSchema(route, label, problems);
}

/**
 * The problems of declared routes beyond their basic shape: unknown fields, path patterns
 * (escapes, mixed or misplaced parameters and wildcards), ambiguous patterns, headers, limits,
 * schemas and body modes. Shared by the SDK validator, `capybara-plugin check` and kernel
 * admission.
 */
export function httpRouteProblems(routes: readonly HttpPermission[]): string[] {
  const problems: string[] = [];
  const shapes = new Map<string, string>();
  for (const route of routes) checkSingleRoute(route, shapes, problems);
  return problems;
}

/** The problems of one route path pattern (empty when it is valid). */
export function pathProblems(path: string): string[] {
  const problems: string[] = [];
  if (path.length > HTTP_PATH_MAX) problems.push(`path is longer than ${HTTP_PATH_MAX} bytes`);
  if (!/^\/[\x21-\x7e]*$/.test(path)) {
    problems.push("path must start with / and contain only printable ASCII");
    return problems;
  }
  if (path.includes("%") || path.includes("\\") || path.includes("//")) {
    problems.push("path must not contain %, \\ or //");
  }
  const segments = path.slice(1).split("/");
  for (const [index, segment] of segments.entries()) {
    if (segment === "." || segment === "..")
      problems.push("path must not contain . or .. segments");
    else if (segment === "*") {
      if (index !== segments.length - 1) problems.push("path may only end with a * wildcard");
    } else if (segment.startsWith(":")) {
      if (!PARAM_SEGMENT.test(segment)) problems.push(`parameter "${segment}" is not a :name`);
    } else if (!STATIC_SEGMENT.test(segment)) {
      problems.push(
        `segment "${segment}" mixes a parameter or wildcard with text, or has other characters`,
      );
    }
  }
  return problems;
}

/**
 * The caller the kernel resolved for a route, passed to the handler as its second argument.
 * Trust only this (`caller.orgId`, never an org id in the body or query).
 */
export type RouteCaller =
  | { access: "public" }
  | {
      access: "embed";
      scope: "org";
      orgId: string;
      accountId: string;
      role: UiRole;
      contribution: string;
      conversationId?: string;
      /**
       * A skill file previewer's token (`OrgEmbedClaims.skillFile`): the skill, version and path;
       * no conversation.
       */
      skillFile?: { skillId: string; version: number; path: string };
      /** The token's expiry (Unix seconds): a long-lived response (SSE) ends by then. */
      exp: number;
      config: unknown;
    }
  | {
      access: "embed";
      scope: "platform";
      accountId: string;
      role: "superAdmin";
      contribution: string;
      /** The token's expiry (Unix seconds): a long-lived response (SSE) ends by then. */
      exp: number;
    }
  | {
      /** A share page's `file.preview` embed: no account, no role. */
      access: "embed";
      scope: "share";
      orgId: string;
      shareId: string;
      contribution: string;
      /** The token's expiry (Unix seconds): a long-lived response (SSE) ends by then. */
      exp: number;
      config: unknown;
    }
  | {
      access: "member" | "admin";
      orgId: string;
      accountId: string;
      role: UiRole;
      config: unknown;
    };
