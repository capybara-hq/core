import { NetDeniedError as SdkNetDeniedError } from "@capybara-hq/plugin-sdk";
import { platformOrigin } from "../../net/platform-routes.js";
import { aliasConfigHint, BROKERED_ENDPOINT_PINS } from "../../net/private-endpoint-preflight.js";
import {
  aliasNetPolicy,
  matchPrivateEndpoints,
  type PrivateEndpointMatch,
  type PrivateEndpointUpgrade,
  UndeclaredPrivateEndpointError,
} from "../../net/private-endpoints.js";
import { proxyPolicy } from "../../net/proxy.js";
import { NetDeniedError, type NetPolicy, normalizeHost } from "../../net/public-address.js";
import type {
  BoundDestination,
  CreateExtensionNetDeps,
  ExtensionNetRuntime,
  NetOperation,
  PrivateEndpointRefusal,
} from "./types.js";

/** What a refused private address tells the reader of an org-bound request. */
export const ORG_PRIVATE_HINT =
  "ask a super admin to allow this internal endpoint for the organization";

/** What a refused private address tells the reader of a request made outside an organization. */
export const NO_ORG_PRIVATE_HINT =
  "a request made outside an organization reaches public addresses only, or a private endpoint a super admin granted to this plugin";

const PRIVATE_ENDPOINT_REFUSAL: Record<PrivateEndpointRefusal, string> = {
  unavailable: "the alias is unavailable in this context",
  ungranted: "ask a super admin to review and approve this revision",
  unconfirmed: "the revision grant could not be confirmed; retry later",
  revoked: "the platform revoked the permission; ask a super admin to restore it",
};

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

export function closedNetError(plugin: string, operation: NetOperation = "fetch"): Error {
  return new Error(`plugin ${plugin}: ctx is closed; net.${operation} is not allowed after close`);
}

