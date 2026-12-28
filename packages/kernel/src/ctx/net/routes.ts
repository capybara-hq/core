import { isDeepStrictEqual } from "node:util";
import { currentScope } from "../../infra/database/org-scope.js";
import { PinnedClientPool } from "../../net/pinned-client-pool.js";
import {
  type PlatformRoute,
  type PlatformTransport,
  platformOrigin,
} from "../../net/platform-routes.js";
import { matchPrivateEndpoints } from "../../net/private-endpoints.js";
import { proxyPolicy } from "../../net/proxy.js";
import { checkEgress } from "../../net/safe-fetch.js";
import { authorizeDestination } from "./authorize.js";
import type {
  BoundDestination,
  ExtensionNetRuntime,
  ExtensionNetServices,
  KernelExtensionNet,
  StoragePreflight,
} from "./types.js";

const storageRoutes = new WeakMap<object, StoragePreflight>();

/** Host-only authorization of the original Create. No fetch capability on the returned route. */
export function storageCreateRoute(net: object, ...args: Parameters<StoragePreflight>) {
  const authorize = storageRoutes.get(net);
  if (!authorize) throw new Error("Storage route unavailable");
  return authorize(...args);
}

const networkFences = new WeakMap<KernelExtensionNet, (org?: string) => void>();

/** Apply the host's existing org and plugin revocation hints to serving transport. */
export function fenceExtensionNet(net: KernelExtensionNet, org?: string): void {
  networkFences.get(net)?.(org);
}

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

type PlatformRequest = Parameters<PlatformTransport>[0];
type PlatformPolicy = NonNullable<ReturnType<PlatformRoute["policy"]>>;

function isPlatformPlacementValid(
  placement: PlatformPolicy["placement"],
  model: PlatformRequest["model"],
  origin: string,
): boolean {
  if (placement.kind === "path") return model === undefined;
  if (!model) return false;
  if (model.binding.origin !== origin || model.credential.origin !== origin) return false;
  if (model.credential.placement?.kind !== placement.kind) return false;
  if (placement.kind === "named-header") {
    return (
      model.credential.placement.kind === "named-header" &&
      model.credential.placement.name === placement.name
    );
  }
  return true;
}

export function bindPlatformTransport(
  runtime: ExtensionNetRuntime,
  route: PlatformRoute,
  request: (
    source: "ordinary" | "channel",
    bound: BoundDestination | undefined,
    ...args: Parameters<KernelExtensionNet["fetch"]>
  ) => Promise<Response>,
): void {
  const { deps } = runtime;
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
      ) {
        throw new Error(route.error);
      }
      if (!isPlatformPlacementValid(policy.placement, model, origin)) {
        throw new Error(route.error);
      }
      const path = (model?.binding.prefix ?? "") + policy.path;
      const url = new URL(path, origin);
      if (url.origin !== origin || url.pathname + (model ? url.search : "") !== path || url.hash) {
        throw new Error(route.error);
      }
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

export function registerStorageRoute(api: object, runtime: ExtensionNetRuntime): void {
  const { deps } = runtime;
  storageRoutes.set(api, async (url, headers, alias, signal) => {
    const cfg = deps.config;
    const settings = () => ({
      net: cfg.get().net,
      engine: cfg.get().extensionHost?.isolation?.engineUrl,
    });
    const snapshot = structuredClone(settings());
    const { policy, match, grantSignal } = await authorizeDestination(runtime, {
      url,
      method: "POST",
      headers,
      orgId: undefined,
      own: [signal],
      authorizeWithoutAlias: undefined,
      operation: "fetch",
    });
    const refused = () => {
      throw new Error("Storage route refused");
    };
    if ((match?.alias ?? null) !== alias || (alias !== null && !grantSignal)) return refused();
    const instance = deps.signal;
    const seams = deps.seams ?? {};
    const current = (create: boolean) => {
      if (
        !isDeepStrictEqual(snapshot, settings()) ||
        (create && (instance.aborted || grantSignal?.aborted))
      ) {
        refused();
      }
    };
    const checked = await checkEgress(url, policy, seams, signal);
    current(true);
    return {
      checked,
      current,
      resolution: seams.testResolution,
      async recheck(target, recheckHeaders, recheckSignal) {
        current(false);
        const matches = matchPrivateEndpoints(
          snapshot.net.privateEndpoints ?? {},
          "object-store-s3",
          target,
          "DELETE",
          recheckHeaders,
          (name) => name === alias,
        );
        if (alias === null) {
          if (matches.length !== 0) refused();
        } else if (matches.length !== 1 || matches[0]?.alias !== alias) {
          refused();
        }
        const next = await checkEgress(target, policy, seams, recheckSignal);
        if (
          next.target.origin !== checked.target.origin ||
          next.target.pathname !== checked.target.pathname ||
          next.mapped !== checked.mapped ||
          !isDeepStrictEqual(next.route, checked.route)
        ) {
          refused();
        }
        current(false);
      },
    };
  });
}

export function registerNetworkFence(api: KernelExtensionNet, runtime: ExtensionNetRuntime): void {
  const { pending, open, pool } = runtime;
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
}
