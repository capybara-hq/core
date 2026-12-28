import type { Socket } from "node:net";
import {
  type ExtensionUpgradeInit,
  type ExtensionUpgradeResult,
  type ExtensionWebSocket,
  type ExtensionWebSocketOptions,
  NetDeniedError as SdkNetDeniedError,
} from "@capybara-hq/plugin-sdk";
import { currentScope } from "../../infra/database/org-scope.js";
import type { UpgradeCloseReason, UpgradeKind } from "../../infra/metrics/kernel-metrics.js";
import { type LinkedSignal, linkSignals } from "../../linked-signal.js";
import { httpForm, UPGRADE_TOKEN_RE } from "../../net/private-endpoints.js";
import { NetDeniedError, normalizeHost } from "../../net/public-address.js";
import { checkEgress } from "../../net/safe-fetch.js";
import {
  ConnectionGuard,
  type ConnectionPolicy,
  dialChecked,
  type HandshakeOutcome,
  type KernelClose,
  UPGRADE_BODY_MAX,
  upgradeDuplex,
  upgradeHandshake,
} from "../../net/upgrade.js";
import type { UpgradeLimitsConfig } from "../../net/upgrade-limits.js";
import { KernelWebSocket, websocketHandshake } from "../../net/websocket.js";
import { bearerValue, prepareCredentialPlacement } from "../credential-placement.js";
import { authorizeDestination } from "./authorize.js";
import {
  AUTH_HEADERS,
  hasForbiddenHeaders,
  stripProxyHeaders,
  UPGRADE_CREDENTIAL_FORBIDDEN_HEADERS,
} from "./credentials.js";
import type { ExtensionNetRuntime, KernelNetCredential } from "./types.js";
import {
  handshakeHeaders,
  normalizeProtocols,
  reserveInstance,
  trackUpgradedConnection,
  UPGRADE_MAX_REDIRECTS,
  upgradeConfig,
  upgradeUrl,
} from "./upgrade-connection.js";

type UpgradeRequest = {
  method: string;
  headers: Headers;
  orgId: string | undefined;
  secretRef: unknown;
  signal: AbortSignal | undefined;
  redirect: "follow" | "error";
  token?: string;
  publicOnly?: boolean;
};

type ResolvedCredential = Awaited<ReturnType<KernelNetCredential["resolve"]>>;

type UpgradeHopState = {
  url: URL;
  alias: string | undefined;
  reservedAlias: string | undefined;
  orgOverride: number | undefined;
  resolved: ResolvedCredential | undefined;
  releaseLimiter: (() => void) | undefined;
};

async function prepareUpgradeHopHeaders(
  headers: Headers,
  target: URL,
  method: string,
  orgId: string | undefined,
  credential: KernelNetCredential | undefined,
  state: UpgradeHopState,
  link: LinkedSignal,
): Promise<Headers> {
  // without a credential the plugin's proxy headers are dropped, as for a fetch; a
  // credentialed handshake refuses them below
  if (credential === undefined) return stripProxyHeaders(headers);
  let hopHeaders = new Headers(headers);
  if (
    orgId === undefined ||
    target.protocol !== "https:" ||
    target.origin !== credential.origin ||
    target.username !== "" ||
    target.password !== "" ||
    hasForbiddenHeaders(hopHeaders, UPGRADE_CREDENTIAL_FORBIDDEN_HEADERS)
  ) {
    throw new Error("The request secret reference is unavailable");
  }
  state.resolved ??= await credential.resolve();
  for (const source of state.resolved.sources) link.follow(source);
  if (credential.placement === undefined) {
    hopHeaders.set("authorization", `Bearer ${bearerValue(state.resolved.value)}`);
  } else {
    const apply = prepareCredentialPlacement(credential.placement, {
      method,
      headers: hopHeaders,
    });
    hopHeaders = new Headers(apply(state.resolved.value).headers);
  }
  return hopHeaders;
}

function resolveUpgradeRedirect(
  runtime: ExtensionNetRuntime,
  kind: UpgradeKind,
  req: UpgradeRequest,
  orgId: string | undefined,
  hop: number,
  target: URL,
  host: string,
  outcome: { status: number; location: string },
): URL {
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
  next = upgradeUrl(runtime, next.href, kind, orgId);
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
  return next;
}

