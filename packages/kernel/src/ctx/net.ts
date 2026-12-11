import { createHmac, randomBytes } from "node:crypto";
import type { CredentialPlacementDeclaration } from "@capybara-hq/plugin-sdk";
import {
  type ExtensionNet,
  type Logger,
  NetDeniedError as SdkNetDeniedError,
} from "@capybara-hq/plugin-sdk";
import type { Agent } from "undici";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { currentScope } from "../infra/database/org-scope.js";
import { type LinkedSignal, linkSignals } from "../linked-signal.js";
import { PinnedClientPool } from "../net/pinned-client-pool.js";
import { aliasConfigHint, BROKERED_ENDPOINT_PINS } from "../net/private-endpoint-preflight.js";
import {
  aliasNetPolicy,
  matchPrivateEndpoints,
  type PrivateEndpointMatch,
  UndeclaredPrivateEndpointError,
} from "../net/private-endpoints.js";
import {
  type LookupFn,
  NetDeniedError,
  type NetPolicy,
  normalizeHost,
} from "../net/public-address.js";
import { type SafeFetchOptions, safeFetch, type TestResolution } from "../net/safe-fetch.js";
import type { OrgNetworkAllowances } from "../orgs/network-allowances.service.js";
import {
  bearerValue,
  prepareCredentialPlacement,
  sanitizePlacedCredential,
} from "./credential-placement.js";

/** Tests only: `safeFetch`'s DNS and dispatcher seams for `ctx.net`. */
export type ExtensionNetSeams = {
  /** The isolation test harness's resolution (`KERNEL_ISOLATION_TEST_SEAMS`; never config). */
  testResolution?: TestResolution;
  lookup?: LookupFn;
  dispatcherFor?: (ips: string[]) => Agent;
  proxyDispatcherFor?: (proxyUrl: string) => Agent;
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
  /** Tests only: `safeFetch`'s DNS and dispatcher seams. */
  seams?: ExtensionNetSeams;
};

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

/** Resolved only on the host, after the broker has claimed an invocation's reference. */
export interface KernelNetCredential {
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

/** The host can require its broker policy and supply a credential without exposing it to the SDK. */
export type KernelExtensionNet = {
  fetch(
    ...args: [
      ...Parameters<ExtensionNet["fetch"]>,
      authorizeWithoutAlias?: () => Promise<void>,
      credential?: KernelNetCredential,
      authoritySignal?: AbortSignal,
    ]
  ): Promise<Response>;
};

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
          ...(net.httpsProxy !== undefined && {
            proxy: { url: net.httpsProxy, noProxy: net.noProxy },
          }),
        },
        { ...deps.seams, maxBytes: 64 * 1024, redirects: "refuse" },
        consume,
      );
    },
  };
}

/**
 * `ctx.net` (plugin safe fetch spec): the kernel's guarded client (`safeFetch`) for URLs a person
 * supplied. Per call:
 * - the policy is built fresh: `net.allowInsecureLoopback` (local development and tests, in-process
 *   instances only; never an isolated one), the org's allowances read from
 *   PG when `opts.orgId` is given (no cache: a removal applies to the next request on every
 *   replica; another org's allowances never apply), public addresses only without an org, and the
 *   deployment's egress proxy (`net.httpsProxy` / `net.noProxy`: a proxied https request is
 *   resolved by the proxy, which then owns SSRF protection; IP-literal targets are still checked);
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
 *   host and code (never the URL's path, query or headers).
 */
