import type { LookupAddress } from "node:dns";
import { isIP, type Socket } from "node:net";
import {
  Agent,
  buildConnector,
  Dispatcher,
  FormData as UndiciFormData,
  fetch as undiciFetch,
} from "undici";
import { type NetFetchTrace, netFetchTrace, netTraceClock } from "./fetch-trace.js";
import { bypassesProxy, proxyAgent } from "./proxy.js";
import {
  checkPublicAddresses,
  hostEntryExempts,
  isLinkLocalAddress,
  isLoopbackHost,
  type LookupFn,
  NetDeniedError,
  type NetPolicy,
  normalizeHost,
  resolvePublic,
} from "./public-address.js";

/**
 * `fetch` for URLs that come from a marketplace or an admin (spec §5.1):
 * - https only; plain http only for a loopback host under `allowInsecureLoopback` (testing), or
 *   to exactly a `trustedOrigins` origin the admin configured as http (an internal npm registry);
 * - the host is resolved once by {@link resolvePublic} and the connection goes to the checked
 *   addresses: an undici `Agent` whose `connect.lookup` answers only those addresses,
 *   so there is no second DNS lookup (no rebinding), while the Host header and TLS SNI keep the
 *   original hostname. Standalone callers use one agent per request;
 * - proxied HTTPS targets pass local address checks before hostname CONNECT unless the platform
 *   delegates DNS to the proxy. The proxy must also check its own answers. Loopback, noProxy,
 *   private host grants and reviewed private endpoint aliases stay direct and pinned;
 * - redirects are never followed: a 3xx (other than 304) is {@link NetDeniedError} `net.redirect`,
 *   or, with `redirects: "return"`, returned to the caller as is (its body unread);
 * - with `maxBytes`, a declared or streamed body over the limit is {@link NetBodyTooLargeError}.
 */

/** The response body is larger than `maxBytes`. */
export class NetBodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`the response is larger than ${maxBytes} bytes`);
    this.name = "NetBodyTooLargeError";
  }
}

type PinnedLookup = (
  hostname: string,
  options: { all?: boolean },
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
) => void;

/** A `net.connect` lookup that answers only the checked addresses, whatever the hostname. */
export function pinnedLookup(ips: readonly string[]): PinnedLookup {
  const all: LookupAddress[] = ips.map((address) => ({
    address,
    family: isIP(address) === 6 ? 6 : 4,
  }));
  return (_hostname, options, callback) => {
    if (options.all) callback(null, all);
    else callback(null, all[0]?.address ?? "", all[0]?.family ?? 4);
  };
}

/**
 * An undici dispatcher whose connections go only to `ips` (already checked), whatever the URL's
 * hostname; the hostname still names the Host header and TLS SNI. One agent per download.
 */
export function pinnedAgent(
  ips: string[],
  tls: {
    ca?: string | string[];
    allowH2?: boolean;
    connections?: number;
    signal?: AbortSignal;
    /**
     * Tests only (the isolation test seam's `hostname:port` mapping): connect to this port
     * instead of the URL's; the Host header and TLS SNI still name the URL's host.
     */
    port?: number;
  } = {},
): Agent {
  const options = { lookup: pinnedLookup(ips), ...(tls.ca !== undefined && { ca: tls.ca }) };
  const signal = tls.signal;
  // A traced brokered fetch (#1519 diagnostics) takes the equivalent connector below, which counts
  // the sockets it opens; otherwise a new socket would read as a reused one.
  const traced = netFetchTrace() !== undefined;
  if (!signal && tls.port === undefined && !traced) {
    return new Agent({
      ...(tls.allowH2 && { allowH2: true, connections: tls.connections ?? 1 }),
      connect: options as never,
    });
  }
  const connect = buildConnector({
    ...options,
    // Unset, undici offers h2 and http/1.1 over TLS: the traced connector keeps that default, so a
    // traced https call negotiates what the untraced one would.
    allowH2: tls.allowH2 ?? (signal !== undefined || traced),
  } as never);
  const port = tls.port === undefined ? undefined : String(tls.port);
  return new Agent({
    ...(tls.allowH2 && { allowH2: true, connections: tls.connections ?? 1 }),
    connect(opts, done) {
      const target = port === undefined ? opts : { ...opts, port };
      // Diagnostics only (#1519): a socket opened for a traced brokered fetch counts on it.
      const trace = netFetchTrace();
      const callback = trace ? tracedConnect(trace, done) : done;
      if (!signal) {
        connect(target, callback);
        return;
      }
      let socket: Socket | undefined;
      let connected = false;
      const stop = () => socket?.destroy(new Error("Egress client retired"));
      socket = connect(target, (...args) => {
        connected = true;
        signal.removeEventListener("abort", stop);
        callback(...args);
      }) as unknown as Socket;
      if (signal.aborted) stop();
      else if (!connected) signal.addEventListener("abort", stop, { once: true });
    },
  });
}

