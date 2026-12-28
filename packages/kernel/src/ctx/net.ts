import { createHmac, randomBytes } from "node:crypto";
import { currentScope } from "../infra/database/org-scope.js";
import {
  recordExtensionNetBytes,
  recordExtensionPoolWait,
} from "../infra/metrics/kernel-metrics.js";
import { PinnedClientPool } from "../net/pinned-client-pool.js";
import { platformRoute } from "../net/platform-routes.js";
import { UpgradeLimiter } from "../net/upgrade-limits.js";
import {
  closedNetError,
  logAndConvertRefusal,
  NO_ORG_PRIVATE_HINT,
  ORG_PRIVATE_HINT,
} from "./net/authorize.js";
import {
  bindCredentialResponse,
  credentialResponseSignals,
  injectedValues,
  releaseCredentialResponse,
} from "./net/credentials.js";
import { runNetRequest } from "./net/fetch.js";
import {
  bindPlatformTransport,
  createPushEgress,
  fenceExtensionNet,
  registerNetworkFence,
  registerStorageRoute,
  storageCreateRoute,
} from "./net/routes.js";
import {
  type BoundDestination,
  type CreateExtensionNetDeps,
  EXTENSION_NET_SEAMS,
  type ExtensionNetRuntime,
  type ExtensionNetSeams,
  type ExtensionNetServices,
  type KernelExtensionNet,
  type KernelNetCredential,
  type KernelNetInjection,
  type OpenUpgrade,
  type PrivateEndpointRefusal,
} from "./net/types.js";
import { openUpgrade, openWebSocket } from "./net/upgrade.js";
import { UPGRADE_MAX_REDIRECTS, unavailableUpgrades } from "./net/upgrade-connection.js";

export {
  bindCredentialResponse,
  createPushEgress,
  credentialResponseSignals,
  EXTENSION_NET_SEAMS,
  type ExtensionNetSeams,
  type ExtensionNetServices,
  fenceExtensionNet,
  injectedValues,
  type KernelExtensionNet,
  type KernelNetCredential,
  type KernelNetInjection,
  NO_ORG_PRIVATE_HINT,
  ORG_PRIVATE_HINT,
  type PrivateEndpointRefusal,
  releaseCredentialResponse,
  storageCreateRoute,
  UPGRADE_MAX_REDIRECTS,
  unavailableUpgrades,
};

/** How many credential fingerprints a pooled instance remembers. */
const FINGERPRINT_MEMO = 256;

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
export function createExtensionNet(deps: CreateExtensionNetDeps): Required<KernelExtensionNet> {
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

  const runtime: ExtensionNetRuntime = {
    deps,
    pool,
    pending: new Map(),
    limiter: deps.upgrades ?? new UpgradeLimiter(),
    open: new Set<OpenUpgrade>(),
    perOrg: new Map(),
    fingerprint,
    headerFingerprint,
    meter(owner, direction, bytes) {
      if (bytes <= 0) return;
      recordExtensionNetBytes(deps.plugin, direction, bytes);
      if (owner !== undefined) deps.usage?.(owner, deps.plugin, direction, bytes);
    },
    closedError: (operation) => closedNetError(deps.plugin, operation),
    refusal: (e, orgId, alias, operation, workspaceOrigin) =>
      logAndConvertRefusal(deps, e, orgId, alias, operation, workspaceOrigin),
  };

  const request = (
    source: "ordinary" | "channel",
    bound: BoundDestination | undefined,
    ...args: Parameters<KernelExtensionNet["fetch"]>
  ) => {
    const ambient = currentScope();
    const orgs = [args[2]?.orgId, ambient?.kind === "org" ? ambient.orgId : undefined] as const;
    return runNetRequest(runtime, orgs, source, bound, ...args);
  };

  const api: Required<KernelExtensionNet> = {
    fetch(...args) {
      return request("ordinary", undefined, ...args);
    },
    websocket(url, opts = {}, credential, authoritySignal, heartbeat) {
      return openWebSocket(runtime, url, opts, credential, authoritySignal, heartbeat);
    },
    upgrade(url, init, credential, authoritySignal) {
      return openUpgrade(runtime, url, init, credential, authoritySignal);
    },
  };

  if (deps.isolated) deps.bindChannelFetch?.((...args) => request("channel", undefined, ...args));
  const route = platformRoute(deps.plugin);
  if (route) bindPlatformTransport(runtime, route, request);
  if (deps.isolated && deps.plugin === "object-store-s3") registerStorageRoute(api, runtime);
  registerNetworkFence(api, runtime);
  return api;
}
