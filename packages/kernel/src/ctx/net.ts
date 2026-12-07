import {
  type ExtensionNet,
  type Logger,
  NetDeniedError as SdkNetDeniedError,
} from "@capybara-hq/plugin-sdk";
import type { Agent } from "undici";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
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
import { safeFetch } from "../net/safe-fetch.js";
import type { OrgNetworkAllowances } from "../orgs/network-allowances.service.js";

/** Tests only: `safeFetch`'s DNS and dispatcher seams for `ctx.net`. */
export type ExtensionNetSeams = {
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

/**
 * `ctx.net` (plugin safe fetch spec): the kernel's guarded client (`safeFetch`) for URLs a person
 * supplied. Per call:
 * - the policy is built fresh: `net.allowInsecureLoopback` (tests), the org's allowances read from
 *   PG when `opts.orgId` is given (no cache: a removal applies to the next request on every
 *   replica; another org's allowances never apply), public addresses only without an org, and the
 *   deployment's egress proxy (`net.httpsProxy` / `net.noProxy`: a proxied https request is
 *   resolved by the proxy, which then owns SSRF protection; IP-literal targets are still checked);
 * - without an org, a `net.privateEndpoints` alias granted to this plugin admits its exact origin,
 *   path prefix and methods (`private-endpoints.ts`): private addresses allowed, checked and pinned
 *   locally, never through the proxy, never the isolation Engine API; an org-bound request never
 *   uses an alias;
 * - loopback, link-local and cloud metadata addresses are refused whatever the allowances
 *   (loopback allowed only under `net.allowInsecureLoopback`);
 * - redirects are never followed: `redirect: "manual"` returns the 3xx response, otherwise a 3xx
 *   rejects with `net.redirect`;
 * - no body size cap (bodies stream); `init.signal` is combined with `ctx.signal`;
 * - a refusal rejects with the SDK's `NetDeniedError` and is logged at `warn` with the plugin, org,
 *   host and code (never the URL's path, query or headers).
 */
/** The host can require its broker policy if a request cannot use an alias. */
export type KernelExtensionNet = {
  fetch(
    ...args: [...Parameters<ExtensionNet["fetch"]>, authorizeWithoutAlias?: () => Promise<void>]
  ): Promise<Response>;
};

export function createExtensionNet(
  deps: ExtensionNetServices & {
    log: Pick<Logger, "warn">;
    plugin: string;
    privateEndpointDeclared(alias: string): boolean;
    /** A serving grant, with an optional signal that aborts requests on revocation. */
    privateEndpointGranted(
      alias: string,
    ): false | { signal?: AbortSignal } | Promise<false | { signal?: AbortSignal }>;
    privateEndpointDenied?(alias: string): never;
    /** `ctx.signal`: aborts every request of the instance. */
    signal: AbortSignal;
  },
): KernelExtensionNet {
  return {
    async fetch(url, init, opts, authorizeWithoutAlias) {
      const orgId = opts?.orgId;
      const cfg = deps.config.get();
      const net = cfg.net;
      const exemptions = orgId
        ? await deps.allowances.policyFor(orgId)
        : { allowPrivateHosts: [], trustedOrigins: [] };
      let match: PrivateEndpointMatch | undefined;
      let privateEndpoint: NetPolicy["privateEndpoint"];
      let signal = init?.signal ? AbortSignal.any([deps.signal, init.signal]) : deps.signal;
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
        for (const candidate of matches) {
          const grant = await deps.privateEndpointGranted(candidate.alias);
          if (!grant) continue;
          match = candidate;
          if (grant.signal) signal = AbortSignal.any([signal, grant.signal]);
          privateEndpoint = aliasNetPolicy(match, cfg.extensionHost?.isolation?.engineUrl);
          break;
        }
        if (match === undefined) {
          const first = matches[0];
          if (first !== undefined) {
            match = first;
            deps.privateEndpointDenied?.(first.alias);
            const host = normalizeHost(new URL(first.origin).hostname);
            throw new NetDeniedError(
              "net.private_address",
              host,
              `Access to ${host} is refused: the extension has no serving grant for the private endpoint alias ${first.alias}.`,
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
      const policy: NetPolicy = {
        allowInsecureLoopback: net.allowInsecureLoopback,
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
      try {
        return await safeFetch(url, { ...init, signal }, policy, {
          redirects: init?.redirect === "manual" ? "return" : "refuse",
          ...deps.seams,
        });
      } catch (e) {
        throw refusal(e, orgId, match?.alias);
      }
    },
  };

  /** A kernel refusal logged and turned into the SDK's error; anything else passes through. */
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