type ConnectCallback = Parameters<buildConnector.connector>[1];

/** Counts a socket the connector opened (TCP and TLS) on the traced fetch. */
function tracedConnect(trace: NetFetchTrace, callback: ConnectCallback): ConnectCallback {
  const began = netTraceClock();
  return ((error: Error | null, socket: unknown) => {
    if (error === null) {
      trace.connects++;
      trace.connectMs += netTraceClock() - began;
    }
    (callback as (error: Error | null, socket: unknown) => void)(error, socket);
  }) as ConnectCallback;
}

/**
 * Marks when undici wrote the traced fetch's request on a socket and when its response headers
 * arrived; a request written without a socket opened since its dispatch went on a reused one.
 */
function tracedDispatcher(inner: Dispatcher, trace: NetFetchTrace): Dispatcher {
  return new InterceptedDispatcher(inner, (dispatch) => (options, handler) => {
    const opened = trace.connects;
    return dispatch(options, {
      ...handler,
      onRequestStart(controller, context) {
        trace.requestStartedAt ??= netTraceClock();
        if (trace.connects === opened) trace.reused++;
        handler.onRequestStart?.call(this, controller, context);
      },
      onResponseStart(controller, statusCode, headers, statusMessage) {
        trace.headersAt ??= netTraceClock();
        handler.onResponseStart?.call(this, controller, statusCode, headers, statusMessage);
      },
    });
  });
}

type DispatchFn = Dispatcher["dispatch"];

/**
 * `inner` behind one interceptor, like `inner.compose(interceptor)`, which returns a Proxy whose
 * every property read goes through a trap: egress wraps a dispatcher per request, so a plain
 * object keeps that cheap. Only `dispatch` is forwarded (what fetch calls); never close it.
 */
export class InterceptedDispatcher extends Dispatcher {
  private readonly intercepted: DispatchFn;

  constructor(inner: Dispatcher, interceptor: (dispatch: DispatchFn) => DispatchFn) {
    super();
    this.intercepted = interceptor(inner.dispatch.bind(inner));
  }

  override dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    return this.intercepted(options, handler);
  }
}

/** The origin of a configured URL; null when it does not parse (it then trusts nothing). */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

function capBody(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) controller.error(new NetBodyTooLargeError(maxBytes));
        else controller.enqueue(chunk);
      },
    }),
  );
}

/** See {@link SafeFetchOptions.testResolution}. */
export type TestResolution = {
  /** A normalized hostname -> its addresses, for every port of that hostname. */
  hosts: ReadonlyMap<string, readonly string[]>;
  /**
   * `<normalized hostname>:<port>` -> one address and port, for that origin only (a fake on a
   * random port standing in for a reviewed origin, usually on 443). Takes precedence over `hosts`.
   */
  ports?: ReadonlyMap<string, { address: string; port: number }>;
  ca?: string;
};

/** Where a mapped origin connects: the checked addresses, and the port when it is redirected. */
export type TestResolvedRoute = { ips: string[]; port?: number };

