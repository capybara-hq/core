import { currentScope } from "../../infra/database/org-scope.js";
import { recordExtensionNetBytes } from "../../infra/metrics/kernel-metrics.js";
import { type LinkedSignal, linkSignals } from "../../linked-signal.js";
import { effectiveIdleTimeout, idleTimeoutRefusal } from "../../net/idle-bound.js";
import type { PrivateEndpointMatch } from "../../net/private-endpoints.js";
import {
  isLoopbackHost,
  NetDeniedError,
  type NetPolicy,
  normalizeHost,
} from "../../net/public-address.js";
import { type SafeFetchOptions, safeFetch } from "../../net/safe-fetch.js";
import {
  CONNECTOR_REFERENCE_UNAVAILABLE,
  isConnectorReference,
} from "../../tools/connector-references.js";
import {
  bearerValue,
  prepareCredentialPlacement,
  sanitizePlacedCredential,
} from "../credential-placement.js";
import { authorizeDestination } from "./authorize.js";
import {
  AUTH_HEADERS,
  bindCredentialResponse,
  FETCH_CREDENTIAL_FORBIDDEN_HEADERS,
  hasForbiddenHeaders,
  injectedValues,
  sameOrigin,
  sanitizeCredentialedResponse,
  withoutProxyHeaders,
} from "./credentials.js";
import {
  type BoundDestination,
  type ExtensionNetRuntime,
  type HttpAccounting,
  isInjection,
  type KernelExtensionNet,
  type KernelFetchOptions,
  type KernelNetCredential,
  type KernelNetInjection,
} from "./types.js";

type DispatchFetch = (
  request: RequestInit,
  redirects: SafeFetchOptions["redirects"],
  fingerprint?: string,
  target?: string,
) => Promise<Response>;

type SignalTracker = {
  getSignal(): AbortSignal;
  follow(source: AbortSignal): void;
  addDeadline(timeoutMs: number): void;
  followed: AbortSignal[];
};

function createSignalTracker(
  runtime: ExtensionNetRuntime,
  initSignal: AbortSignal | null | undefined,
  preflight: AbortSignal | undefined,
  authorities: readonly AbortSignal[],
  link: LinkedSignal | undefined,
): SignalTracker {
  // abort-any(rare): only without a client pool (no current caller): one composite per request on
  // that path
  let signal =
    link?.signal ??
    AbortSignal.any([
      runtime.deps.signal,
      ...(initSignal ? [initSignal] : []),
      ...(preflight ? [preflight] : []),
      ...authorities,
    ]);
  const followed: AbortSignal[] = [];
  return {
    getSignal: () => signal,
    followed,
    follow(source: AbortSignal) {
      followed.push(source);
      if (link) link.follow(source);
      // abort-any(rare): only without a client pool (no current caller): one composite per request
      // on that path
      else signal = AbortSignal.any([signal, source]);
    },
    addDeadline(timeoutMs: number) {
      if (link) link.deadline(timeoutMs);
      // abort-any(rare): only without a client pool (no current caller): one composite per
      // credentialed request on that path
      else signal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    },
  };
}