export function createExtensionNet(
  deps: ExtensionNetServices & {
    log: Pick<Logger, "warn">;
    plugin: string;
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
): KernelExtensionNet {
  // Serving destinations include HTTP/1.1, where overlapping bodies need independent sockets.
  // Eight sockets per origin let a small burst make progress while bounding idle H1 sockets and
  // the number of H2 sessions Undici can open before ALPN completes.
  const pool = deps.reuseConnections ? new PinnedClientPool(undefined, 8) : undefined;
  const partitionKey = pool ? randomBytes(32) : undefined;
  if (pool) {
    if (deps.signal.aborted) pool.close();
    else deps.signal.addEventListener("abort", () => pool.close(), { once: true });
  }
  const fingerprint = (values: readonly (string | null)[]) =>
    partitionKey && createHmac("sha256", partitionKey).update(JSON.stringify(values)).digest("hex");

  const pending = new Map<AbortController, readonly (string | undefined)[]>();
  const api: KernelExtensionNet = {
    async fetch(url, init, opts, authorizeWithoutAlias, credential, authoritySignal) {
      const ambient = currentScope();
      const orgs = [opts?.orgId, ambient?.kind === "org" ? ambient.orgId : undefined] as const;
      if (!pool) {
        return fetch(url, init, opts, authorizeWithoutAlias, credential, authoritySignal, orgs);
      }
      const guard = new AbortController();
      pending.set(guard, orgs);
      try {
        return await fetch(
          url,
          init,
          opts,
          authorizeWithoutAlias,
          credential,
          authoritySignal,
          orgs,
          guard.signal,
        );
      } finally {
        pending.delete(guard);
      }
    },
  };
  if (pool) {
    networkFences.set(api, (org) => {
      for (const [controller, orgs] of pending) {
        if (org === undefined || orgs.includes(org)) controller.abort();
      }
      if (org === undefined) pool.reset();
      else pool.revokeOrg(org);
    });
  }
  return api;

  /**
   * A serving instance's `ctx.signal` and grants outlive the request: with a pool the request
   * follows them through a linked signal, which the pool detaches when the request lets go of its
   * body and which is detached here when the request fails first (linked-signal.ts). The CLI path,
   * one dispatcher per request, keeps `AbortSignal.any`.
   */
  async function fetch(
    url: string,
    init: RequestInit | undefined,
    opts: Parameters<ExtensionNet["fetch"]>[2],
    authorizeWithoutAlias: (() => Promise<void>) | undefined,
    credential: KernelNetCredential | undefined,
    authoritySignal: AbortSignal | undefined,
    orgs: readonly [string | undefined, string | undefined],
    preflight?: AbortSignal,
  ): Promise<Response> {
    const link = pool
      ? linkSignals([deps.signal, init?.signal, preflight, authoritySignal])
      : undefined;
    try {
      return await send(
        url,
        init,
        opts,
        authorizeWithoutAlias,
        credential,
        authoritySignal,
        orgs,
        preflight,
        link,
      );
    } catch (e) {
      link?.dispose();
      throw e;
    }
  }

  async function send(
    url: string,
    init: RequestInit | undefined,
    opts: Parameters<ExtensionNet["fetch"]>[2],
    authorizeWithoutAlias: (() => Promise<void>) | undefined,
    credential: KernelNetCredential | undefined,
    authoritySignal: AbortSignal | undefined,
    orgs: readonly [string | undefined, string | undefined],
    preflight: AbortSignal | undefined,
    link: LinkedSignal | undefined,
  ): Promise<Response> {
    if (opts?.secretRef !== undefined && credential === undefined) {
      throw new Error("The request secret reference is unavailable");
    }
    const [orgId, tenant] = orgs;
    const authorities = authoritySignal ? [authoritySignal] : [];
    const cfg = deps.config.get();
    const net = cfg.net;
    const exemptions = orgId
      ? await deps.allowances.policyFor(orgId)
      : { allowPrivateHosts: [], trustedOrigins: [] };
    let match: PrivateEndpointMatch | undefined;
    let privateEndpoint: NetPolicy["privateEndpoint"];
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
    // The caller's and the call's own signals stop the request here. The instance's retirement
    // (ctx.signal) does not: a request made after a revocation unloaded the instance is decided
    // by the grant first, so it gets the refusal rather than a bare abort.
    for (const own of [init?.signal, preflight, ...authorities]) own?.throwIfAborted();
    try {
      const matches =
        orgId === undefined
          ? matchPrivateEndpoints(
              net.privateEndpoints ?? {},
              deps.plugin,
              url,
              init?.method ?? "GET",
              init?.headers,
              deps.privateEndpointDeclared,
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
        if (grant.signal) {
          authorities.push(grant.signal);
          follow(grant.signal);
        }
        privateEndpoint = aliasNetPolicy(match, cfg.extensionHost?.isolation?.engineUrl);
        break;
      }
      if (match === undefined) {
        if (denied !== undefined) {
          // a closed instance's lease confirms nothing: only a recorded revocation is news
          if (deps.signal.aborted && denied.reason !== "revoked") throw closedError();
          match = denied.match;
          deps.privateEndpointDenied?.(match.alias, denied.reason);
          const host = normalizeHost(new URL(match.origin).hostname);
          throw new NetDeniedError(
            "net.private_address",
            host,
            `Access to ${host} through the private endpoint alias ${match.alias} is refused: ${PRIVATE_ENDPOINT_REFUSAL[denied.reason]}.`,
          );
        }
        await authorizeWithoutAlias?.();
      }
    } catch (e) {
      throw refusal(
        e,
        orgId,
        match?.alias ??
          (e instanceof UndeclaredPrivateEndpointError ? e.aliases.join(", ") : undefined),
      );
    }
    // authorized, but the instance is gone: nothing may leave on its behalf
    if (deps.signal.aborted) throw closedError();
    const policy: NetPolicy = {
      allowInsecureLoopback: deps.isolated !== true && net.allowInsecureLoopback,
      allowPrivateHosts: exemptions.allowPrivateHosts,
      trustedOrigins: exemptions.trustedOrigins,
      ...(net.httpsProxy !== undefined && {
        proxy: { url: net.httpsProxy, noProxy: net.noProxy },
      }),
      extension: orgId
        ? { privateHint: ORG_PRIVATE_HINT }
        : {
            privateHint: noOrgPrivateHint(url, deps.plugin),
            insecureHint: noOrgPrivateHint(url, deps.plugin),
          },
      ...(privateEndpoint !== undefined && { privateEndpoint }),
    };
    const dispatch = (
      request: RequestInit,
      redirects: SafeFetchOptions["redirects"],
      fingerprint?: string,
    ) => {
      const options = { ...deps.seams, ...(redirects !== undefined && { redirects }) };
      const requestWithSignal = { ...request, signal };
      return pool
        ? pool.fetchResponse(
            url,
            requestWithSignal,
            policy,
            options,
            [orgId, tenant, match?.alias, fingerprint],
            authorities,
            orgs,
            link?.dispose,
          )
        : safeFetch(url, requestWithSignal, policy, options);
    };
    if (credential !== undefined) {
      const target = new URL(url);
      const headers = new Headers(init?.headers);
      if (
        orgId === undefined ||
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
        const request = apply ? apply(resolved.value) : { ...init, headers };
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
        if (e instanceof NetDeniedError) {
          const host = normalizeHost(target.hostname);
          throw refusal(
            new NetDeniedError(e.code, host, "The credentialed request was refused.", e.status),
            orgId,
            match?.alias,
          );
        }
        // Transport errors may contain outgoing header values or arbitrary upstream text.
        throw new Error("The credentialed request failed.");
      }
    }
    try {
      let headerFingerprint: string | undefined;
      if (pool && init?.headers !== undefined) {
        const headers = new Headers(init.headers);
        const auth = [...AUTH_HEADERS].map((name) => headers.get(name));
        if (auth.some((value) => value !== null)) headerFingerprint = fingerprint(auth);
      }
      return await dispatch(
        init ?? {},
        init?.redirect === "manual" ? "return" : "refuse",
        headerFingerprint,
      );
    } catch (e) {
      throw refusal(e, orgId, match?.alias);
    }
  }

  /** A kernel refusal logged and turned into the SDK's error; anything else passes through. */
  function closedError(): Error {
    return new Error(`plugin ${deps.plugin}: ctx is closed; net.fetch is not allowed after close`);
  }

  function refusal(e: unknown, orgId: string | undefined, alias?: string): unknown {
    if (!(e instanceof NetDeniedError)) return e;
    deps.log.warn("ctx.net.fetch refused a request", {
      plugin: deps.plugin,
      orgId: orgId ?? null,
      host: e.host,
      code: e.code,
      ...(alias !== undefined && { privateEndpoint: alias }),
    });
    return new SdkNetDeniedError(e.code, e.host, e.message, e.status);
  }
}