/** The port a URL connects to: its explicit port, else the scheme's default. */
export function urlPort(url: URL): number {
  if (url.port !== "") return Number(url.port);
  return url.protocol === "http:" ? 80 : 443;
}

const refuseTestResolution = (host: string): never => {
  throw new NetDeniedError(
    "net.private_address",
    host,
    `The test resolution of ${host} is refused.`,
  );
};

/**
 * Where a {@link TestResolution} maps `host` on `port`, checked; undefined for an unmapped origin.
 * A `host:port` entry wins over a hostname entry; another port of a host mapped only by port is
 * unmapped. A mapping to no address or to a link-local one is refused like DNS.
 */
export function testResolvedRoute(
  resolution: TestResolution | undefined,
  host: string,
  port: number,
): TestResolvedRoute | undefined {
  const exact = resolution?.ports?.get(`${host}:${port}`);
  if (exact !== undefined) {
    if (isIP(exact.address) === 0 || isLinkLocalAddress(exact.address)) refuseTestResolution(host);
    return { ips: [exact.address], port: exact.port };
  }
  const mapped = resolution?.hosts.get(host);
  if (mapped === undefined) return undefined;
  if (mapped.length === 0 || mapped.some((a) => isIP(a) === 0 || isLinkLocalAddress(a))) {
    refuseTestResolution(host);
  }
  return { ips: [...mapped] };
}

const PORT_KEY = /^(.+):([0-9]{1,5})$/;
/**
 * A DNS hostname (the testing harness checks the same shape): no IP literal, bracketed IPv6
 * (`[::1]`), port or other punctuation in a seam key's host part.
 */
const SEAM_HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const seamHostname = (host: string) => SEAM_HOSTNAME.test(host) && isIP(host) === 0;

/**
 * The {@link TestResolution} of the isolation test seam's `net` (`KERNEL_ISOLATION_TEST_SEAMS`,
 * tests only): a `hostname` key (a DNS name: no IP literal, no bracketed IPv6) takes a list of IP
 * literals, a `hostname:port` key one
 * `{ address, port }` with an IP-literal address and ports 1-65535. Anything else throws, so a
 * malformed seam never starts a kernel.
 */
export function testResolutionOf(
  entries: Readonly<Record<string, readonly string[] | { address: string; port: number }>>,
  ca?: string,
): TestResolution {
  const hosts = new Map<string, readonly string[]>();
  const ports = new Map<string, { address: string; port: number }>();
  const validPort = (n: number) => Number.isInteger(n) && n >= 1 && n <= 65_535;
  for (const [key, target] of Object.entries(entries)) {
    const byPort = PORT_KEY.exec(key);
    if (Array.isArray(target)) {
      if (byPort !== null || !seamHostname(key)) {
        throw new Error(`Test resolution ${key}: a list of addresses needs a hostname key`);
      }
      if (target.length === 0 || target.some((a) => isIP(a) === 0)) {
        throw new Error(`Test resolution ${key}: map it to one or more IP literals`);
      }
      hosts.set(normalizeHost(key), [...target]);
      continue;
    }
    const { address, port } = target as { address: string; port: number };
    const host = byPort?.[1];
    const keyPort = Number(byPort?.[2]);
    if (host === undefined || !seamHostname(host) || !validPort(keyPort)) {
      throw new Error(
        `Test resolution ${key}: an { address, port } target needs a hostname:port key`,
      );
    }
    if (isIP(address) === 0 || !validPort(port)) {
      throw new Error(`Test resolution ${key}: map it to an IP literal and a port 1-65535`);
    }
    ports.set(`${normalizeHost(host)}:${keyPort}`, { address, port });
  }
  return { hosts, ...(ports.size > 0 && { ports }), ...(ca !== undefined && { ca }) };
}

/**
 * Routing material that has passed the same checks as an ordinary safe fetch. `port` is set only
 * by the isolation test seam's `hostname:port` mapping: connect there instead of the URL's port.
 */
