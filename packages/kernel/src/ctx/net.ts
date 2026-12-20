import { createHmac, randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import type {
  CredentialPlacementDeclaration,
  DeviceEngineClient,
  DeviceEngineRequest,
  DeviceEngineUpgrade,
  ExtensionUpgradeInit,
  ExtensionUpgradeResult,
  ExtensionWebSocket,
  ExtensionWebSocketOptions,
} from "@capybara-hq/plugin-sdk";
import {
  type ExtensionNet,
  type Logger,
  PRIVATE_ENDPOINT_ALIAS_RE,
  NetDeniedError as SdkNetDeniedError,
} from "@capybara-hq/plugin-sdk";
import type { Agent } from "undici";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { currentScope } from "../infra/database/org-scope.js";
import {
  recordExtensionNetBytes,
  recordExtensionPoolWait,
  recordUpgradeClosed,
  recordUpgradeOpened,
  type UpgradeCloseReason,
  type UpgradeKind,
} from "../infra/metrics/kernel-metrics.js";
import { type LinkedSignal, linkSignals } from "../linked-signal.js";
import {
  ENGINE_DEADLINES_MS,
  engineDenied,
  engineExchange,
  type FakeEngineBinding,
} from "../net/device-engine.js";
import { checkEngineRequest, collidesWithIsolation } from "../net/device-engine-policy.js";
import { effectiveIdleTimeout, idleTimeoutRefusal } from "../net/idle-bound.js";
import { PinnedClientPool } from "../net/pinned-client-pool.js";
import {
  type PlatformRoute,
  type PlatformTransport,
  platformOrigin,
  platformRoute,
} from "../net/platform-routes.js";
import { aliasConfigHint, BROKERED_ENDPOINT_PINS } from "../net/private-endpoint-preflight.js";
import {
  aliasNetPolicy,
  httpForm,
  matchPrivateEndpoints,
  type PrivateEndpointMatch,
  type PrivateEndpointUpgrade,
  UndeclaredPrivateEndpointError,
  UPGRADE_TOKEN_RE,
} from "../net/private-endpoints.js";
import { proxyPolicy } from "../net/proxy.js";
import {
  isLoopbackHost,
  type LookupFn,
  NetDeniedError,
  type NetPolicy,
  normalizeHost,
} from "../net/public-address.js";
import {
  checkEgress,
  type SafeFetchOptions,
  safeFetch,
  type TestResolution,
} from "../net/safe-fetch.js";

type BoundDestination = {
  keyless?: boolean | undefined;
  route: PlatformRoute;
  current: () => boolean;
};

import {
  ConnectionGuard,
  type ConnectionPolicy,
  dialChecked,
  type HandshakeOutcome,
  type KernelClose,
  UPGRADE_BODY_MAX,
  type UpgradeSeams,
  upgradeDuplex,
  upgradeHandshake,
} from "../net/upgrade.js";
import {
  UPGRADE_LIMIT_DEFAULTS,
  UpgradeLimiter,
  type UpgradeLimitsConfig,
} from "../net/upgrade-limits.js";
import { KernelWebSocket, websocketHandshake } from "../net/websocket.js";
import type { OrgNetworkAllowances } from "../orgs/network-allowances.service.js";
import {
  CONNECTOR_REFERENCE_UNAVAILABLE,
  type ConnectorReferences,
  isConnectorReference,
} from "../tools/connector-references.js";
import type { AuthInjection } from "../tools/credentials.js";
import {
  bearerValue,
  prepareCredentialPlacement,
  sanitizePlacedCredential,
} from "./credential-placement.js";

/** Tests only: `safeFetch`'s DNS and dispatcher seams for `ctx.net`. */
export type ExtensionNetSeams = {
  fakeEngine?: FakeEngineBinding;
  /** The isolation test harness's resolution (`KERNEL_ISOLATION_TEST_SEAMS`; never config). */
  testResolution?: TestResolution;
  lookup?: LookupFn;
  dispatcherFor?: (ips: string[]) => Agent;
  proxyDispatcherFor?: (proxyUrl: string) => Agent;
  /** The upgrade connector's seams (`ctx.net.websocket` / `ctx.net.upgrade`). */
  upgrade?: Pick<UpgradeSeams, "dial" | "ca" | "proxyCa">;
};

/**
 * Optional provider (a test seam, `KernelAppOptions.overrides`; the kernel never provides it):
 * `ctx.net`'s DNS and dispatcher seams for every extension the host loads, so a kernel test can
 * reach a fake server through a hostname that resolves to a private address.
 */
export const EXTENSION_NET_SEAMS = Symbol("EXTENSION_NET_SEAMS");

/** The kernel services `ctx.net` reads per call (built once by the extension host). */
export type ExtensionNetServices = {
  config: Pick<KernelConfigService, "get">;
  allowances: Pick<OrgNetworkAllowances, "policyFor">;
  /**
   * Claims the connector credential references (`ccr_…`) an in-process connector passes as
   * `opts.secretRef`; absent (the CLI, hand-built hosts): such a reference is refused.
   */
  connectorReferences?: Pick<ConnectorReferences, "claim">;
  /** Tests only: `safeFetch`'s DNS and dispatcher seams. */
  seams?: ExtensionNetSeams;
  /**
   * The replica's caps on upgraded connections, shared by every instance the host loads (one
   * limiter per host). A net built without one (the CLI, unit tests) counts on its own.
   */
  upgrades?: UpgradeLimiter;
  /** The capacity override `maxUpgrades` of (plugin, org), when a super admin set one. */
  upgradeOverride?(plugin: string, orgId: string): Promise<number | undefined>;
  /**
   * Usage metering of host network traffic for an org (fetch bodies and
   * upgraded connections): the `net_bytes_in` / `net_bytes_out` counters per (org, plugin).
   * Egress without an org is measured by the metrics only (`capybara.extension.net.bytes`), as
   * the usage counters record no deployment work.
   */
  usage?(orgId: string, plugin: string, direction: "in" | "out", bytes: number): void;
};

/** A `ctx.net` operation (logs, refusals and the private endpoint operation). */
type NetOperation = "fetch" | "websocket" | "upgrade";

/** The separate device Engine boundary stays closed to isolated extensions. */
export const ISOLATED_UPGRADE_MESSAGE =
  "Isolated extensions cannot upgrade device Engine connections.";

/** Handshake headers the kernel owns. */
const KERNEL_HANDSHAKE_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "content-length",
  "transfer-encoding",
  "te",
  "trailer",
  "keep-alive",
]);

/** At most this many redirects of an upgrade handshake are followed. */
export const UPGRADE_MAX_REDIRECTS = 3;

/** How many credential fingerprints a pooled instance remembers. */
const FINGERPRINT_MEMO = 256;

/** What a refused private address tells the reader of an org-bound request. */
export const ORG_PRIVATE_HINT =
  "ask a super admin to allow this internal endpoint for the organization";

/** What a refused private address tells the reader of a request made outside an organization. */
export const NO_ORG_PRIVATE_HINT =
  "a request made outside an organization reaches public addresses only, or a private endpoint a super admin granted to this plugin";

/** The refusal hint of a request made outside an organization: the alias config that would admit it. */
function noOrgPrivateHint(url: string, plugin: string): string {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return NO_ORG_PRIVATE_HINT;
  }
  const alias = BROKERED_ENDPOINT_PINS.find((p) => p.plugin === plugin)?.alias ?? plugin;
  return `${NO_ORG_PRIVATE_HINT}. ${aliasConfigHint(alias, origin, plugin)}`;
}

/** {@link noOrgPrivateHint} as both refusal hints, built only when a refusal reads it. */
function noOrgHints(url: string, plugin: string): { privateHint: string; insecureHint: string } {
  let hint: string | undefined;
  const text = () => {
    hint ??= noOrgPrivateHint(url, plugin);
    return hint;
  };
  return {
    get privateHint() {
      return text();
    },
    get insecureHint() {
      return text();
    },
  };
}

/** Resolved only on the host, after the broker has claimed an invocation's reference. */
export interface KernelNetCredential {
  /** Set only by the isolated broker for platform model discovery. */
  platformListing?: true;
  /** An exact, reviewed Bailian workspace placement, for this request only. */
  workspaceOrigin?: true;
  origin: string;
  placement?: CredentialPlacementDeclaration["placement"];
  authorityKey?: string;
  rewritten?(): void;
  /**
   * The credential's value and what bounds its use: the request (and a credentialed response's
   * lifetime) follows each of `sources` and ends after `timeoutMs`. Sources, not a composite: the
   * request links to them with listeners it detaches when it ends (linked-signal.ts, plan 2.7a-4).
   * Credentialed requests come only from the isolated brokers, which serve through a client pool:
   * the `abort-any(rare)` composites of the pool-less path rest on that.
   */
  resolve(): Promise<{
    value: string;
    sources: readonly AbortSignal[];
    timeoutMs?: number;
    authoritySignal?: AbortSignal;
    additional?: readonly string[];
  }>;
}