function mapUpgradeHopError(
  e: unknown,
  kind: UpgradeKind,
  host: string,
  cfg: UpgradeLimitsConfig,
  inFlight: AbortController,
  link: LinkedSignal,
  callerSignal: AbortSignal | undefined,
  instanceSignal: AbortSignal,
): unknown {
  if (inFlight.signal.aborted && !callerSignal?.aborted && !instanceSignal.aborted) {
    return new Error(
      `The ${kind} handshake to ${host} was stopped: the extension's network permission was revoked`,
    );
  }
  if (
    link.signal.aborted &&
    (link.signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError" &&
    !callerSignal?.aborted &&
    !instanceSignal.aborted
  ) {
    return new Error(
      `The ${kind} handshake to ${host} did not complete within ${cfg.handshakeTimeoutMs} ms (net.upgrades.handshakeTimeoutMs)`,
    );
  }
  return e;
}

function updateLimiterReservation(
  runtime: ExtensionNetRuntime,
  state: UpgradeHopState,
  hop: number,
  owner: string | undefined,
  orgId: string | undefined,
  host: string,
  kind: UpgradeKind,
  cfg: UpgradeLimitsConfig,
  aliasMax: number | undefined,
): void {
  if (hop !== 0 && state.alias === state.reservedAlias) return;
  // the first hop, or a same-origin hop under another alias: count against that alias
  // (released first, so the move never counts the connection twice)
  state.releaseLimiter?.();
  state.releaseLimiter = undefined;
  try {
    state.releaseLimiter = runtime.limiter.reserve(
      {
        plugin: runtime.deps.plugin,
        orgId: owner,
        alias: state.alias,
        aliasMax,
        orgOverride: state.orgOverride,
        host,
      },
      cfg,
    );
  } catch (e) {
    throw runtime.refusal(e, orgId, state.alias, kind);
  }
  state.reservedAlias = state.alias;
}

type OpenedUpgrade<T> = {
  value: T;
  url: string;
  policy: ConnectionPolicy;
  secret?: string;
  release(): void;
  closed(why: UpgradeCloseReason): void;
  track(close: (close: KernelClose) => void): void;
};

async function runUpgradeHop<T>(params: {
  runtime: ExtensionNetRuntime;
  kind: UpgradeKind;
  req: UpgradeRequest;
  orgs: readonly [string | undefined, string | undefined];
  orgId: string | undefined;
  owner: string | undefined;
  credential: KernelNetCredential | undefined;
  authoritySignal: AbortSignal | undefined;
  cfg: UpgradeLimitsConfig;
  inFlight: AbortController;
  state: UpgradeHopState;
  hop: number;
  release: () => void;
  handshake: (
    socket: Socket,
    target: URL,
    headers: Headers,
    signal: AbortSignal,
  ) => Promise<HandshakeOutcome<T>>;
}): Promise<OpenedUpgrade<T> | undefined> {
  const {
    runtime,
    kind,
    req,
    orgs,
    orgId,
    owner,
    credential,
    authoritySignal,
    cfg,
    inFlight,
    state,
    hop,
    release,
    handshake,
  } = params;
  const { deps } = runtime;
  const target = httpForm(state.url);
  const host = normalizeHost(target.hostname);
  const auth = await authorizeDestination(runtime, {
    url: target.href,
    method: req.method,
    headers: req.headers,
    orgId,
    own: [req.signal, authoritySignal],
    authorizeWithoutAlias: undefined,
    operation: kind,
    upgrade:
      kind === "websocket"
        ? { operation: "websocket" }
        : { operation: "upgrade", ...(req.token !== undefined && { token: req.token }) },
    publicOnly: req.publicOnly,
  });
  state.alias = auth.match?.alias;
  if (hop === 0) {
    state.orgOverride =
      owner === undefined ? undefined : await deps.upgradeOverride?.(deps.plugin, owner);
  }
  updateLimiterReservation(
    runtime,
    state,
    hop,
    owner,
    orgId,
    host,
    kind,
    cfg,
    auth.match?.limits?.maxConnections,
  );
  const link = linkSignals([
    deps.signal,
    req.signal,
    authoritySignal,
    auth.grantSignal,
    inFlight.signal,
  ]);
  link.deadline(cfg.handshakeTimeoutMs);
  try {
    const hopHeaders = await prepareUpgradeHopHeaders(
      req.headers,
      target,
      req.method,
      orgId,
      credential,
      state,
      link,
    );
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
    // Delegated DNS cannot pin a reviewed socket. Reject this proxy mode
    // even for literal targets, which still have a checked address.
    if (
      req.publicOnly &&
      checked.route.proxyUrl !== undefined &&
      auth.policy.proxy?.resolvesNames
    ) {
      throw new Error("socket_address_unpinned");
    }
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
      req.publicOnly ? "pinned" : "hostname",
    );
    const outcome = await handshake(socket, state.url, hopHeaders, link.signal);
    if (outcome.kind === "done") {
      const grants = [
        authoritySignal,
        auth.grantSignal,
        ...(state.resolved?.sources ?? []),
        state.resolved?.authoritySignal,
      ].filter((signal): signal is AbortSignal => signal !== undefined);
      return {
        value: outcome.value,
        url: state.url.href,
        ...(state.resolved !== undefined && { secret: state.resolved.value }),
        ...trackUpgradedConnection(runtime, {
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
    state.url = resolveUpgradeRedirect(runtime, kind, req, orgId, hop, target, host, outcome);
    return undefined;
  } catch (e) {
    throw mapUpgradeHopError(e, kind, host, cfg, inFlight, link, req.signal, deps.signal);
  } finally {
    link.dispose();
  }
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
  runtime: ExtensionNetRuntime,
  kind: UpgradeKind,
  rawUrl: string,
  req: UpgradeRequest,
  credential: KernelNetCredential | undefined,
  authoritySignal: AbortSignal | undefined,
  cfg: UpgradeLimitsConfig,
  handshake: (
    socket: Socket,
    target: URL,
    headers: Headers,
    signal: AbortSignal,
  ) => Promise<HandshakeOutcome<T>>,
): Promise<OpenedUpgrade<T>> {
  const { deps, pending } = runtime;
  if (req.secretRef !== undefined && credential === undefined) {
    throw new Error("The request secret reference is unavailable");
  }
  const ambient = currentScope();
  const orgs = [req.orgId, ambient?.kind === "org" ? ambient.orgId : undefined] as const;
  const [orgId] = orgs;
  const owner = orgs[0] ?? orgs[1];
  const firstUrl = upgradeUrl(runtime, rawUrl, kind, orgId);
  const firstHost = normalizeHost(firstUrl.hostname);
  if (deps.signal.aborted) throw runtime.closedError(kind);
  req.signal?.throwIfAborted();
  authoritySignal?.throwIfAborted();
  const releaseInstance = reserveInstance(runtime, owner, cfg, firstHost, orgId, kind);
  const state: UpgradeHopState = {
    url: firstUrl,
    alias: undefined,
    reservedAlias: undefined,
    orgOverride: undefined,
    resolved: undefined,
    releaseLimiter: undefined,
  };
  const release = () => {
    state.releaseLimiter?.();
    state.releaseLimiter = undefined;
    releaseInstance();
  };
  // In flight, a handshake is pending like a fetch: a revocation hint (fenceExtensionNet) for
  // its orgs aborts it, so nothing opens after the fence.
  const inFlight = new AbortController();
  pending.set(inFlight, orgs);
  try {
    for (let hop = 0; ; hop++) {
      const done = await runUpgradeHop({
        runtime,
        kind,
        req,
        orgs,
        orgId,
        owner,
        credential,
        authoritySignal,
        cfg,
        inFlight,
        state,
        hop,
        release,
        handshake,
      });
      if (done !== undefined) return done;
    }
  } catch (e) {
    release();
    if (deps.signal.aborted && !(e instanceof SdkNetDeniedError)) throw runtime.closedError(kind);
    if (e instanceof NetDeniedError) {
      throw runtime.refusal(
        credential !== undefined
          ? new NetDeniedError(e.code, e.host, "The credentialed request was refused.", e.status)
          : e,
        orgId,
        state.alias,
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

export async function openWebSocket(
  runtime: ExtensionNetRuntime,
  url: string,
  opts: ExtensionWebSocketOptions & { publicOnly?: true },
  credential: KernelNetCredential | undefined,
  authoritySignal: AbortSignal | undefined,
  heartbeat?: "slack-v1",
): Promise<ExtensionWebSocket & { guardIdleMs?: number }> {
  const protocols = normalizeProtocols(opts.protocols);
  const cfg = upgradeConfig(runtime.deps.config);
  const opened = await openUpgraded(
    runtime,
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

export async function openUpgrade(
  runtime: ExtensionNetRuntime,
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
  const cfg = upgradeConfig(runtime.deps.config);
  const opened = await openUpgraded(
    runtime,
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