export type CheckedFetchRoute = { ips: string[]; proxyUrl?: string; port?: number };

export type SafeFetchOptions = {
  /** Host-only payload counts on the wire, before response decompression. */
  onRequestBytes?: (bytes: number) => void;
  onResponseBytes?: (bytes: number) => void;
  /** Host-only: the response body ended or failed on the wire (once, after its last byte count). */
  onResponseSettled?: () => void;
  /** Host-only dispatcher owner. The caller releases it after consuming the body. */
  acquireDispatcher?: (route: CheckedFetchRoute) => Dispatcher;
  /**
   * Host-only: wraps the response body once every check has passed, so the returned Response is
   * the only one built around it. Not called for a response without a body, or when a check
   * refuses the response (its body is then cancelled).
   */
  wrapBody?: (body: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>;
  lookup?: LookupFn;
  maxBytes?: number;
  /** A 3xx response (other than 304): `refuse` (default) rejects with `net.redirect`, `return` returns it. */
  redirects?: "refuse" | "return";
  /** Tests only: wraps the pinned dispatcher (defaults to {@link pinnedAgent}). */
  dispatcherFor?: (ips: string[]) => Agent;
  /**
   * Tests only (the isolation test harness, `KERNEL_ISOLATION_TEST_SEAMS`; never config): a
   * hostname in `hosts` resolves to its listed addresses instead of DNS, and an origin in `ports`
   * (`hostname:port`) connects to its one address and port instead; either is exempt from the
   * private-address check (link-local stays refused), bypasses the egress proxy, and its TLS trusts
   * `ca` (the harness's test CA) instead of the system store. The URL, the Host header and TLS SNI
   * keep the reviewed hostname. Every other origin, and https, redirects and the body limit for
   * mapped ones, follow the ordinary rules.
   */
  testResolution?: TestResolution;
  /** Tests only: builds the proxy dispatcher (defaults to {@link proxyAgent}). */
  proxyDispatcherFor?: (proxyUrl: string) => Agent;
  /**
   * Retry transient failures of an idempotent request (a GET, or a POST that only reads, with a
   * replayable body): a connection error or HTTP 502 / 503 / 504, up to `attempts` tries in all
   * (default 3) with exponential backoff from `backoffMs` (default 500 ms), cut short by the
   * request's signal. Network refusals (`NetDeniedError`), an oversized body and an abort are
   * never retried. After the last try a 5xx response is returned as is.
   */
  retry?: { attempts?: number; backoffMs?: number };
  /**
   * The response body's idle bound for this request: undici's `bodyTimeout`, the longest wait
   * between two body chunks (0: none). Absent: the dispatcher's own default (300 s).
   */
  bodyTimeoutMs?: number;
};

const RETRY_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 500;
const RETRY_STATUSES = new Set([502, 503, 504]);

function retryDelay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const CONNECTION_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/**
 * Why a fetch failed, with undici's hidden cause ("fetch failed" -> ETIMEDOUT, ECONNRESET, ...).
 * A connection-level failure names the egress proxy setting: the kernel connects directly unless
 * `net.httpsProxy` is set, and never reads HTTPS_PROXY.
 */
export function describeFetchError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = (e as { cause?: unknown }).cause;
  if (!(cause instanceof Error) || cause.message === "" || cause.message === e.message) {
    return e.message;
  }
  const code = (cause as { code?: unknown }).code;
  const text = `${e.message} (${typeof code === "string" ? `${code}: ` : ""}${cause.message})`;
  return typeof code === "string" && CONNECTION_CODES.has(code)
    ? `${text}. If this deployment reaches the internet through a proxy, set net.httpsProxy (CAPYBARA_NET__HTTPS_PROXY); HTTPS_PROXY is not read`
    : text;
}