/**
 * A connector credential claimed from its reference (`tools/connector-references.ts`): headers and
 * query parameters the kernel attaches to a request for one of `origins`. Claimed by `ctx.net`
 * itself for an in-process connector, or by the isolated broker for an isolated one.
 */
export interface KernelNetInjection {
  kind: "injection";
  injection: AuthInjection;
  /** The exact origins (`URL.origin`) the credential may be sent to. */
  origins: readonly string[];
  /** The operation the reference belonged to (and the broker call's signals): the request follows them. */
  sources: readonly AbortSignal[];
  /** Called when a reflected credential was removed from the response. */
  rewritten?(): void;
  /** Told the response's status (the reference's issuer watches for a 401). */
  observe?(status: number): void;
}

const isInjection = (c: KernelNetCredential | KernelNetInjection): c is KernelNetInjection =>
  (c as Partial<KernelNetInjection>).kind === "injection";

const SCHEME = /^(?:Bearer|Basic|Token)\s+(.+)$/i;
/** A Basic password at least this long is also removed when a response echoes it alone. */
const BASIC_PASSWORD_MIN = 8;

/**
 * The values of an injection a response might reflect: every header and query value, the token
 * after an auth scheme, a Basic credential's decoded `user:password` (and its password alone, from
 * {@link BASIC_PASSWORD_MIN} characters), and the percent-encoded and
 * form-encoded forms of the query values (as a URL echo carries them).
 */
export function injectedValues(injection: AuthInjection): string[] {
  const out = new Set<string>();
  for (const value of Object.values(injection.headers)) {
    out.add(value);
    const token = SCHEME.exec(value)?.[1];
    if (token === undefined) continue;
    out.add(token);
    if (/^basic\s/i.test(value)) {
      const pair = Buffer.from(token, "base64").toString("utf8");
      out.add(pair);
      // the password echoed alone too; a short one is left out, or it would blank common text
      const password = pair.slice(pair.indexOf(":") + 1);
      if (pair.includes(":") && password.length >= BASIC_PASSWORD_MIN) out.add(password);
    }
  }
  for (const value of Object.values(injection.query ?? {})) {
    out.add(value);
    out.add(encodeURIComponent(value));
    out.add(new URLSearchParams({ v: value }).toString().slice(2));
  }
  out.delete("");
  return [...out];
}

/** Couples broker reads of an already buffered response to the credential's live grant. */
export const credentialResponseSignals = new WeakMap<Response, AbortSignal>();

const credentialResponseReleases = new WeakMap<Response, () => void>();

/**
 * Binds a credentialed response to its lifetime, released with
 * {@link releaseCredentialResponse} once its reader is closed (the broker's reader close or the
 * invocation cleanup). The lifetime outlives the request: the redaction pipe reads ahead, so the
 * pool can release the request while held-back bytes are still unread, and those bytes must
 * still be refused once the credential's grant ends.
 */
export function bindCredentialResponse(
  response: Response,
  lifetime: AbortSignal,
  release?: () => void,
): void {
  credentialResponseSignals.set(response, lifetime);
  if (release) credentialResponseReleases.set(response, release);
}

/** Releases what {@link bindCredentialResponse} bound (idempotent). */
export function releaseCredentialResponse(response: Response): void {
  credentialResponseReleases.get(response)?.();
  credentialResponseReleases.delete(response);
}

type HttpAccounting = Pick<
  SafeFetchOptions,
  "onRequestBytes" | "onResponseBytes" | "onResponseSettled"
>;

type KernelFetchOptions = NonNullable<Parameters<ExtensionNet["fetch"]>[2]> & {
  /** Keep org attribution but exclude private allowances for inherited model defaults. */
  publicOnly?: true;
};

/** The host can require its broker policy and supply a credential without exposing it to the SDK. */
export type KernelExtensionNet = {
  deviceEngine?(name: string): DeviceEngineClient;
  fetch(
    ...args: [
      url: string,
      init?: RequestInit,
      opts?: KernelFetchOptions,
      authorizeWithoutAlias?: () => Promise<void>,
      credential?: KernelNetCredential | KernelNetInjection,
      authoritySignal?: AbortSignal,
    ]
  ): Promise<Response>;
  /**
   * `ctx.net.websocket`; the host may add a credential and an authority signal. Optional like the
   * SDK's (a context without the network service, test doubles); `createExtensionNet` provides it.
   */
  websocket?(
    url: string,
    opts?: ExtensionWebSocketOptions & { publicOnly?: true },
    credential?: KernelNetCredential,
    authoritySignal?: AbortSignal,
    heartbeat?: "slack-v1",
  ): Promise<ExtensionWebSocket & { guardIdleMs?: number }>;
  /** `ctx.net.upgrade`; the host may add a credential and an authority signal. Optional likewise. */
  upgrade?(
    url: string,
    init: ExtensionUpgradeInit,
    credential?: KernelNetCredential,
    authoritySignal?: AbortSignal,
  ): Promise<ExtensionUpgradeResult>;
};

/** A `ctx.net` whose upgraded connections are refused (a context without the network service). */
export function unavailableUpgrades(
  error: () => Error,
): Pick<KernelExtensionNet, "websocket" | "upgrade"> {
  return {
    async websocket() {
      throw error();
    },
    async upgrade() {
      throw error();
    },
  };
}

const networkFences = new WeakMap<KernelExtensionNet, (org?: string) => void>();

/** Apply the host's existing org and plugin revocation hints to serving transport. */
export function fenceExtensionNet(net: KernelExtensionNet, org?: string): void {
  networkFences.get(net)?.(org);
}

const AUTH_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "proxy-authenticate",
  "cookie",
  "cookie2",
  "set-cookie",
  "set-cookie2",
]);

/**
 * Proxy headers (`Forwarded`, `X-Forwarded-*`): they do not move the connection, but an upstream
 * proxy that trusts them builds URLs or routes from them. A plain request drops them; the
 * credentialed paths refuse a request that carries them.
 */
const isProxyHeader = (name: string): boolean =>
  name === "forwarded" || name.startsWith("x-forwarded-");

/** `headers` without the plugin's proxy headers ({@link isProxyHeader}); `headers` if none. */
function stripProxyHeaders(headers: Headers): Headers {
  const proxy = [...headers.keys()].filter(isProxyHeader);
  if (proxy.length === 0) return headers;
  const out = new Headers(headers);
  for (const name of proxy) out.delete(name);
  return out;
}

/** Leading and trailing HTTP whitespace, which `Headers` strips from a value. */
const HTTP_WHITESPACE = /^[\t\n\r ]+|[\t\n\r ]+$/g;

/**
 * A plain record of string headers without proxy headers, by lower-case name (values combined as
 * `Headers` combines them); undefined for any other shape, which `Headers` parses instead.
 */
function plainHeaders(headers: RequestInit["headers"]): Map<string, string> | undefined {
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) return undefined;
  const proto = Object.getPrototypeOf(headers);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const byName = new Map<string, string>();
  for (const [name, raw] of Object.entries(headers)) {
    if (typeof raw !== "string") return undefined;
    const lower = name.toLowerCase();
    if (isProxyHeader(lower)) return undefined;
    const value = raw.replace(HTTP_WHITESPACE, "");
    const before = byName.get(lower);
    byName.set(lower, before === undefined ? value : `${before}, ${value}`);
  }
  return byName;
}

/**
 * `init` without the plugin's proxy headers ({@link isProxyHeader}), and how to read a header
 * value of the request (null when absent).
 */
function withoutProxyHeaders(init: RequestInit | undefined): {
  request: RequestInit;
  header?: (name: string) => string | null;
} {
  if (init?.headers === undefined) return { request: init ?? {} };
  // the usual shape, a plain record, is read as is: undici parses it once when it sends it
  const plain = plainHeaders(init.headers);
  if (plain !== undefined) return { request: init, header: (name) => plain.get(name) ?? null };
  const headers = new Headers(init.headers);
  const stripped = stripProxyHeaders(headers);
  return {
    request: stripped === headers ? init : { ...init, headers: stripped },
    header: (name) => stripped.get(name),
  };
}

function sanitizeCredentialedResponse(response: Response, value: string): Response {
  const headers = new Headers();
  for (const [name, header] of response.headers) {
    if (!AUTH_HEADERS.has(name) && !name.includes(value.toLowerCase()) && !header.includes(value)) {
      headers.append(name, header);
    }
  }
  return new Response(response.body, { status: response.status, headers });
}

export type PrivateEndpointRefusal = "unavailable" | "ungranted" | "unconfirmed" | "revoked";

type PrivateEndpointDecision =
  | { allowed: true; signal?: AbortSignal }
  | { allowed: false; reason: PrivateEndpointRefusal };

const PRIVATE_ENDPOINT_REFUSAL: Record<PrivateEndpointRefusal, string> = {
  unavailable: "the alias is unavailable in this context",
  ungranted: "ask a super admin to review and approve this revision",
  unconfirmed: "the revision grant could not be confirmed; retry later",
  revoked: "the platform revoked the permission; ask a super admin to restore it",
};

