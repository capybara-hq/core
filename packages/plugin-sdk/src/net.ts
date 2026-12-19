import type {
  IdentityExchangeReference,
  IdentityExchangeResult,
  IdentityPolicyProbe,
} from "./identity.js";
import type { SecretReference } from "./secret-reference.js";

/**
 * Guarded outbound HTTP for URLs a person supplied (`ctx.net`).
 *
 * Rule: a request whose host comes from a person or from config an org admin or member can set (a
 * connector endpoint, an org-overridable base URL) goes through `ctx.net.fetch` with the org's
 * `orgId`, never the global `fetch`. A URL only the super admin sets goes through `ctx.net.fetch`
 * without `orgId` (`configUrlFetch` does both); when it is private, the super admin grants it to
 * the plugin as a `net.privateEndpoints` alias.
 */

/**
 * A `net.privateEndpoints` alias: at most 63 characters, lower-case letters and digits in words
 * joined by single hyphens, starting with a letter (`object-store`, `llm-gateway`). The same rule
 * names the alias in the kernel config (`net.privateEndpoints.<alias>`) and in a plugin's
 * `permissions.net.privateEndpoints` declaration; every such alias has an environment form
 * (`CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__…` for `object-store`), which a trailing or
 * doubled hyphen would not.
 */
export const PRIVATE_ENDPOINT_ALIAS_RE = /^(?=.{1,63}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** At most this many aliases in one extension's `permissions.net.privateEndpoints`. */
export const PRIVATE_ENDPOINT_DECLARATIONS_MAX = 10;

/**
 * `ctx.net.fetch`'s response body idle bound when the request states none (`opts.idleTimeoutMs`):
 * the longest wait for the next body chunk, in milliseconds.
 */
export const NET_IDLE_TIMEOUT_DEFAULT_MS = 300_000;

/** The largest `opts.idleTimeoutMs` `ctx.net.fetch` accepts, in milliseconds. */
export const NET_IDLE_TIMEOUT_MAX_MS = 2_147_483_647;

/**
 * Why `ctx.net` refused a request (the codes of the kernel's guarded client). The two upgrade codes
 * come from `ctx.net.websocket` / `ctx.net.upgrade` only: `egress.upgrade_limit` (a concurrency cap
 * on upgraded connections is reached: retry after closing one, or ask a super admin to raise
 * `net.upgrades`) and `egress.upgrade_isolated_unsupported` (an isolated extension cannot open
 * upgraded connections yet).
 */
export type NetDeniedCode =
  | "net.insecure_url"
  | "net.private_address"
  | "net.dns_failed"
  | "net.redirect"
  | "egress.proxy_unsupported"
  | "net.proxy_refused"
  | "egress.upgrade_limit"
  | "egress.upgrade_isolated_unsupported";

/**
 * The request was refused by the kernel's network rules; `message` is English and names `host`.
 * Detect it with {@link isNetDeniedError} (by `name`), never `instanceof`, which fails across
 * package copies. Map it to the plugin's own actionable error (a connector's `ToolError`, a
 * provider's `ModelError` of kind `invalid_request`).
 */
export class NetDeniedError extends Error {
  override readonly name = "NetDeniedError" as const;

  constructor(
    readonly code: NetDeniedCode,
    readonly host: string,
    message: string,
    /** The HTTP status of a refused redirect (`net.redirect`); absent for the other codes. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/** True for a {@link NetDeniedError} from any copy of the SDK or the kernel (checked by `name`). */
export function isNetDeniedError(e: unknown): e is NetDeniedError {
  if (typeof e !== "object" || e === null) return false;
  const o = e as Record<string, unknown>;
  return o.name === "NetDeniedError" && typeof o.code === "string" && typeof o.host === "string";
}

/**
 * Close codes the kernel chooses when it ends an upgraded connection itself: `1001` (going away:
 * the instance unloads, reloads or is disabled, the kernel shuts down, or the connection was idle),
 * `1008` (policy: a revocation, a byte or duration ceiling), `1009` (a message larger than the
 * deployment's `net.upgrades.maxMessageBytes`), `1011` (an internal error).
 */
export type KernelCloseCode = 1001 | 1008 | 1009 | 1011;

/** One message of an {@link ExtensionWebSocket}: text as a string, binary as bytes. */
export type ExtensionWebSocketData = string | Uint8Array;

/** The event an {@link ExtensionWebSocket} dispatches for a message. */
export interface ExtensionWebSocketMessageEvent {
  readonly type: "message";
  /** A string for a text frame; for a binary frame an `ArrayBuffer` or bytes per `binaryType`. */
  readonly data: string | ArrayBuffer | Uint8Array;
}

/** The event an {@link ExtensionWebSocket} dispatches when it closes. */
export interface ExtensionWebSocketCloseEvent {
  readonly type: "close";
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
}

/** The event an {@link ExtensionWebSocket} dispatches on an error (always followed by `close`). */
export interface ExtensionWebSocketErrorEvent {
  readonly type: "error";
  readonly error: Error;
  readonly message: string;
}

/** The event an {@link ExtensionWebSocket} dispatches once open (already open when resolved). */
export interface ExtensionWebSocketOpenEvent {
  readonly type: "open";
}

/** The events of an {@link ExtensionWebSocket}, by type. */
export interface ExtensionWebSocketEventMap {
  open: ExtensionWebSocketOpenEvent;
  message: ExtensionWebSocketMessageEvent;
  close: ExtensionWebSocketCloseEvent;
  error: ExtensionWebSocketErrorEvent;
}

/**
 * A WebSocket the kernel opened for the extension (`ctx.net.websocket`): a small, WHATWG-shaped
 * object, so a client library that takes a WebSocket class or factory can use it (`send`, `close`,
 * `readyState`, `protocol`, `binaryType`, `bufferedAmount`, `addEventListener` /
 * `removeEventListener` for `open`, `message`, `close`, `error`, and the `on…` properties), plus an
 * async iterator of the messages (text as a string, binary as `Uint8Array`) that ends when the
 * socket closes.
 *
 * It is already open when `ctx.net.websocket` resolves (no `open` event follows). Backpressure:
 * the kernel stops reading from the network while the extension does not consume (at most 1 MiB
 * read ahead); `send` queues at most 1 MiB not yet written to the network and throws past it (see
 * {@link ExtensionWebSocket.send}: Capybara's bounded backpressure, not the WHATWG semantics). The
 * kernel closes the socket itself with a {@link KernelCloseCode}.
 */
export interface ExtensionWebSocket extends AsyncIterable<ExtensionWebSocketData> {
  readonly url: string;
  /** The subprotocol the server chose among the requested ones, or `""`. */
  readonly protocol: string;
  /** Always `""`: the kernel negotiates no extension. */
  readonly extensions: string;
  /** `0` connecting, `1` open, `2` closing, `3` closed (the WHATWG values). */
  readonly readyState: 0 | 1 | 2 | 3;
  /** Bytes accepted by `send` and not yet written to the network. */
  readonly bufferedAmount: number;
  /** How binary messages reach `message` listeners (default `"arraybuffer"`). */
  binaryType: "arraybuffer" | "nodebuffer" | "blob";
  readonly CONNECTING: 0;
  readonly OPEN: 1;
  readonly CLOSING: 2;
  readonly CLOSED: 3;
  onopen: ((event: ExtensionWebSocketOpenEvent) => void) | null;
  onmessage: ((event: ExtensionWebSocketMessageEvent) => void) | null;
  onclose: ((event: ExtensionWebSocketCloseEvent) => void) | null;
  onerror: ((event: ExtensionWebSocketErrorEvent) => void) | null;
  /**
   * Sends one message. Unlike the WHATWG `WebSocket.send`, which buffers without limit, it throws
   * synchronously once more than 1 MiB is queued and not yet written to the network (Capybara's
   * backpressure rule): a producer awaits {@link ExtensionWebSocket.drain} or watches
   * `bufferedAmount` before sending more, rather than sending in a loop as browser code does. It
   * also throws when the socket is not open, and closes it (1009) for a message over
   * `net.upgrades.maxMessageBytes`.
   */
  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void;
  /** Resolves once everything sent so far is written to the network (or the socket closed). */
  drain(): Promise<void>;
  /** Closes with `code` (1000 or 3000-4999; default 1000) and an optional reason (≤ 123 bytes). */
  close(code?: number, reason?: string): void;
  addEventListener<K extends keyof ExtensionWebSocketEventMap>(
    type: K,
    listener: (event: ExtensionWebSocketEventMap[K]) => void,
    options?: { once?: boolean },
  ): void;
  removeEventListener<K extends keyof ExtensionWebSocketEventMap>(
    type: K,
    listener: (event: ExtensionWebSocketEventMap[K]) => void,
  ): void;
}

/** Options of `ctx.net.websocket`. */
export interface ExtensionWebSocketOptions {
  /** Requested subprotocols; the server must choose one of them when any is given. */
  protocols?: string | string[];
  /** Extra handshake headers (no `Host`, `Connection`, `Upgrade` or `Sec-WebSocket-*`). */
  headers?: RequestInit["headers"];
  /** The org the connection is made for, as for `fetch`. */
  orgId?: string;
  /** Authenticates the handshake to its reviewed HTTPS origin, as for `fetch`. */
  secretRef?: SecretReference;
  /** Aborts the handshake, then closes the open socket (code 1000). */
  signal?: AbortSignal;
  /**
   * A 3xx answer to the handshake: `"error"` (default) refuses it with `net.redirect`; `"follow"`
   * follows same-origin redirects only, at most 3 hops, each authorized, resolved, checked and
   * pinned again. A redirect to another origin is always refused with `net.redirect` (as RFC 6455
   * clients do not follow handshake redirects): headers, subprotocols and credentials never reach
   * another origin. Connect to that origin directly if it is the intended endpoint.
   */
  redirect?: "follow" | "error";
}

/**
 * The byte duplex of an HTTP/1.1 upgrade answered `101 Switching Protocols`. Writes do not queue in
 * the kernel: each `write` resolves once the network accepted the bytes (after the byte bucket's
 * wait), so a writer awaiting its writes is bounded.
 */
export interface ExtensionDuplex {
  /** Bytes from the server (the kernel reads at most 1 MiB ahead of the extension). */
  readonly readable: ReadableStream<Uint8Array>;
  /** Bytes to the server; each write resolves once the network accepted it. */
  readonly writable: WritableStream<Uint8Array>;
  /** Ends the connection (idempotent). */
  close(): void;
  /** Resolves with the reason once the connection is closed, by either side or the kernel. */
  readonly closed: Promise<{ code: number; reason: string }>;
}

/** The request of `ctx.net.upgrade`. */
export interface ExtensionUpgradeInit {
  /** The `Upgrade` token (e.g. `"tcp"`); `websocket` is `ctx.net.websocket`'s. */
  protocol: string;
  /** Default `GET`. */
  method?: string;
  headers?: RequestInit["headers"];
  /** A request body of at most 64 KiB, sent before the switch. */
  body?: string | Uint8Array;
  orgId?: string;
  secretRef?: SecretReference;
  signal?: AbortSignal;
  /** As for {@link ExtensionWebSocketOptions.redirect}. */
  redirect?: "follow" | "error";
}

/** The answer of `ctx.net.upgrade`: `socket` only on `101`. */
export interface ExtensionUpgradeResult {
  status: number;
  headers: Headers;
  socket?: ExtensionDuplex;
}

/** A device Engine request. The broker owns all HTTP headers and framing. */
export interface DeviceEngineRequest {
  /** Defaults to GET. Only the method admitted for the path is accepted. */
  method?: "GET" | "POST" | "DELETE";
  /** A JSON object encoded as text, only for operations that accept one. */
  body?: string;
  signal?: AbortSignal;
}

/** A POST to start an exec with a TCP upgrade. */
export interface DeviceEngineUpgrade {
  /** The JSON exec start options. */
  body: string;
  signal?: AbortSignal;
}

/** A named, operator-configured Engine. Paths start with the configured API version
 * (e.g. /v1.44). Neither method follows redirects or accepts an endpoint or credentials.
 * Each operation requires a live grant and verified Engine identity. */
export interface DeviceEngineClient {
  /** An allowed HTTP operation. Identity probes are private to the kernel. */
  fetch(path: string, init?: DeviceEngineRequest): Promise<Response>;
  /** Only POST /v1.N/exec/{id}/start with Upgrade: tcp. */
  upgrade(path: string, init: DeviceEngineUpgrade): Promise<ExtensionUpgradeResult>;
}

/**
 * `ctx.net`: the kernel's guarded HTTP client, no permission needed. It needs a kernel that ships
 * it: a plugin that calls it raises its manifest's minimum `sdk` to the SDK release that added it.
 */
export interface ExtensionNet {
  /** Requires a matching permissions.net.deviceEngine declaration. Only available in
   * process. Raise the manifest minimum SDK before relying on this optional API. */
  deviceEngine?(name: string): DeviceEngineClient;
  /** Redeems the current isolated identity callback's approved OAuth transaction. */
  exchangeIdentity?(exchange: IdentityExchangeReference): Promise<IdentityExchangeResult>;
  /**
   * Isolated identity sources only, inside a setup check: the kernel checks the reviewed identity
   * policy with the client credentials it holds, under the same review key as the sign-in exchange.
   * It posts a fixed invalid code (and a fixed `.invalid` redirect URI, so no token can be issued) to
   * the policy's `tokenUrl`, and for an OpenID Connect policy compares the provider's OpenID
   * configuration with the policy. It takes no argument (both destinations come from the policy),
   * is rate limited per revision (`rate_limited`), and answers only statuses and closed codes.
   */
  probeIdentityPolicy?(): Promise<IdentityPolicyProbe>;
  /**
   * The global `fetch` signature with the kernel's network rules applied: https only, except plain
   * http to an origin `http://host:port` a super admin allowed for `opts.orgId`, and to loopback
   * under the kernel's tests-only `net.allowInsecureLoopback`; private, loopback and link-local
   * addresses refused (link-local always), the address checked when the connection is made (no
   * DNS-rebinding window); the deployment's egress proxy honoured. An http URL to a host the org
   * allows only as a hostname entry (https only) is refused with a message that names the
   * `http://host:port` origin entry which would allow it. Redirects
   * are never followed: with `redirect: "manual"` a 3xx response is returned as is, otherwise a 3xx
   * rejects with `net.redirect`. Bodies stream; no size cap. `init.signal` is combined with
   * `ctx.signal`.
   *
   * `opts.idleTimeoutMs` bounds the wait for the next response body chunk, for this request only
   * (default {@link NET_IDLE_TIMEOUT_DEFAULT_MS}, 300 s; at most 2147483647): a body silent for
   * longer fails with a transport error. A long-lived stream (server-sent events, a streamed
   * connection) states its own bound, or `0` for none, which is accepted only together with an
   * `init.signal` the caller aborts: without one the request is refused before any I/O, so no
   * request is ever unbounded by accident. A model provider's stream inherits the model's idle
   * bound from the kernel when it states none.
   *
   * `opts.orgId` is the org the request is made for (e.g. `ConnectorOpenArgs.orgId`): only then may
   * the target be one of the internal endpoints a super admin allowed for that org. Without it
   * (the platform's own endpoints) public addresses are reachable, plus the `net.privateEndpoints`
   * aliases a super admin granted to this plugin. `opts.secretRef` authenticates a single
   * request to its reviewed HTTPS origin. Obtain the reference through `ctx.secrets.reference` or
   * `ctx.secrets.configReference`, or, in a connector, from `ConnectorOpenArgs.auth()` (with
   * `opts.orgId`; the kernel attaches the connection's headers and query parameters for one of the
   * endpoint's credential origins, over https or an http origin the org allows). A reference is
   * spent by its request, whatever the outcome. Credentialed requests refuse all redirects, and the
   * credential is removed from a response that reflects it.
   * A network refusal rejects with {@link NetDeniedError}.
   */
  fetch(
    url: string,
    init?: RequestInit,
    opts?: { orgId?: string; secretRef?: SecretReference; idleTimeoutMs?: number },
  ): Promise<Response>;
  /**
   * Opens a WebSocket (`wss:`; `ws:` only where `fetch` admits plain http) under the same rules
   * as `fetch`: the destination is authorized before any I/O (with `opts.orgId` the org's allowed
   * internal endpoints; without it public addresses, or a `net.privateEndpoints` alias granted to
   * this plugin whose `operations` include `websocket`), resolved once and the socket pinned to the
   * checked addresses, link-local and metadata addresses always refused, the egress proxy honoured.
   * The handshake checks the `101` answer, `Sec-WebSocket-Accept` and the subprotocol; it times out
   * after `net.upgrades.handshakeTimeoutMs`. Redirects: same-origin only, on request (see
   * {@link ExtensionWebSocketOptions.redirect}).
   *
   * The socket belongs to this extension instance: it closes on `opts.signal`, `close()`,
   * `ctx.signal` (unload, reload, disable: `1001`), a revocation of the network permission or the
   * private endpoint grant (`1008`), a message over `net.upgrades.maxMessageBytes` (`1009`), the
   * idle timeout (the kernel pings, so a live quiet connection is not idle) and the alias ceilings.
   * Concurrency caps (per instance and org, per extension, per org) refuse a new socket with
   * `egress.upgrade_limit`. Isolated extensions get `egress.upgrade_isolated_unsupported`.
   *
   * Optional: a kernel older than the SDK release that added it does not provide it; raise the
   * manifest's minimum `sdk` before relying on it.
   */
  websocket?(url: string, opts?: ExtensionWebSocketOptions): Promise<ExtensionWebSocket>;
  /**
   * An HTTP/1.1 request with `Connection: Upgrade` and `Upgrade: <init.protocol>` (`https:`;
   * `http:` where `fetch` admits it), checked like {@link ExtensionNet.websocket}; a private
   * endpoint alias must list `upgrade` in its `operations` and the token in its `upgradeTokens`.
   * On `101` the answer carries a byte duplex with the same lifetime, caps and close rules as a
   * WebSocket; any other status is returned without a socket (its body discarded).
   *
   * Optional, like `websocket`.
   */
  upgrade?(url: string, init: ExtensionUpgradeInit): Promise<ExtensionUpgradeResult>;
}