export function safeFetch(
  url: string,
  init: RequestInit & { signal: AbortSignal },
  policy: NetPolicy,
  opts: SafeFetchOptions = {},
): Promise<Response> {
  if (opts.retry === undefined) return safeFetchOnce(url, init, policy, opts);
  return retryTransient(() => safeFetchOnce(url, init, policy, opts), init.signal, opts.retry);
}

/**
 * {@link SafeFetchOptions.retry} around one fully checked attempt: every attempt runs the URL,
 * DNS, address, proxy and redirect checks again. A retryable response's body is cancelled (which
 * releases a pooled checkout) before the backoff; `signal` cuts the backoff short.
 */
export async function retryTransient(
  attempt: () => Promise<Response>,
  signal: AbortSignal,
  retry: SafeFetchOptions["retry"],
): Promise<Response> {
  if (retry === undefined) return attempt();
  const attempts = Math.max(1, retry.attempts ?? RETRY_ATTEMPTS);
  const base = retry.backoffMs ?? RETRY_BACKOFF_MS;
  for (let n = 1; ; n++) {
    let res: Response | undefined;
    let failure: unknown;
    try {
      res = await attempt();
    } catch (e) {
      failure = e;
    }
    const transient =
      res !== undefined
        ? RETRY_STATUSES.has(res.status)
        : !signal.aborted &&
          !(failure instanceof NetDeniedError) &&
          !(failure instanceof NetBodyTooLargeError);
    if (!transient || n >= attempts) {
      if (res !== undefined) return res;
      throw failure;
    }
    await res?.body?.cancel().catch(() => {});
    await retryDelay(base * 2 ** (n - 1), signal);
  }
}

/** A URL that passed the scheme, proxy, DNS and address checks, with where to connect. */
export type CheckedEgress = {
  target: URL;
  /** The normalized hostname (Host header and TLS SNI keep it). */
  host: string;
  route: CheckedFetchRoute;
  /** The test seam mapped this origin (its CA applies; never proxied). */
  mapped: boolean;
};

/**
 * The checks every guarded egress runs before any I/O to the destination, shared by
 * {@link safeFetch} and the upgrade connector (`upgrade.ts`): the URL and its scheme (https; plain
 * http only for an alias origin, an allowed loopback host or an exact trusted origin), the egress
 * proxy decision, then (unless delegated) one resolution of the host by {@link resolvePublic} with
 * every address checked. The caller connects only to `route.ips` (or through `route.proxyUrl`).
 * `signal` stops the wait for DNS.
 */
export async function checkEgress(
  url: string,
  policy: NetPolicy,
  opts: Pick<SafeFetchOptions, "lookup" | "testResolution">,
  signal: AbortSignal,
): Promise<CheckedEgress> {
  return checkEgressNow(url, policy, opts, signal);
}

/**
 * {@link checkEgress}, answered at once when no DNS lookup is needed (an IP literal, a mapped host or
 * delegated DNS): egress checks every request, and each await costs it event-loop ticks.
 */