function claimConnectorCredential(
  runtime: ExtensionNetRuntime,
  orgId: string | undefined,
  url: string,
  secretRef: unknown,
): KernelNetInjection {
  const { deps } = runtime;
  // only a connector reference resolves here; it is spent by this claim whatever follows
  if (
    deps.connectorReferences === undefined ||
    orgId === undefined ||
    !isConnectorReference(secretRef)
  ) {
    throw new Error(CONNECTOR_REFERENCE_UNAVAILABLE);
  }
  const claimed = deps.connectorReferences.claim({
    plugin: deps.plugin,
    orgId,
    ref: secretRef,
    url,
  });
  let logged = false;
  return {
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

function isPlainHttpAllowed(target: URL, policy: NetPolicy): boolean {
  if (target.protocol !== "http:") return false;
  if ((policy.trustedOrigins ?? []).some((origin) => sameOrigin(origin, target.origin))) {
    return true;
  }
  return policy.allowInsecureLoopback && isLoopbackHost(normalizeHost(target.hostname));
}

async function sendInjectedFetch(params: {
  runtime: ExtensionNetRuntime;
  url: string;
  init: RequestInit | undefined;
  orgId: string | undefined;
  preflight: AbortSignal | undefined;
  authoritySignal: AbortSignal | undefined;
  link: LinkedSignal | undefined;
  policy: NetPolicy;
  tracker: SignalTracker;
  dispatch: DispatchFetch;
  injection: KernelNetInjection;
}): Promise<Response> {
  const {
    runtime,
    url,
    init,
    orgId,
    preflight,
    authoritySignal,
    link,
    policy,
    tracker,
    dispatch,
    injection,
  } = params;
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
  const plainHttp = isPlainHttpAllowed(target, policy);
  if (
    orgId === undefined ||
    (target.protocol !== "https:" && !plainHttp) ||
    !injection.origins.includes(target.origin) ||
    target.username !== "" ||
    target.password !== "" ||
    hasForbiddenHeaders(headers, FETCH_CREDENTIAL_FORBIDDEN_HEADERS)
  ) {
    throw new Error(CONNECTOR_REFERENCE_UNAVAILABLE);
  }
  let lifetime: LinkedSignal | undefined;
  try {
    for (const source of injection.sources) tracker.follow(source);
    tracker.getSignal().throwIfAborted();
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
      ? linkSignals([
          runtime.deps.signal,
          init?.signal,
          preflight,
          authoritySignal,
          ...tracker.followed,
        ])
      : undefined;
    const response = await dispatch(
      { ...init, headers },
      "refuse",
      runtime.fingerprint(["connector", ...values]),
      target.href,
    );
    // the issuer gates its refresh on this: only a 401 for its own credential counts
    injection.observe?.(response.status);
    const activeSignal = lifetime?.signal ?? tracker.getSignal();
    const sanitized = sanitizePlacedCredential(response, values, activeSignal, () =>
      injection.rewritten?.(),
    );
    bindCredentialResponse(sanitized, activeSignal, lifetime?.dispose);
    return sanitized;
  } catch (e) {
    lifetime?.dispose();
    if (e instanceof NetDeniedError) {
      const host = normalizeHost(target.hostname);
      throw runtime.refusal(
        new NetDeniedError(e.code, host, "The credentialed request was refused.", e.status),
        orgId,
      );
    }
    // Transport errors may contain outgoing header values, the URL's query or upstream text.
    throw new Error("The credentialed request failed.");
  }
}

function isCredentialScopeInvalid(
  credential: KernelNetCredential,
  orgId: string | undefined,
  isolated: boolean | undefined,
  authorizeWithoutAlias: (() => Promise<void>) | undefined,
): boolean {
  if (!credential.platformListing) return orgId === undefined;
  return (
    orgId !== undefined ||
    currentScope()?.kind !== "platform" ||
    !isolated ||
    !credential.placement ||
    !authorizeWithoutAlias
  );
}

async function sendCredentialedFetch(params: {
  runtime: ExtensionNetRuntime;
  url: string;
  init: RequestInit | undefined;
  orgId: string | undefined;
  preflight: AbortSignal | undefined;
  authoritySignal: AbortSignal | undefined;
  authorizeWithoutAlias: (() => Promise<void>) | undefined;
  authorities: AbortSignal[];
  link: LinkedSignal | undefined;
  bound: BoundDestination | undefined;
  match: PrivateEndpointMatch | undefined;
  tracker: SignalTracker;
  dispatch: DispatchFetch;
  credential: KernelNetCredential;
}): Promise<Response> {
  const {
    runtime,
    url,
    init,
    orgId,
    preflight,
    authoritySignal,
    authorizeWithoutAlias,
    authorities,
    link,
    bound,
    match,
    tracker,
    dispatch,
    credential,
  } = params;
  const target = new URL(url);
  const headers = new Headers(init?.headers);
  if (
    isCredentialScopeInvalid(credential, orgId, runtime.deps.isolated, authorizeWithoutAlias) ||
    target.protocol !== "https:" ||
    target.origin !== credential.origin ||
    target.username !== "" ||
    target.password !== "" ||
    hasForbiddenHeaders(headers, FETCH_CREDENTIAL_FORBIDDEN_HEADERS)
  ) {
    throw new Error("The request secret reference is unavailable");
  }
  let lifetime: LinkedSignal | undefined;
  try {
    const apply = credential.placement && prepareCredentialPlacement(credential.placement, init);
    tracker.getSignal().throwIfAborted();
    const resolved = await credential.resolve();
    for (const source of resolved.sources) tracker.follow(source);
    if (resolved.timeoutMs !== undefined) tracker.addDeadline(resolved.timeoutMs);
    tracker.getSignal().throwIfAborted();
    const request = apply && !bound?.keyless ? apply(resolved.value) : { ...init, headers };
    if (!apply) headers.set("authorization", `Bearer ${bearerValue(resolved.value)}`);
    if (resolved.authoritySignal) authorities.push(resolved.authoritySignal);
    // With a pool, the request's own link ends when the pool releases the upstream body; the
    // sanitized response keeps a lifetime of its own until its reader is released.
    lifetime = link
      ? linkSignals([
          runtime.deps.signal,
          init?.signal,
          preflight,
          authoritySignal,
          ...tracker.followed,
        ])
      : undefined;
    if (resolved.timeoutMs !== undefined) lifetime?.deadline(resolved.timeoutMs);
    const response = await dispatch(
      request,
      "refuse",
      runtime.fingerprint([credential.authorityKey ?? null, resolved.value]),
    );
    const activeSignal = lifetime?.signal ?? tracker.getSignal();
    const sanitized =
      credential.placement === undefined
        ? sanitizeCredentialedResponse(response, resolved.value)
        : sanitizePlacedCredential(
            response,
            [resolved.value, ...(resolved.additional ?? [])],
            activeSignal,
            () => credential.rewritten?.(),
          );
    bindCredentialResponse(sanitized, activeSignal, lifetime?.dispose);
    return sanitized;
  } catch (e) {
    lifetime?.dispose();
    if (bound?.keyless !== undefined) throw new Error(bound.route.error);
    if (e instanceof NetDeniedError) {
      const host = normalizeHost(target.hostname);
      throw runtime.refusal(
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

async function sendPlainFetch(
  runtime: ExtensionNetRuntime,
  init: RequestInit | undefined,
  orgId: string | undefined,
  match: PrivateEndpointMatch | undefined,
  dispatch: DispatchFetch,
): Promise<Response> {
  try {
    const { request, header } = withoutProxyHeaders(init);
    let headerKey: string | undefined;
    if (runtime.pool && header !== undefined) {
      const auth = [...AUTH_HEADERS].map(header);
      if (auth.some((value) => value !== null)) headerKey = runtime.headerFingerprint(auth);
    }
    return await dispatch(request, init?.redirect === "manual" ? "return" : "refuse", headerKey);
  } catch (e) {
    throw runtime.refusal(e, orgId, match?.alias);
  }
}

async function executeFetch(
  runtime: ExtensionNetRuntime,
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
    credential = claimConnectorCredential(runtime, orgId, url, opts.secretRef);
  }
  const authorities = authoritySignal ? [authoritySignal] : [];
  const tracker = createSignalTracker(runtime, init?.signal, preflight, authorities, link);
  const { policy, match, grantSignal } = await authorizeDestination(runtime, {
    url,
    method: init?.method ?? "GET",
    headers: init?.headers,
    orgId,
    own: [init?.signal, preflight, ...authorities],
    authorizeWithoutAlias,
    operation: "fetch",
    bound,
    publicOnly: opts?.publicOnly,
    workspaceOrigin: Boolean(credential && !isInjection(credential) && credential.workspaceOrigin),
  });
  if (grantSignal) {
    authorities.push(grantSignal);
    tracker.follow(grantSignal);
  }
  const dispatch: DispatchFetch = (request, redirects, fingerprint, target = url) => {
    const options = {
      ...runtime.deps.seams,
      ...accounting,
      ...(redirects !== undefined && { redirects }),
      bodyTimeoutMs,
    };
    const requestWithSignal = { ...request, signal: tracker.getSignal() };
    return runtime.pool
      ? runtime.pool.fetchResponse(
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
    return sendInjectedFetch({
      runtime,
      url,
      init,
      orgId,
      preflight,
      authoritySignal,
      link,
      policy,
      tracker,
      dispatch,
      injection: credential,
    });
  }
  if (credential !== undefined) {
    return sendCredentialedFetch({
      runtime,
      url,
      init,
      orgId,
      preflight,
      authoritySignal,
      authorizeWithoutAlias,
      authorities,
      link,
      bound,
      match,
      tracker,
      dispatch,
      credential,
    });
  }
  return sendPlainFetch(runtime, init, orgId, match, dispatch);
}

/**
 * A serving instance's `ctx.signal` and grants outlive the request: with a pool the request
 * follows them through a linked signal, which the pool detaches when the request lets go of its
 * body and which is detached here when the request fails first (linked-signal.ts). The CLI path,
 * one dispatcher per request, keeps `AbortSignal.any`.
 */
function dispatchNetFetch(
  runtime: ExtensionNetRuntime,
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
  const link = runtime.pool
    ? linkSignals([runtime.deps.signal, init?.signal, preflight, authoritySignal])
    : undefined;
  // `executeFetch` is async: it never throws synchronously, so a rejection handler covers every failure
  return executeFetch(
    runtime,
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

export async function runNetRequest(
  runtime: ExtensionNetRuntime,
  orgs: readonly [string | undefined, string | undefined],
  source: "ordinary" | "channel",
  bound: BoundDestination | undefined,
  ...[url, init, opts, authorizeWithoutAlias, credential, authoritySignal]: Parameters<
    KernelExtensionNet["fetch"]
  >
): Promise<Response> {
  const { deps, pool, pending, meter } = runtime;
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
    return await dispatchNetFetch(
      runtime,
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