/** Deployment push egress uses the configured proxy and no org or private-endpoint exemptions. */
export function createPushEgress(
  deps: ExtensionNetServices,
  retired: AbortSignal,
  /** An isolated revision's egress: `net.allowInsecureLoopback` never applies to it. */
  opts: { isolated?: boolean } = {},
) {
  const pool = new PinnedClientPool();
  let onConfigChange: (() => void) | undefined;
  retired.addEventListener("abort", () => pool.close(), { once: true });
  if (retired.aborted) pool.close();
  return {
    reset: () => pool.reset(),
    onConfigChange(listener: () => void) {
      onConfigChange = listener;
    },
    configChanged() {
      if (onConfigChange) onConfigChange();
      else pool.reset();
    },
    fetch<T>(
      url: string,
      init: RequestInit & { signal: AbortSignal },
      consume: (response: Response) => Promise<T>,
    ): Promise<T> {
      const net = deps.config.get().net;
      return pool.fetch(
        url,
        init,
        {
          allowInsecureLoopback: opts.isolated !== true && net.allowInsecureLoopback,
          allowPrivateHosts: [],
          trustedOrigins: [],
          extension: { privateHint: "Push egress requires a public destination." },
          ...proxyPolicy(net),
        },
        { ...deps.seams, maxBytes: 64 * 1024, redirects: "refuse" },
        consume,
      );
    },
  };
}

/** An open upgraded connection of an instance: the orgs a revocation matches, and its close. */
type OpenUpgrade = {
  orgs: readonly (string | undefined)[];
  close(close: KernelClose): void;
};

/** Validates extension-supplied handshake headers: the kernel owns the framing ones. */
function handshakeHeaders(init: RequestInit["headers"] | undefined, websocket: boolean): Headers {
  const headers = new Headers(init);
  for (const name of headers.keys()) {
    if (KERNEL_HANDSHAKE_HEADERS.has(name) || (websocket && name.startsWith("sec-websocket-"))) {
      throw new TypeError(`The handshake header ${name} is set by the kernel`);
    }
  }
  return headers;
}

/** The `net.upgrades` in force (the defaults for a config built without them, e.g. tests). */
function upgradeConfig(config: Pick<KernelConfigService, "get">): UpgradeLimitsConfig {
  const configured = (config.get().net as { upgrades?: Partial<UpgradeLimitsConfig> }).upgrades;
  return { ...UPGRADE_LIMIT_DEFAULTS, ...configured };
}

/**
 * `ctx.net` (plugin safe fetch spec): the kernel's guarded client (`safeFetch`) for URLs a person
 * supplied. Per call:
 * - the policy is built fresh: `net.allowInsecureLoopback` (local development and tests, in-process
 *   instances only; never an isolated one), the org's allowances read from
 *   PG when `opts.orgId` is given (the host reads them through its per-replica cache keyed by the
 *   grant epoch, `isolated/network-policy-cache.ts`: a change applies on every replica within the
 *   5 s revocation bound; another org's allowances never apply), public addresses only without an
 *   org, and the deployment's egress proxy (local checks before CONNECT unless DNS is delegated);
 * - without an org, a `net.privateEndpoints` alias granted to this plugin admits its exact origin,
 *   path prefix and methods (`private-endpoints.ts`): private addresses allowed, checked and pinned
 *   locally, never through the proxy, never the isolation Engine API; an org-bound request never
 *   uses an alias. An alias configured for this plugin and origin without a declaration also
 *   blocks the ordinary public request;
 * - loopback, link-local and cloud metadata addresses are refused whatever the allowances
 *   (loopback allowed only under `net.allowInsecureLoopback`);
 * - redirects are never followed: `redirect: "manual"` returns the 3xx response, otherwise a 3xx
 *   rejects with `net.redirect`;
 * - no body size cap (bodies stream); `init.signal` is combined with `ctx.signal` and the alias
 *   lease signal when present;
 * - a refusal rejects with the SDK's `NetDeniedError` and is logged at `warn` with the plugin, org,
 *   host and code (never the URL's path, query or headers);
 * - `websocket` / `upgrade` (plan task 3.1c) authorize each hop the same way (an alias must allow
 *   the operation), check it with `checkEgress` and dial only the checked addresses (`upgrade.ts`),
 *   follow same-origin handshake redirects only on request (a cross-origin one is refused), and keep
 *   the in-flight handshake and the open connection on this instance:
 *   `fenceExtensionNet` aborts the handshakes and closes (1008) the connections a revocation
 *   covers, `ctx.signal` closes all of them (1001).
 *   The `net.upgrades` caps (`upgrade-limits.ts`) apply to these connections only, never to fetch;
 * - HTTP responses are counted before decompression for every instance. The isolated broker
 *   counts ordinary request bodies. The host counts channel and in-process request bodies.
 * - `opts.secretRef` of a connector credential (`ccr_…`, `ConnectorOpenArgs.auth()`) is claimed for
 *   this plugin, the org of `opts.orgId` and the URL (one use, exact origin), and the kernel attaches
 *   the credential (see {@link KernelNetInjection}); any other reference needs the credential the
 *   isolated broker resolved.
 */