function checkEgressNow(
  url: string,
  policy: NetPolicy,
  opts: Pick<SafeFetchOptions, "lookup" | "testResolution">,
  signal: AbortSignal,
): CheckedEgress | Promise<CheckedEgress> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new NetDeniedError("net.insecure_url", "", "The URL is not valid.");
  }
  const host = normalizeHost(target.hostname);
  // a net.privateEndpoints alias admitted this exact origin (ctx.net): direct, http if configured
  const aliased = policy.privateEndpoint?.origin === target.origin;
  const insecureOk =
    target.protocol === "http:" &&
    (aliased ||
      (policy.allowInsecureLoopback && isLoopbackHost(host)) ||
      policy.trustedOrigins.some((o) => originOf(o) === target.origin));
  if (target.protocol !== "https:" && !insecureOk) {
    // an extension request to a host the org allows only as a host entry (https only): name the
    // origin entry that would allow plain http
    let hint = "";
    if (
      policy.extension !== undefined &&
      target.protocol === "http:" &&
      hostEntryExempts(host, policy)
    ) {
      hint = ` ${host} is allowed for the organization over https only; to allow plain http, ask a super admin to allow the origin ${target.origin}.`;
    } else if (policy.extension?.insecureHint !== undefined && target.protocol === "http:") {
      hint = ` If it is an internal endpoint: ${policy.extension.insecureHint}.`;
    }
    throw new NetDeniedError("net.insecure_url", host, `The URL must use https (${host}).${hint}`);
  }
  const testRoute = testResolvedRoute(opts.testResolution, host, urlPort(target));
  const mapped = testRoute?.ips;
  const proxy = policy.proxy;
  const proxied =
    mapped === undefined &&
    proxy !== undefined &&
    target.protocol === "https:" &&
    !aliased &&
    !isLoopbackHost(host) &&
    !bypassesProxy(host, proxy.noProxy) &&
    !hostEntryExempts(host, policy);
  signal.throwIfAborted();
  const checked = (ips: string[]): CheckedEgress => ({
    target,
    host,
    route:
      proxied && proxy !== undefined
        ? { ips, proxyUrl: proxy.url }
        : { ips, ...(testRoute?.port !== undefined && { port: testRoute.port }) },
    mapped: mapped !== undefined,
  });
  if (mapped !== undefined) return checked(mapped);
  // Origin trust (e.g. an internal registry) applies only to direct connections. A proxy
  // resolves the hostname independently, so it must also enforce its own address checks.
  const origin = proxied ? undefined : target.origin;
  // An IP literal always gets checked, even with delegated DNS.
  if (isIP(host) !== 0) return checked(checkPublicAddresses(host, [host], policy, origin));
  if (proxied && proxy.resolvesNames === true) return checked([]);
  const trace = netFetchTrace();
  if (trace) trace.lookups++;
  return resolveUnlessAborted(host, policy, opts.lookup, origin, signal).then(checked);
}

/** {@link resolvePublic}; getaddrinfo cannot be cancelled: stop waiting for it when the caller gives up. */
async function resolveUnlessAborted(
  host: string,
  policy: NetPolicy,
  lookup: LookupFn | undefined,
  origin: string | undefined,
  signal: AbortSignal,
): Promise<string[]> {
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([resolvePublic(host, policy, lookup, origin), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function selectFetchAgent(
  route: CheckedFetchRoute,
  mapped: boolean,
  opts: SafeFetchOptions,
): Dispatcher {
  if (opts.acquireDispatcher !== undefined) return opts.acquireDispatcher(route);
  if (route.proxyUrl !== undefined) return (opts.proxyDispatcherFor ?? proxyAgent)(route.proxyUrl);
  if (mapped && (opts.testResolution?.ca !== undefined || route.port !== undefined)) {
    return pinnedAgent(route.ips, {
      ...(opts.testResolution?.ca !== undefined && { ca: opts.testResolution.ca }),
      ...(route.port !== undefined && { port: route.port }),
    });
  }
  return (opts.dispatcherFor ?? pinnedAgent)(route.ips);
}

function wrapFetchDispatcher(
  agent: Dispatcher,
  trace: ReturnType<typeof netFetchTrace>,
  opts: SafeFetchOptions,
): Dispatcher {
  let dispatcher: Dispatcher = trace ? tracedDispatcher(agent, trace) : agent;
  const { onRequestBytes, onResponseBytes, onResponseSettled } = opts;
  if (onRequestBytes || onResponseBytes || onResponseSettled) {
    // Observe encoded payloads, excluding HTTP headers and transport framing.
    // The per-request wrapper preserves the pooled dispatcher's existing hooks.
    dispatcher = new InterceptedDispatcher(
      dispatcher,
      (dispatch) => (options, handler) =>
        dispatch(options, {
          ...handler,
          onBodySent(chunk) {
            onRequestBytes?.(chunk.byteLength);
            handler.onBodySent?.call(this, chunk);
          },
          onResponseData(controller, chunk) {
            onResponseBytes?.(chunk.byteLength);
            return handler.onResponseData?.call(this, controller, chunk);
          },
          onResponseEnd(controller, trailers) {
            onResponseSettled?.();
            return handler.onResponseEnd?.call(this, controller, trailers);
          },
          onResponseError(controller, error) {
            onResponseSettled?.();
            return handler.onResponseError?.call(this, controller, error);
          },
        }),
    );
  }
  const { bodyTimeoutMs } = opts;
  if (bodyTimeoutMs !== undefined) {
    // Per request: the pooled agent keeps its default for every other request it serves.
    dispatcher = new InterceptedDispatcher(
      dispatcher,
      (dispatch) => (options, handler) =>
        dispatch({ ...options, bodyTimeout: bodyTimeoutMs }, handler),
    );
  }
  return dispatcher;
}

async function checkFetchResponse(
  res: Awaited<ReturnType<typeof undiciFetch>>,
  host: string,
  opts: SafeFetchOptions,
): Promise<Response> {
  if (
    res.status >= 300 &&
    res.status < 400 &&
    res.status !== 304 &&
    (opts.redirects ?? "refuse") === "refuse"
  ) {
    await res.body?.cancel().catch(() => {});
    throw new NetDeniedError(
      "net.redirect",
      host,
      `${host} responded with a redirect (${res.status}); redirects are not followed.`,
      res.status,
    );
  }
  const max = opts.maxBytes;
  if (max !== undefined) {
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > max) {
      await res.body?.cancel().catch(() => {});
      throw new NetBodyTooLargeError(max);
    }
  }
  const raw = res.body as ReadableStream<Uint8Array> | null;
  let capped: ReadableStream<Uint8Array> | null = null;
  if (raw !== null && !NULL_BODY_STATUS.has(res.status)) {
    capped = max === undefined ? raw : capBody(raw, max);
  }
  const body = capped !== null && opts.wrapBody ? opts.wrapBody(capped) : capped;
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: new Headers([...res.headers]),
  });
}