/** A kernel refusal logged and turned into the SDK's error; anything else passes through. */
export function logAndConvertRefusal(
  deps: Pick<CreateExtensionNetDeps, "log" | "plugin">,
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

type PrivateEndpointsConfig = ReturnType<
  CreateExtensionNetDeps["config"]["get"]
>["net"]["privateEndpoints"];

function selectEndpointsTable(
  configured: PrivateEndpointsConfig,
  bound: BoundDestination | undefined,
): NonNullable<PrivateEndpointsConfig> {
  if (!bound) return configured ?? {};
  const endpoint = configured?.[bound.route.alias];
  return endpoint ? { [bound.route.alias]: endpoint } : {};
}

async function resolvePrivateEndpointGrant(
  matches: readonly PrivateEndpointMatch[],
  deps: CreateExtensionNetDeps,
): Promise<{
  match?: PrivateEndpointMatch | undefined;
  grantSignal?: AbortSignal | undefined;
  denied?: { match: PrivateEndpointMatch; reason: PrivateEndpointRefusal } | undefined;
}> {
  let denied: { match: PrivateEndpointMatch; reason: PrivateEndpointRefusal } | undefined;
  for (const candidate of matches) {
    const grant = await deps.privateEndpointGranted(candidate.alias);
    if (!grant.allowed) {
      denied ??= { match: candidate, reason: grant.reason };
      continue;
    }
    return {
      match: candidate,
      grantSignal: grant.signal,
      denied,
    };
  }
  return { denied };
}

function assertBoundDestination(
  bound: BoundDestination,
  match: PrivateEndpointMatch | undefined,
  grantSignal: AbortSignal | undefined,
  denied: { match: PrivateEndpointMatch; reason: PrivateEndpointRefusal } | undefined,
  deps: CreateExtensionNetDeps,
  url: string,
): void {
  if (denied) deps.privateEndpointDenied?.(bound.route.alias, denied.reason);
  if (
    !match ||
    !grantSignal ||
    grantSignal.aborted ||
    !bound.current() ||
    platformOrigin(bound.route, deps.config.get().net.privateEndpoints) !== new URL(url).origin
  ) {
    throw new Error(bound.route.error);
  }
}

export type AuthorizeDestinationParams = {
  url: string;
  method: string;
  headers: RequestInit["headers"] | undefined;
  orgId: string | undefined;
  own: readonly (AbortSignal | null | undefined)[];
  authorizeWithoutAlias: (() => Promise<void>) | undefined;
  operation: NetOperation;
  upgrade?: PrivateEndpointUpgrade | undefined;
  bound?: BoundDestination | undefined;
  publicOnly?: boolean | undefined;
  workspaceOrigin?: boolean | undefined;
};

function throwDeniedAlias(
  runtime: ExtensionNetRuntime,
  denied: { match: PrivateEndpointMatch; reason: PrivateEndpointRefusal },
  operation: NetOperation,
): never {
  // a closed instance's lease confirms nothing: only a recorded revocation is news
  if (runtime.deps.signal.aborted && denied.reason !== "revoked") {
    throw runtime.closedError(operation);
  }
  runtime.deps.privateEndpointDenied?.(denied.match.alias, denied.reason);
  const host = normalizeHost(new URL(denied.match.origin).hostname);
  throw new NetDeniedError(
    "net.private_address",
    host,
    `Access to ${host} through the private endpoint alias ${denied.match.alias} is refused: ${PRIVATE_ENDPOINT_REFUSAL[denied.reason]}.`,
  );
}

async function authorizePrivateEndpoint(
  runtime: ExtensionNetRuntime,
  params: AuthorizeDestinationParams,
  net: ReturnType<CreateExtensionNetDeps["config"]["get"]>["net"],
  engineUrl: string | undefined,
): Promise<{
  match?: PrivateEndpointMatch | undefined;
  privateEndpoint?: NetPolicy["privateEndpoint"] | undefined;
  grantSignal?: AbortSignal | undefined;
}> {
  const {
    url,
    method,
    headers,
    orgId,
    authorizeWithoutAlias,
    operation,
    upgrade,
    bound,
    publicOnly = false,
    workspaceOrigin = false,
  } = params;
  const { deps } = runtime;
  let match: PrivateEndpointMatch | undefined;
  try {
    const matches =
      !publicOnly && (orgId === undefined || bound)
        ? matchPrivateEndpoints(
            selectEndpointsTable(net.privateEndpoints, bound),
            deps.plugin,
            url,
            method,
            headers,
            deps.privateEndpointDeclared,
            upgrade,
          )
        : [];
    const resolved = await resolvePrivateEndpointGrant(matches, deps);
    match = resolved.match;
    const privateEndpoint = match ? aliasNetPolicy(match, engineUrl) : undefined;
    if (bound) {
      assertBoundDestination(bound, match, resolved.grantSignal, resolved.denied, deps, url);
    }
    if (match === undefined) {
      if (resolved.denied !== undefined) {
        match = resolved.denied.match;
        throwDeniedAlias(runtime, resolved.denied, operation);
      }
      if (authorizeWithoutAlias) await authorizeWithoutAlias();
    }
    return {
      match,
      grantSignal: resolved.grantSignal,
      privateEndpoint,
    };
  } catch (e) {
    if (bound?.keyless !== undefined) throw new Error(bound.route.error);
    const alias =
      match?.alias ??
      (e instanceof UndeclaredPrivateEndpointError ? e.aliases.join(", ") : undefined);
    throw runtime.refusal(e, orgId, alias, operation, workspaceOrigin);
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
export async function authorizeDestination(
  runtime: ExtensionNetRuntime,
  params: AuthorizeDestinationParams,
): Promise<{ policy: NetPolicy; match?: PrivateEndpointMatch; grantSignal?: AbortSignal }> {
  const { url, orgId, own, operation, publicOnly = false } = params;
  const { deps } = runtime;
  const cfg = deps.config.get();
  const net = cfg.net;
  const exemptions =
    orgId && !publicOnly
      ? await deps.allowances.policyFor(orgId)
      : { allowPrivateHosts: [], trustedOrigins: [] };
  // The caller's and the call's own signals stop the request here. The instance's retirement
  // (ctx.signal) does not: a request made after a revocation unloaded the instance is decided
  // by the grant first, so it gets the refusal rather than a bare abort.
  for (const signal of own) signal?.throwIfAborted();
  const { match, privateEndpoint, grantSignal } = await authorizePrivateEndpoint(
    runtime,
    params,
    net,
    cfg.extensionHost?.isolation?.engineUrl,
  );
  // authorized, but the instance is gone: nothing may leave on its behalf
  if (deps.signal.aborted) throw runtime.closedError(operation);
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