export function createExtensionNet(
  deps: ExtensionNetServices & {
    log: Pick<Logger, "warn">;
    plugin: string;
    deviceEngineGrant?(name: string): Promise<AbortSignal | undefined>;
    /** Delivered to the host broker only. Never a member of ctx.net. */
    bindPlatform?(send: PlatformTransport): void;
    /** Only the host channel broker receives this closure. No SDK or RPC switch. */
    bindChannelFetch?(fetch: KernelExtensionNet["fetch"]): void;
    privateEndpointDeclared(alias: string): boolean;
    /** A serving grant (with an optional revocation signal), or why the alias is refused. */
    privateEndpointGranted(
      alias: string,
    ): PrivateEndpointDecision | Promise<PrivateEndpointDecision>;
    privateEndpointDenied?(alias: string, reason: PrivateEndpointRefusal): void;
    /** `ctx.signal`: aborts every request of the instance. */
    signal: AbortSignal;
    /** Serving instances own their dispatchers. CLI callers retain one dispatcher per request. */
    reuseConnections?: boolean;
    /**
     * An isolated instance: `net.allowInsecureLoopback` never applies to it (only an in-process
     * instance, with the setting on, reaches loopback over plain http).
     */
    isolated?: boolean;
  },
): Required<KernelExtensionNet> {
  const pool = deps.reuseConnections
    ? new PinnedClientPool(
        undefined,
        deps.config.get().net.maxConnectionsPerOrigin,
        undefined,
        (queued, seconds) => recordExtensionPoolWait(deps.plugin, queued, seconds),
      )
    : undefined;
  const partitionKey = pool ? randomBytes(32) : undefined;
  // A client is keyed by an HMAC of its credential values, never the values. The plugin's own
  // request headers repeat on every request: remember their last fingerprints (bounded, dropped
  // with the instance). Credentials the kernel resolves or injects are never remembered: their
  // fingerprint is computed for each request, so they do not outlive it.
  const headerFingerprints = new Map<string, string>();
  if (pool) {
    const close = () => {
      pool.close();
      headerFingerprints.clear();
    };
    if (deps.signal.aborted) close();
    else deps.signal.addEventListener("abort", close, { once: true });
  }
  const fingerprint = (values: readonly (string | null)[]) =>
    partitionKey && createHmac("sha256", partitionKey).update(JSON.stringify(values)).digest("hex");
  /** {@link fingerprint} of the plugin's own request headers, remembered. */
  const headerFingerprint = (values: readonly (string | null)[]) => {
    if (!partitionKey) return undefined;
    const text = JSON.stringify(values);
    let found = headerFingerprints.get(text);
    if (found === undefined) {
      found = createHmac("sha256", partitionKey).update(text).digest("hex");
      if (headerFingerprints.size >= FINGERPRINT_MEMO) headerFingerprints.clear();
      headerFingerprints.set(text, found);
    }
    return found;
  };

  const pending = new Map<AbortController, readonly (string | undefined)[]>();
  const limiter = deps.upgrades ?? new UpgradeLimiter();
  /** This instance's open upgraded connections. */
  const open = new Set<OpenUpgrade>();
  /** Open or opening upgraded connections per org key (`""`: none), for `perInstancePerOrg`. */
  const perOrg = new Map<string, number>();
  const api: Required<KernelExtensionNet> = {
    deviceEngine(name) {
      return {
        fetch: (path, init = {}) => deviceRequest(name, path, init, false),
        upgrade: (path, init) => deviceRequest(name, path, init, true),
      };
    },
    fetch(...args) {
      return request("ordinary", undefined, ...args);
    },
    websocket(url, opts = {}, credential, authoritySignal, heartbeat) {
      return openWebSocket(url, opts, credential, authoritySignal, heartbeat);
    },
    upgrade(url, init, credential, authoritySignal) {
      return openUpgrade(url, init, credential, authoritySignal);
    },
  };
  if (deps.isolated) deps.bindChannelFetch?.((...args) => request("channel", undefined, ...args));
  async function request(
    source: "ordinary" | "channel",
    bound: BoundDestination | undefined,
    ...[url, init, opts, authorizeWithoutAlias, credential, authoritySignal]: Parameters<
      KernelExtensionNet["fetch"]
    >
  ) {
    const ambient = currentScope();
    const orgs = [opts?.orgId, ambient?.kind === "org" ? ambient.orgId : undefined] as const;
    // Only ordinary isolated request bodies are metered by the RPC broker.
    const inProcess = deps.isolated !== true;
    const owner = orgs[0] ?? orgs[1];
    // Aggregate in-process chunks per request, even when the same body is sent concurrently.
    let encoded = 0;
    let settled = false;
    // The org's usage counts every chunk as it arrives. The metric adds the response's bytes once
    // its body ends or fails: one add per response instead of one per chunk.
    let received = 0;
    const accounting: HttpAccounting = {
      onResponseBytes: (bytes) => {
        if (bytes <= 0) return;
        received += bytes;
        if (owner !== undefined) deps.usage?.(owner, deps.plugin, "in", bytes);
      },
      onResponseSettled: () => {
        const bytes = received;
        received = 0;
        if (bytes > 0) recordExtensionNetBytes(deps.plugin, "in", bytes);
      },
    };
    if (inProcess) {
      accounting.onRequestBytes = (bytes) => {
        if (settled) meter(owner, "out", bytes);
        else encoded += bytes;
      };
    } else if (source === "channel") {
      accounting.onRequestBytes = (bytes) => meter(owner, "out", bytes);
    }
    const guard = pool ? new AbortController() : undefined;
    if (guard) pending.set(guard, orgs);
    try {
      return await fetch(
        url,
        init,
        opts,
        authorizeWithoutAlias,
        credential,
        authoritySignal,
        orgs,
        bound,
        accounting,
        guard?.signal,
      );
    } finally {
      if (guard) pending.delete(guard);
      // A disconnect or a refused redirect can follow a partial or complete upload.
      // A pre-dispatch refusal has no sent chunks. Late chunks are counted directly.
      settled = true;
      if (encoded > 0) meter(owner, "out", encoded);
    }
  }
  const route = platformRoute(deps.plugin);
  if (route) {
    const transport: PlatformTransport = async (
      { origin, org, credential, method, operation, init, model, idleTimeoutMs },
      current,
    ) => {
      try {
        const scope = currentScope();
        const policy = route.policy(operation, method, credential, init.method, model?.ids);
        if (
          !policy ||
          !org ||
          scope?.kind !== "org" ||
          scope.orgId !== org ||
          init.redirect !== "error" ||
          !current() ||
          platformOrigin(route, deps.config.get().net.privateEndpoints) !== origin
        )
          throw new Error(route.error);
        const placement = policy.placement;
        if (
          placement.kind === "path"
            ? model !== undefined
            : !model ||
              model.binding.origin !== origin ||
              model.credential.origin !== origin ||
              model.credential.placement?.kind !== placement.kind ||
              (placement.kind === "named-header" &&
                (model.credential.placement.kind !== "named-header" ||
                  model.credential.placement.name !== placement.name))
        )
          throw new Error(route.error);
        const path = (model?.binding.prefix ?? "") + policy.path;
        const url = new URL(path, origin);
        if (url.origin !== origin || url.pathname + (model ? url.search : "") !== path || url.hash)
          throw new Error(route.error);
        return await request(
          model ? "ordinary" : "channel",
          { route, current, keyless: model?.keyless },
          url.href,
          init,
          { orgId: org, ...(idleTimeoutMs !== undefined && { idleTimeoutMs }) },
          undefined,
          model?.credential,
          model?.authority,
        );
      } catch {
        // Transport exceptions can include credential-bearing paths.
        throw new Error(route.error);
      }
    };
    deps.bindPlatform?.(transport);
  }
  networkFences.set(api, (org) => {
    for (const [controller, orgs] of pending) {
      if (org === undefined || orgs.includes(org)) controller.abort();
    }
    // a revocation closes the instance's upgraded connections it covers, never waiting for them
    for (const connection of [...open]) {
      if (org === undefined || connection.orgs.includes(org)) {
        connection.close({ code: 1008, reason: "permission revoked", why: "revoked" });
      }
    }
    if (!pool) return;
    if (org === undefined) pool.reset();
    else pool.revokeOrg(org);
  });
  return api;

  /**
   * A serving instance's `ctx.signal` and grants outlive the request: with a pool the request
   * follows them through a linked signal, which the pool detaches when the request lets go of its
   * body and which is detached here when the request fails first (linked-signal.ts). The CLI path,
   * one dispatcher per request, keeps `AbortSignal.any`.
   */
  function fetch(
    url: string,
    init: RequestInit | undefined,
    opts: KernelFetchOptions | undefined,
    authorizeWithoutAlias: (() => Promise<void>) | undefined,
    credential: KernelNetCredential | KernelNetInjection | undefined,
    authoritySignal: AbortSignal | undefined,
    orgs: readonly [string | undefined, string | undefined],
    bound: BoundDestination | undefined,
    accounting: HttpAccounting,
    preflight?: AbortSignal,
  ): Promise<Response> {
    const link = pool
      ? linkSignals([deps.signal, init?.signal, preflight, authoritySignal])
      : undefined;
    // `send` is async: it never throws synchronously, so a rejection handler covers every failure
    return send(
      url,
      init,
      opts,
      authorizeWithoutAlias,
      credential,
      authoritySignal,
      orgs,
      preflight,
      link,
      bound,
      accounting,
    ).catch((e: unknown) => {
      link?.dispose();
      throw e;
    });
  }

  async function send(
    url: string,
    init: RequestInit | undefined,
    opts: KernelFetchOptions | undefined,
    authorizeWithoutAlias: (() => Promise<void>) | undefined,
    supplied: KernelNetCredential | KernelNetInjection | undefined,
    authoritySignal: AbortSignal | undefined,
    orgs: readonly [string | undefined, string | undefined],
    preflight: AbortSignal | undefined,
    link: LinkedSignal | undefined,
    bound: BoundDestination | undefined,
    accounting: HttpAccounting,
  ): Promise<Response> {
    const [orgId, tenant] = orgs;
    // Before any claim or I/O: a refused bound spends no reference and opens no connection.
    const idleRefusal = idleTimeoutRefusal(opts?.idleTimeoutMs, init?.signal != null);
    if (idleRefusal !== undefined) throw new TypeError(idleRefusal);
    const bodyTimeoutMs = effectiveIdleTimeout(opts?.idleTimeoutMs);
    let credential = supplied;
    if (opts?.secretRef !== undefined && credential === undefined) {
      // only a connector reference resolves here; it is spent by this claim whatever follows
      if (
        deps.connectorReferences === undefined ||
        orgId === undefined ||
        !isConnectorReference(opts.secretRef)
      ) {
        throw new Error(CONNECTOR_REFERENCE_UNAVAILABLE);
      }
      const claimed = deps.connectorReferences.claim({
        plugin: deps.plugin,
        orgId,
        ref: opts.secretRef,
        url,
      });
      let logged = false;
      credential = {
        kind: "injection",
        injection: claimed.injection,
        origins: claimed.origins,
        sources: [claimed.signal],
        ...(claimed.observe && { observe: claimed.observe }),
        rewritten: () => {
          if (logged) return;
          logged = true;
          deps.log.warn("ctx.net removed a reflected credential from a connector response", {
            plugin: deps.plugin,
            orgId,
          });
        },
      };
    }
    const authorities = authoritySignal ? [authoritySignal] : [];
    // abort-any(rare): only without a client pool (no current caller): one composite per request on
    // that path
    let signal =
      link?.signal ??
      AbortSignal.any([
        deps.signal,
        ...(init?.signal ? [init.signal] : []),
        ...(preflight ? [preflight] : []),
        ...authorities,
      ]);
    const followed: AbortSignal[] = [];
    const follow = (source: AbortSignal) => {
      followed.push(source);
      if (link) link.follow(source);
      // abort-any(rare): only without a client pool (no current caller): one composite per request
      // on that path
      else signal = AbortSignal.any([signal, source]);
    };
    const { policy, match, grantSignal } = await authorize(
      url,
      init?.method ?? "GET",
      init?.headers,
      orgId,
      [init?.signal, preflight, ...authorities],
      authorizeWithoutAlias,
      "fetch",
      undefined,
      bound,
      opts?.publicOnly,
      credential && !isInjection(credential) && credential.workspaceOrigin,
    );
    if (grantSignal) {
      authorities.push(grantSignal);
      follow(grantSignal);
    }
    const dispatch = (
      request: RequestInit,
      redirects: SafeFetchOptions["redirects"],
      fingerprint?: string,
      target: string = url,
    ) => {
      const options = {
        ...deps.seams,
        ...accounting,
        ...(redirects !== undefined && { redirects }),
        bodyTimeoutMs,
      };
      const requestWithSignal = { ...request, signal };
      return pool
        ? pool.fetchResponse(
            target,
            requestWithSignal,
            policy,
            options,
            [orgId, tenant, match?.alias, fingerprint],
            authorities,
            orgs,
            link,
          )
        : safeFetch(target, requestWithSignal, policy, options);
    };
    if (credential !== undefined && isInjection(credential)) {
      const injection = credential;
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        throw new Error(CONNECTOR_REFERENCE_UNAVAILABLE);
      }
      const headers = new Headers(init?.headers);
      // Plain http only where safeFetch itself allows it for this org's request: an origin the org
      // allows over http (an `http://host:port` allowance), or a loopback host under
      // `net.allowInsecureLoopback` (in-process instances only: local development and tests).
      const plainHttp =
        target.protocol === "http:" &&
        ((policy.trustedOrigins ?? []).some((origin) => sameOrigin(origin, target.origin)) ||
          (policy.allowInsecureLoopback && isLoopbackHost(normalizeHost(target.hostname))));
      if (
        orgId === undefined ||
        (target.protocol !== "https:" && !plainHttp) ||
        !injection.origins.includes(target.origin) ||
        target.username !== "" ||
        target.password !== "" ||
        ["host", "forwarded", "x-forwarded-host", ...AUTH_HEADERS].some((name) => headers.has(name))
      ) {
        throw new Error(CONNECTOR_REFERENCE_UNAVAILABLE);
      }
      let lifetime: LinkedSignal | undefined;
      try {
        for (const source of injection.sources) follow(source);
        signal.throwIfAborted();
        for (const [name, value] of Object.entries(injection.injection.headers)) {
          headers.set(name, value);
        }
        for (const [name, value] of Object.entries(injection.injection.query ?? {})) {
          target.searchParams.set(name, value);
        }
        const values = injectedValues(injection.injection);
        // With a pool, the request's own link ends when the pool releases the upstream body; the
        // sanitized response keeps a lifetime of its own until its reader is released.
        lifetime = link
          ? linkSignals([deps.signal, init?.signal, preflight, authoritySignal, ...followed])
          : undefined;
        const response = await dispatch(
          { ...init, headers },
          "refuse",
          fingerprint(["connector", ...values]),
          target.href,
        );
        // the issuer gates its refresh on this: only a 401 for its own credential counts
        injection.observe?.(response.status);
        const sanitized = sanitizePlacedCredential(
          response,
          values,
          lifetime?.signal ?? signal,
          () => injection.rewritten?.(),
        );
        bindCredentialResponse(sanitized, lifetime?.signal ?? signal, lifetime?.dispose);
        return sanitized;
      } catch (e) {
        lifetime?.dispose();
        if (e instanceof NetDeniedError) {
          const host = normalizeHost(target.hostname);
          throw refusal(
            new NetDeniedError(e.code, host, "The credentialed request was refused.", e.status),
            orgId,
          );
        }
        // Transport errors may contain outgoing header values, the URL's query or upstream text.
        throw new Error("The credentialed request failed.");
      }
    }
    if (credential !== undefined) {
      const target = new URL(url);
      const headers = new Headers(init?.headers);
      if (
        (credential.platformListing
          ? orgId !== undefined ||
            currentScope()?.kind !== "platform" ||
            !deps.isolated ||
            !credential.placement ||
            !authorizeWithoutAlias
          : orgId === undefined) ||
        target.protocol !== "https:" ||
        target.origin !== credential.origin ||
        target.username !== "" ||
        target.password !== "" ||
        ["host", "forwarded", "x-forwarded-host", ...AUTH_HEADERS].some((name) => headers.has(name))
      ) {
        throw new Error("The request secret reference is unavailable");
      }
      let lifetime: LinkedSignal | undefined;
      try {
        const apply =
          credential.placement && prepareCredentialPlacement(credential.placement, init);
        signal.throwIfAborted();
        const resolved = await credential.resolve();
        for (const source of resolved.sources) follow(source);
        if (resolved.timeoutMs !== undefined) {
          if (link) link.deadline(resolved.timeoutMs);
          // abort-any(rare): only without a client pool (no current caller): one composite per
          // credentialed request on that path
          else signal = AbortSignal.any([signal, AbortSignal.timeout(resolved.timeoutMs)]);
        }
        signal.throwIfAborted();
        const request = apply && !bound?.keyless ? apply(resolved.value) : { ...init, headers };
        if (!apply) headers.set("authorization", `Bearer ${bearerValue(resolved.value)}`);
        if (resolved.authoritySignal) authorities.push(resolved.authoritySignal);
        // With a pool, the request's own link ends when the pool releases the upstream body; the
        // sanitized response keeps a lifetime of its own until its reader is released.
        lifetime = link
          ? linkSignals([deps.signal, init?.signal, preflight, authoritySignal, ...followed])
          : undefined;
        if (resolved.timeoutMs !== undefined) lifetime?.deadline(resolved.timeoutMs);
        const response = await dispatch(
          request,
          "refuse",
          fingerprint([credential.authorityKey ?? null, resolved.value]),
        );
        const sanitized =
          credential.placement === undefined
            ? sanitizeCredentialedResponse(response, resolved.value)
            : sanitizePlacedCredential(
                response,
                [resolved.value, ...(resolved.additional ?? [])],
                lifetime?.signal ?? signal,
                () => credential.rewritten?.(),
              );
        bindCredentialResponse(sanitized, lifetime?.signal ?? signal, lifetime?.dispose);
        return sanitized;
      } catch (e) {
        lifetime?.dispose();
        if (bound?.keyless !== undefined) throw new Error(bound.route.error);
        if (e instanceof NetDeniedError) {
          const host = normalizeHost(target.hostname);
          throw refusal(
            new NetDeniedError(e.code, host, "The credentialed request was refused.", e.status),
            orgId,
            match?.alias,
            "fetch",
            credential.workspaceOrigin,
          );
        }
        // Transport errors may contain outgoing header values or arbitrary upstream text.
        throw new Error("The credentialed request failed.");
      }
    }
    try {
      const { request, header } = withoutProxyHeaders(init);
      let headerKey: string | undefined;
      if (pool && header !== undefined) {
        const auth = [...AUTH_HEADERS].map(header);
        if (auth.some((value) => value !== null)) headerKey = headerFingerprint(auth);
      }
      return await dispatch(request, init?.redirect === "manual" ? "return" : "refuse", headerKey);
    } catch (e) {
      throw refusal(e, orgId, match?.alias);
    }
  }

  /**
   * The destination authorization every `ctx.net` operation runs before any I/O: the org's
   * allowances with `orgId`. Only a bound host route may additionally use its pinned alias.
   * Without an org, a `net.privateEndpoints` alias granted to this plugin
   * that admits the request (its origin, path, method and operation), else public addresses only.
   * `own` are the call's own signals, checked once the allowances are read. Returns the policy
   * the connection is checked against, the alias match and the alias grant's revocation signal.
   */
  async function authorize(
    url: string,
    method: string,
    headers: RequestInit["headers"] | undefined,
    orgId: string | undefined,
    own: readonly (AbortSignal | null | undefined)[],
    authorizeWithoutAlias: (() => Promise<void>) | undefined,
    operation: NetOperation,
    upgrade?: PrivateEndpointUpgrade,
    bound?: BoundDestination,
    publicOnly = false,
    workspaceOrigin = false,
  ): Promise<{ policy: NetPolicy; match?: PrivateEndpointMatch; grantSignal?: AbortSignal }> {
    const cfg = deps.config.get();
    const net = cfg.net;
    const exemptions =
      orgId && !publicOnly
        ? await deps.allowances.policyFor(orgId)
        : { allowPrivateHosts: [], trustedOrigins: [] };
    let match: PrivateEndpointMatch | undefined;
    let privateEndpoint: NetPolicy["privateEndpoint"];
    let grantSignal: AbortSignal | undefined;
    // The caller's and the call's own signals stop the request here. The instance's retirement
    // (ctx.signal) does not: a request made after a revocation unloaded the instance is decided
    // by the grant first, so it gets the refusal rather than a bare abort.
    for (const signal of own) signal?.throwIfAborted();
    try {
      const endpoint = bound && net.privateEndpoints?.[bound.route.alias];
      const matches =
        !publicOnly && (orgId === undefined || bound)
          ? matchPrivateEndpoints(
              bound
                ? endpoint
                  ? { [bound.route.alias]: endpoint }
                  : {}
                : (net.privateEndpoints ?? {}),
              deps.plugin,
              url,
              method,
              headers,
              deps.privateEndpointDeclared,
              upgrade,
            )
          : [];
      let denied: { match: PrivateEndpointMatch; reason: PrivateEndpointRefusal } | undefined;
      for (const candidate of matches) {
        const grant = await deps.privateEndpointGranted(candidate.alias);
        if (!grant.allowed) {
          denied ??= { match: candidate, reason: grant.reason };
          continue;
        }
        match = candidate;
        grantSignal = grant.signal;
        privateEndpoint = aliasNetPolicy(match, cfg.extensionHost?.isolation?.engineUrl);
        break;
      }
      if (bound && denied) deps.privateEndpointDenied?.(bound.route.alias, denied.reason);
      if (
        bound &&
        (!match ||
          !grantSignal ||
          grantSignal.aborted ||
          !bound.current() ||
          platformOrigin(bound.route, deps.config.get().net.privateEndpoints) !==
            new URL(url).origin)
      )
        throw new Error(bound.route.error);
      if (match === undefined) {
        if (denied !== undefined) {
          // a closed instance's lease confirms nothing: only a recorded revocation is news
          if (deps.signal.aborted && denied.reason !== "revoked") throw closedError(operation);
          match = denied.match;
          deps.privateEndpointDenied?.(match.alias, denied.reason);
          const host = normalizeHost(new URL(match.origin).hostname);
          throw new NetDeniedError(
            "net.private_address",
            host,
            `Access to ${host} through the private endpoint alias ${match.alias} is refused: ${PRIVATE_ENDPOINT_REFUSAL[denied.reason]}.`,
          );
        }
        if (authorizeWithoutAlias) await authorizeWithoutAlias();
      }
    } catch (e) {
      if (bound?.keyless !== undefined) throw new Error(bound.route.error);
      throw refusal(
        e,
        orgId,
        match?.alias ??
          (e instanceof UndeclaredPrivateEndpointError ? e.aliases.join(", ") : undefined),
        operation,
        workspaceOrigin,
      );
    }
    // authorized, but the instance is gone: nothing may leave on its behalf
    if (deps.signal.aborted) throw closedError(operation);
    const policy: NetPolicy = {
      allowInsecureLoopback: !publicOnly && deps.isolated !== true && net.allowInsecureLoopback,
      allowPrivateHosts: exemptions.allowPrivateHosts,
      trustedOrigins: exemptions.trustedOrigins,
      ...proxyPolicy(net),
      extension: orgId ? { privateHint: ORG_PRIVATE_HINT } : noOrgHints(url, deps.plugin),
      ...(privateEndpoint !== undefined && { privateEndpoint }),
    };
    return {
      policy,
      ...(match !== undefined && { match }),
      ...(grantSignal !== undefined && { grantSignal }),
    };
  }

  function sameOrigin(configured: string, origin: string): boolean {
    try {
      return new URL(configured).origin === origin;
    } catch {
      return false;
    }
  }

  /** Meters egress bytes: metrics always, the usage counters for an org's work. */
  function meter(owner: string | undefined, direction: "in" | "out", bytes: number): void {
    if (bytes <= 0) return;
    recordExtensionNetBytes(deps.plugin, direction, bytes);
    if (owner !== undefined) deps.usage?.(owner, deps.plugin, direction, bytes);
  }

  function refuseIsolated(url: string, operation: NetOperation): never {
    let host = "";
    try {
      host = normalizeHost(new URL(url).hostname);
    } catch {
      // the URL is not even valid: the refusal still applies
    }
    throw refusal(
      new NetDeniedError("egress.upgrade_isolated_unsupported", host, ISOLATED_UPGRADE_MESSAGE),
      undefined,
      undefined,
      operation,
    );
  }

  async function openWebSocket(
    url: string,
    opts: ExtensionWebSocketOptions & { publicOnly?: true },
    credential: KernelNetCredential | undefined,
    authoritySignal: AbortSignal | undefined,
    heartbeat?: "slack-v1",
  ): Promise<ExtensionWebSocket> {
    const protocols =
      opts.protocols === undefined
        ? []
        : typeof opts.protocols === "string"
          ? [opts.protocols]
          : [...opts.protocols];
    const cfg = upgradeConfig(deps.config);
    const opened = await openUpgraded(
      "websocket",
      url,
      {
        method: "GET",
        headers: handshakeHeaders(opts.headers, true),
        orgId: opts.orgId,
        secretRef: opts.secretRef,
        signal: opts.signal,
        redirect: opts.redirect ?? "error",
        ...(opts.publicOnly && { publicOnly: true }),
      },
      credential,
      authoritySignal,
      cfg,
      (socket, target, headers, signal) =>
        websocketHandshake(
          socket,
          target,
          { protocols, headers, maxPayload: cfg.maxMessageBytes },
          signal,
        ),
    );
    const ws = new KernelWebSocket(
      opened.value,
      opened.url,
      (close, ping) =>
        new ConnectionGuard(
          { ...opened.policy, slackHeartbeat: heartbeat === "slack-v1" },
          close,
          ping,
        ),
      (why) => opened.closed(why),
    );
    opened.track((close) => ws.closeByKernel(close));
    return opts.publicOnly ? Object.assign(ws, { guardIdleMs: opened.policy.idleMs }) : ws;
  }

  async function openUpgrade(
    url: string,
    init: ExtensionUpgradeInit,
    credential: KernelNetCredential | undefined,
    authoritySignal: AbortSignal | undefined,
  ): Promise<ExtensionUpgradeResult> {
    const token = init?.protocol;
    if (typeof token !== "string" || !UPGRADE_TOKEN_RE.test(token)) {
      throw new TypeError("init.protocol must be an HTTP token such as tcp");
    }
    if (token.toLowerCase() === "websocket") {
      throw new TypeError("Use ctx.net.websocket for WebSockets");
    }
    const method = (init.method ?? "GET").toUpperCase();
    if (!/^[A-Z]{1,16}$/.test(method)) throw new TypeError("init.method must be an HTTP method");
    const body = typeof init.body === "string" ? new TextEncoder().encode(init.body) : init.body;
    if (body !== undefined && !(body instanceof Uint8Array)) {
      throw new TypeError("init.body must be a string or bytes");
    }
    if (body !== undefined && body.byteLength > UPGRADE_BODY_MAX) {
      throw new TypeError("init.body exceeds 64 KiB");
    }
    const cfg = upgradeConfig(deps.config);
    const opened = await openUpgraded(
      "upgrade",
      url,
      {
        method,
        headers: handshakeHeaders(init.headers, false),
        orgId: init.orgId,
        secretRef: init.secretRef,
        signal: init.signal,
        redirect: init.redirect ?? "error",
        token,
      },
      credential,
      authoritySignal,
      cfg,
      (socket, target, headers, signal) =>
        upgradeHandshake(socket, target, { method, headers, body, token }, signal),
    );
    const answer = opened.value;
    const headers = new Headers();
    for (const [name, value] of answer.headers) {
      if (opened.secret !== undefined && (AUTH_HEADERS.has(name) || value.includes(opened.secret)))
        continue;
      headers.append(name, value);
    }
    const socket = answer.socket;
    if (socket === undefined) {
      opened.release();
      return { status: answer.status, headers };
    }
    const { duplex, kernelClose } = upgradeDuplex(
      socket,
      (close) => new ConnectionGuard(opened.policy, close),
      ({ why }) => opened.closed(why),
    );
    opened.track(kernelClose);
    return { status: answer.status, headers, socket: duplex };
  }

  /**
   * Authorizes, connects and completes an upgrade handshake, hop by hop. Each hop (the request
   * and every followed same-origin redirect; a cross-origin one is refused) is authorized again
   * (a hop under another alias moves the limiter reservation to it), checked (`checkEgress`: scheme,
   * proxy, one DNS resolution, every address), dialed to the checked addresses only and given its
   * own handshake deadline. The concurrency caps are counted before the first byte leaves; the
   * returned handle registers the open connection for revocation and the instance's retirement,
   * or releases the counts when there is no connection to keep.
   */
  async function openUpgraded<T>(
    kind: UpgradeKind,
    rawUrl: string,
    req: {
      method: string;
      headers: Headers;
      orgId: string | undefined;
      secretRef: unknown;
      signal: AbortSignal | undefined;
      redirect: "follow" | "error";
      token?: string;
      publicOnly?: boolean;
    },
    credential: KernelNetCredential | undefined,
    authoritySignal: AbortSignal | undefined,
    cfg: UpgradeLimitsConfig,
    handshake: (
      socket: Socket,
      target: URL,
      headers: Headers,
      signal: AbortSignal,
    ) => Promise<HandshakeOutcome<T>>,
  ): Promise<{
    value: T;
    url: string;
    policy: ConnectionPolicy;
    secret?: string;
    release(): void;
    closed(why: UpgradeCloseReason): void;
    track(close: (close: KernelClose) => void): void;
  }> {
    if (req.secretRef !== undefined && credential === undefined) {
      throw new Error("The request secret reference is unavailable");
    }
    const ambient = currentScope();
    const orgs = [req.orgId, ambient?.kind === "org" ? ambient.orgId : undefined] as const;
    const [orgId] = orgs;
    const owner = orgs[0] ?? orgs[1];
    let url = upgradeUrl(rawUrl, kind, orgId);
    const firstHost = normalizeHost(url.hostname);
    if (deps.signal.aborted) throw closedError(kind);
    req.signal?.throwIfAborted();
    authoritySignal?.throwIfAborted();
    const releaseInstance = reserveInstance(owner, cfg, firstHost, orgId, kind);
    let releaseLimiter: (() => void) | undefined;
    const release = () => {
      releaseLimiter?.();
      releaseLimiter = undefined;
      releaseInstance();
    };
    const headers = req.headers;
    let alias: string | undefined;
    let resolved: Awaited<ReturnType<KernelNetCredential["resolve"]>> | undefined;
    // In flight, a handshake is pending like a fetch: a revocation hint (fenceExtensionNet) for
    // its orgs aborts it, so nothing opens after the fence.
    const inFlight = new AbortController();
    pending.set(inFlight, orgs);
    let orgOverride: number | undefined;
    /** The alias the limiter reservation counts (a same-origin hop may land under another). */
    let reservedAlias: string | undefined;
    try {
      for (let hop = 0; ; hop++) {
        const target = httpForm(url);
        const host = normalizeHost(target.hostname);
        const auth = await authorize(
          target.href,
          req.method,
          headers,
          orgId,
          [req.signal, authoritySignal],
          undefined,
          kind,
          kind === "websocket"
            ? { operation: "websocket" }
            : { operation: "upgrade", ...(req.token !== undefined && { token: req.token }) },
          undefined,
          req.publicOnly,
        );
        alias = auth.match?.alias;
        if (hop === 0) {
          orgOverride =
            owner === undefined ? undefined : await deps.upgradeOverride?.(deps.plugin, owner);
        }
        if (hop === 0 || alias !== reservedAlias) {
          // the first hop, or a same-origin hop under another alias: count against that alias
          // (released first, so the move never counts the connection twice)
          releaseLimiter?.();
          releaseLimiter = undefined;
          try {
            releaseLimiter = limiter.reserve(
              {
                plugin: deps.plugin,
                orgId: owner,
                alias,
                aliasMax: auth.match?.limits?.maxConnections,
                orgOverride,
                host,
              },
              cfg,
            );
          } catch (e) {
            throw refusal(e, orgId, alias, kind);
          }
          reservedAlias = alias;
        }
        const link = linkSignals([
          deps.signal,
          req.signal,
          authoritySignal,
          auth.grantSignal,
          inFlight.signal,
        ]);
        link.deadline(cfg.handshakeTimeoutMs);
        try {
          // without a credential the plugin's proxy headers are dropped, as for a fetch; a
          // credentialed handshake refuses them below
          let hopHeaders = credential === undefined ? stripProxyHeaders(headers) : headers;
          if (credential !== undefined) {
            hopHeaders = new Headers(headers);
            if (
              orgId === undefined ||
              target.protocol !== "https:" ||
              target.origin !== credential.origin ||
              target.username !== "" ||
              target.password !== "" ||
              ["forwarded", "x-forwarded-host", ...AUTH_HEADERS].some((name) =>
                hopHeaders.has(name),
              )
            ) {
              throw new Error("The request secret reference is unavailable");
            }
            resolved ??= await credential.resolve();
            for (const source of resolved.sources) link.follow(source);
            if (credential.placement === undefined) {
              hopHeaders.set("authorization", `Bearer ${bearerValue(resolved.value)}`);
            } else {
              const apply = prepareCredentialPlacement(credential.placement, {
                method: req.method,
                headers: hopHeaders,
              });
              hopHeaders = new Headers(apply(resolved.value).headers);
            }
          }
          const checked = await checkEgress(
            target.href,
            auth.policy,
            {
              ...(deps.seams?.lookup !== undefined && { lookup: deps.seams.lookup }),
              ...(deps.seams?.testResolution !== undefined && {
                testResolution: deps.seams.testResolution,
              }),
            },
            link.signal,
          );
          // CONNECT sends the hostname even after a local DNS check. The proxy
          // can resolve it independently, so only a direct dial can pin the IP.
          if (req.publicOnly && (checked.route.proxyUrl !== undefined || !checked.route.ips.length))
            throw new Error("socket_address_unpinned");
          const socket = await dialChecked(
            checked,
            {
              ...deps.seams?.upgrade,
              ...(deps.seams?.testResolution !== undefined && {
                testResolution: deps.seams.testResolution,
              }),
            },
            link.signal,
            cfg.handshakeTimeoutMs,
          );
          const outcome = await handshake(socket, url, hopHeaders, link.signal);
          if (outcome.kind === "done") {
            const grants = [
              authoritySignal,
              auth.grantSignal,
              ...(resolved?.sources ?? []),
              resolved?.authoritySignal,
            ].filter((signal): signal is AbortSignal => signal !== undefined);
            return {
              value: outcome.value,
              url: url.href,
              ...(resolved !== undefined && { secret: resolved.value }),
              ...connection({
                kind,
                cfg,
                orgs,
                owner,
                signal: req.signal,
                release,
                match: auth.match,
                grants,
              }),
            };
          }
          if (req.redirect !== "follow") {
            throw new NetDeniedError(
              "net.redirect",
              host,
              `${host} answered the ${kind} handshake with a redirect (${outcome.status}); pass redirect: "follow" to follow it.`,
              outcome.status,
            );
          }
          if (hop >= UPGRADE_MAX_REDIRECTS) {
            throw new NetDeniedError(
              "net.redirect",
              host,
              `${host} redirected the ${kind} handshake more than ${UPGRADE_MAX_REDIRECTS} times.`,
              outcome.status,
            );
          }
          let next: URL;
          try {
            next = new URL(outcome.location, target);
          } catch {
            throw new NetDeniedError(
              "net.redirect",
              host,
              `${host} redirected the ${kind} handshake to an invalid location.`,
              outcome.status,
            );
          }
          next = upgradeUrl(next.href, kind, orgId);
          const nextOrigin = httpForm(next).origin;
          if (nextOrigin !== target.origin) {
            // RFC 6455 clients do not follow handshake redirects; a cross-origin hop would carry
            // the extension's headers, subprotocols and credential to another server and leave
            // the first origin's caps, so it is never followed
            throw new NetDeniedError(
              "net.redirect",
              host,
              `${host} redirected the ${kind} handshake to another origin (${nextOrigin}); cross-origin redirects of a WebSocket or upgrade handshake are not followed. Connect to ${nextOrigin} directly if it is the intended endpoint.`,
              outcome.status,
            );
          }
          url = next;
        } catch (e) {
          if (inFlight.signal.aborted && !req.signal?.aborted && !deps.signal.aborted) {
            throw new Error(
              `The ${kind} handshake to ${host} was stopped: the extension's network permission was revoked`,
            );
          }
          if (
            link.signal.aborted &&
            (link.signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError" &&
            !req.signal?.aborted &&
            !deps.signal.aborted
          ) {
            throw new Error(
              `The ${kind} handshake to ${host} did not complete within ${cfg.handshakeTimeoutMs} ms (net.upgrades.handshakeTimeoutMs)`,
            );
          }
          throw e;
        } finally {
          link.dispose();
        }
      }
    } catch (e) {
      release();
      if (deps.signal.aborted && !(e instanceof SdkNetDeniedError)) throw closedError(kind);
      if (e instanceof NetDeniedError) {
        throw refusal(
          credential !== undefined
            ? new NetDeniedError(e.code, e.host, "The credentialed request was refused.", e.status)
            : e,
          orgId,
          alias,
          kind,
        );
      }
      if (credential !== undefined && !(e instanceof SdkNetDeniedError)) {
        // transport errors may carry outgoing header values or upstream text
        throw new Error("The credentialed request failed.");
      }
      throw e;
    } finally {
      pending.delete(inFlight);
    }
  }

  function connection({
    kind,
    cfg,
    orgs,
    owner,
    signal: callerSignal,
    release,
    match,
    grants,
  }: {
    kind: UpgradeKind;
    cfg: UpgradeLimitsConfig;
    orgs: readonly (string | undefined)[];
    owner: string | undefined;
    signal: AbortSignal | undefined;
    release: () => void;
    match?: PrivateEndpointMatch | undefined;
    grants: AbortSignal[];
  }) {
    const limits = match?.limits;
    const policy: ConnectionPolicy = {
      plugin: deps.plugin,
      kind,
      maxMessageBytes: cfg.maxMessageBytes,
      maxBytesIn: limits?.maxBytesIn,
      maxBytesOut: limits?.maxBytesOut,
      idleMs: Math.min(cfg.idleSeconds, limits?.idleSeconds ?? Number.POSITIVE_INFINITY) * 1000,
      ...(kind === "websocket" && { pingMs: cfg.pingSeconds * 1000 }),
      ...(limits?.maxDurationSeconds !== undefined && {
        maxDurationMs: limits.maxDurationSeconds * 1000,
      }),
      bucket: limiter.bucket(deps.plugin, cfg),
      meter: (direction, bytes) => meter(owner, direction, bytes),
    };
    let detach = () => {};
    let entry: OpenUpgrade | undefined;
    let ended = false;
    return {
      policy,
      release,
      closed(why: UpgradeCloseReason) {
        if (ended) return;
        ended = true;
        detach();
        if (entry) open.delete(entry);
        release();
        recordUpgradeClosed(deps.plugin, kind, why);
      },
      track(close: (close: KernelClose) => void) {
        entry = { orgs, close };
        open.add(entry);
        recordUpgradeOpened(deps.plugin, kind);
        const listeners: [AbortSignal, () => void][] = [
          [deps.signal, () => close({ code: 1001, reason: "going away", why: "retired" })],
          ...grants.map(
            (signal) =>
              [
                signal,
                () => close({ code: 1008, reason: "permission revoked", why: "revoked" }),
              ] as [AbortSignal, () => void],
          ),
        ];
        if (callerSignal !== undefined) {
          listeners.push([callerSignal, () => close({ code: 1000, reason: "", why: "caller" })]);
        }
        for (const [signal, listener] of listeners) {
          signal.addEventListener("abort", listener, { once: true });
        }
        detach = () => {
          for (const [signal, listener] of listeners) {
            signal.removeEventListener("abort", listener);
          }
        };
        // a source that ended while the handshake completed
        for (const [signal, listener] of listeners) {
          if (signal.aborted) {
            listener();
            break;
          }
        }
      },
    };
  }

  function reserveInstance(
    owner: string | undefined,
    cfg: UpgradeLimitsConfig,
    firstHost: string,
    orgId: string | undefined,
    kind: UpgradeKind,
  ) {
    const orgKey = owner ?? "";
    if ((perOrg.get(orgKey) ?? 0) >= cfg.perInstancePerOrg) {
      throw refusal(
        new NetDeniedError(
          "egress.upgrade_limit",
          firstHost,
          `Too many upgraded connections: this extension instance holds ${cfg.perInstancePerOrg} for ${owner === undefined ? "the deployment" : "this organization"} (net.upgrades.perInstancePerOrg). Close an open connection and retry, or ask a super admin to raise net.upgrades.`,
        ),
        orgId,
        undefined,
        kind,
      );
    }
    perOrg.set(orgKey, (perOrg.get(orgKey) ?? 0) + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;

      const left = (perOrg.get(orgKey) ?? 1) - 1;
      if (left <= 0) perOrg.delete(orgKey);
      else perOrg.set(orgKey, left);
    };
  }

  function deviceRequest(
    name: string,
    path: string,
    init: DeviceEngineRequest,
    upgrade: false,
  ): Promise<Response>;
  function deviceRequest(
    name: string,
    path: string,
    init: DeviceEngineUpgrade,
    upgrade: true,
  ): Promise<ExtensionUpgradeResult>;
  async function deviceRequest(
    name: string,
    path: string,
    init: DeviceEngineRequest | DeviceEngineUpgrade,
    upgrade: boolean,
  ): Promise<Response | ExtensionUpgradeResult> {
    const ambient = currentScope();
    const owner = ambient?.kind === "org" ? ambient.orgId : undefined;
    const guard = new AbortController();
    pending.set(guard, [owner]);
    const link = linkSignals([deps.signal, guard.signal]);
    let releaseInstance: (() => void) | undefined;
    let releaseLimit: (() => void) | undefined;
    const release = () => {
      releaseInstance?.();
      releaseLimit?.();
      releaseLimit = undefined;
    };
    let retained = false;
    try {
      if (deps.isolated && upgrade) refuseIsolated("", "upgrade");
      const config = deps.config.get();
      const engines = config.net.deviceEngines;
      if (
        deps.isolated ||
        typeof name !== "string" ||
        !PRIVATE_ENDPOINT_ALIAS_RE.test(name) ||
        !engines ||
        !Object.hasOwn(engines, name)
      )
        throw engineDenied();
      const engine = engines[name];
      const isolation = config.extensionHost.isolation;
      if (
        !engine?.plugins.includes(deps.plugin) ||
        collidesWithIsolation(engine.endpoint, isolation?.engineUrl)
      )
        throw engineDenied();
      if (
        !init ||
        typeof init !== "object" ||
        Object.keys(init).some((k) => k !== "signal" && k !== "body" && (upgrade || k !== "method"))
      )
        throw engineDenied();
      const { body, signal } = init;
      const method = upgrade ? "POST" : ((init as DeviceEngineRequest).method ?? "GET");
      const op = checkEngineRequest(engine, path, method, body, upgrade);
      if (!op) throw engineDenied();
      link.follow(signal);
      link.signal.throwIfAborted();
      const grant = await deps.deviceEngineGrant?.(name);
      if (!grant) throw engineDenied();
      link.follow(grant);
      link.signal.throwIfAborted();
      const cfg = upgradeConfig(deps.config);
      if (upgrade) {
        releaseInstance = reserveInstance(owner, cfg, "device-engine", owner, "upgrade");
        const orgOverride =
          owner === undefined ? undefined : await deps.upgradeOverride?.(deps.plugin, owner);
        releaseLimit = limiter.reserve(
          { plugin: deps.plugin, orgId: owner, orgOverride, host: "device-engine" },
          cfg,
        );
      }
      const answer = await engineExchange(
        deps.seams?.fakeEngine,
        engine,
        isolation !== undefined,
        op,
        path,
        body,
        link,
        cfg.handshakeTimeoutMs,
      );
      if (link.signal.aborted) {
        answer.socket?.destroy();
        throw engineDenied();
      }
      meter(owner, "out", Buffer.byteLength(body ?? ""));
      meter(owner, "in", answer.bytes.length);
      const status = answer.status;
      if (upgrade) {
        const headers = new Headers();
        if (!answer.socket) return { status, headers };
        const opened = connection({
          kind: "upgrade",
          cfg,
          orgs: [owner],
          owner,
          signal,
          release,
          grants: [grant, guard.signal],
        });
        const { duplex, kernelClose } = upgradeDuplex(
          answer.socket,
          (close) => new ConnectionGuard(opened.policy, close),
          ({ why }) => opened.closed(why),
        );
        opened.track(kernelClose);
        retained = true;
        return { status, headers, socket: duplex };
      }
      if (!answer.bytes.length) return new Response(null, { status });
      link.deadline(ENGINE_DEADLINES_MS.unread);
      // The body was validated in full. Retain the fence until consumed, cancelled
      // or expired, so revocation also removes pending reads.
      const finish = () => {
        pending.delete(guard);
        link.dispose();
      };
      const stream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            link.signal.addEventListener(
              "abort",
              () => {
                controller.error(engineDenied());
                finish();
              },
              { once: true },
            );
          },
          pull(controller) {
            controller.enqueue(new Uint8Array(answer.bytes));
            controller.close();
            finish();
          },
          cancel: finish,
        },
        { highWaterMark: 0 },
      );
      const response = new Response(stream, {
        status,
        headers: { "content-type": "application/json" },
      });
      retained = true;
      return response;
    } catch (error) {
      throw refusal(error, owner, undefined, upgrade ? "upgrade" : "fetch");
    } finally {
      if (!retained || upgrade) {
        pending.delete(guard);
        link.dispose();
      }
      if (!retained) release();
    }
  }

  /** The URL of an upgrade as given, with its scheme checked for the operation. */
  function upgradeUrl(raw: string, kind: UpgradeKind, orgId: string | undefined): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw refusal(
        new NetDeniedError("net.insecure_url", "", "The URL is not valid."),
        orgId,
        undefined,
        kind,
      );
    }
    const allowed = kind === "websocket" ? ["wss:", "ws:", "https:", "http:"] : ["https:", "http:"];
    if (!allowed.includes(url.protocol) || url.hash !== "") {
      const host = normalizeHost(url.hostname);
      throw refusal(
        new NetDeniedError(
          "net.insecure_url",
          host,
          `The URL must use ${kind === "websocket" ? "wss" : "https"} and carry no fragment (${host}).`,
        ),
        orgId,
        undefined,
        kind,
      );
    }
    return url;
  }

  /** A kernel refusal logged and turned into the SDK's error; anything else passes through. */
  function closedError(operation: NetOperation = "fetch"): Error {
    return new Error(
      `plugin ${deps.plugin}: ctx is closed; net.${operation} is not allowed after close`,
    );
  }

  function refusal(
    e: unknown,
    orgId: string | undefined,
    alias?: string,
    operation: NetOperation = "fetch",
    workspaceOrigin = false,
  ): unknown {
    if (!(e instanceof NetDeniedError)) return e;
    if (workspaceOrigin && e.code === "net.redirect") {
      deps.log.warn("Workspace request refused", {
        code: "workspace_redirect",
        plugin: deps.plugin,
        orgId,
      });
    } else {
      deps.log.warn(`ctx.net.${operation} refused a request`, {
        plugin: deps.plugin,
        orgId: orgId ?? null,
        ...(!workspaceOrigin && { host: e.host }),
        code: e.code,
        ...(!workspaceOrigin && alias !== undefined && { privateEndpoint: alias }),
      });
    }
    return new SdkNetDeniedError(e.code, e.host, e.message, e.status);
  }
}