async function safeFetchOnce(
  url: string,
  init: RequestInit & { signal: AbortSignal },
  policy: NetPolicy,
  opts: SafeFetchOptions,
): Promise<Response> {
  // Diagnostics only (#1519): the egress check and the request's stages of a traced brokered fetch.
  const trace = netFetchTrace();
  if (trace) trace.checkStartedAt ??= netTraceClock();
  const egress = checkEgressNow(url, policy, opts, init.signal);
  const { target, host, route, mapped } = egress instanceof Promise ? await egress : egress;
  // the marks are the first attempt's (a retry reruns this function); counts sum every attempt
  if (trace) trace.checkedAt ??= netTraceClock();
  const owned = opts.acquireDispatcher === undefined;
  init.signal.throwIfAborted();
  const agent = selectFetchAgent(route, mapped, opts);
  let res: Awaited<ReturnType<typeof undiciFetch>>;
  try {
    // Node and npm undici have different FormData brands. Preserve ordered entries
    // and native File objects without reading the file contents into another buffer.
    const dispatcher = wrapFetchDispatcher(agent, trace, opts);
    let form: UndiciFormData | undefined;
    if (init.body instanceof FormData) {
      form = new UndiciFormData();
      for (const [key, value] of init.body) form.append(key, value);
    }
    res = await undiciFetch(target, {
      ...(init as object),
      redirect: "manual",
      ...(form && { body: form }),
      dispatcher,
    } as Parameters<typeof undiciFetch>[1]);
  } catch (e) {
    if (owned) await agent.destroy().catch(() => {});
    // a refusal raised while connecting (the proxy's answer to CONNECT) surfaces as itself
    const cause = (e as { cause?: unknown } | null)?.cause;
    throw cause instanceof NetDeniedError ? cause : e;
  }
  // close() waits for the in-flight request (the body still being read) before it closes
  if (owned) void agent.close().catch(() => {});
  return checkFetchResponse(res, host, opts);
}
