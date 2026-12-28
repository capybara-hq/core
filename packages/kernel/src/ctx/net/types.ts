import type {
  CredentialPlacementDeclaration,
  ExtensionNet,
  ExtensionUpgradeInit,
  ExtensionUpgradeResult,
  ExtensionWebSocket,
  ExtensionWebSocketOptions,
  Logger,
} from "@capybara-hq/plugin-sdk";
import type { Agent } from "undici";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { PinnedClientPool } from "../../net/pinned-client-pool.js";
import type { PlatformRoute, PlatformTransport } from "../../net/platform-routes.js";
import type { LookupFn } from "../../net/public-address.js";
import type { checkEgress, SafeFetchOptions, TestResolution } from "../../net/safe-fetch.js";
import type { KernelClose, UpgradeSeams } from "../../net/upgrade.js";
import type { UpgradeLimiter } from "../../net/upgrade-limits.js";
import type { OrgNetworkAllowances } from "../../orgs/network-allowances.service.js";
import type { ConnectorReferences } from "../../tools/connector-references.js";
import type { AuthInjection } from "../../tools/credentials.js";

/** Tests only: `safeFetch`'s DNS and dispatcher seams for `ctx.net`. */
export type ExtensionNetSeams = {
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
export type NetOperation = "fetch" | "websocket" | "upgrade";

export type BoundDestination = {
  keyless?: boolean | undefined;
  route: PlatformRoute;
  current: () => boolean;
};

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

export const isInjection = (c: KernelNetCredential | KernelNetInjection): c is KernelNetInjection =>
  (c as Partial<KernelNetInjection>).kind === "injection";

export type HttpAccounting = Pick<
  SafeFetchOptions,
  "onRequestBytes" | "onResponseBytes" | "onResponseSettled"
>;

export type KernelFetchOptions = NonNullable<Parameters<ExtensionNet["fetch"]>[2]> & {
  /** Keep org attribution but exclude private allowances for inherited model defaults. */
  publicOnly?: true;
};

/** The host can require its broker policy and supply a credential without exposing it to the SDK. */
export type KernelExtensionNet = {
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

export type StorageRoute = {
  checked: Awaited<ReturnType<typeof checkEgress>>;
  resolution: TestResolution | undefined;
  current(create: boolean): void;
  recheck(url: string, headers: Headers, signal: AbortSignal): Promise<void>;
};

export type StoragePreflight = (
  url: string,
  headers: Headers,
  alias: string | null,
  signal: AbortSignal,
) => Promise<StorageRoute>;

export type PrivateEndpointRefusal = "unavailable" | "ungranted" | "unconfirmed" | "revoked";

export type PrivateEndpointDecision =
  | { allowed: true; signal?: AbortSignal }
  | { allowed: false; reason: PrivateEndpointRefusal };

/** An open upgraded connection of an instance: the orgs a revocation matches, and its close. */
export type OpenUpgrade = {
  orgs: readonly (string | undefined)[];
  close(close: KernelClose): void;
};

export type CreateExtensionNetDeps = ExtensionNetServices & {
  log: Pick<Logger, "warn">;
  plugin: string;
  /** Delivered to the host broker only. Never a member of ctx.net. */
  bindPlatform?(send: PlatformTransport): void;
  /** Only the host channel broker receives this closure. No SDK or RPC switch. */
  bindChannelFetch?(fetch: KernelExtensionNet["fetch"]): void;
  privateEndpointDeclared(alias: string): boolean;
  /** A serving grant (with an optional revocation signal), or why the alias is refused. */
  privateEndpointGranted(alias: string): PrivateEndpointDecision | Promise<PrivateEndpointDecision>;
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
};

/** Shared internal state and helpers of one `createExtensionNet` instance. */
export type ExtensionNetRuntime = {
  deps: CreateExtensionNetDeps;
  pool: PinnedClientPool | undefined;
  pending: Map<AbortController, readonly (string | undefined)[]>;
  limiter: UpgradeLimiter;
  open: Set<OpenUpgrade>;
  perOrg: Map<string, number>;
  fingerprint(values: readonly (string | null)[]): string | undefined;
  headerFingerprint(values: readonly (string | null)[]): string | undefined;
  meter(owner: string | undefined, direction: "in" | "out", bytes: number): void;
  closedError(operation?: NetOperation): Error;
  refusal(
    e: unknown,
    orgId: string | undefined,
    alias?: string,
    operation?: NetOperation,
    workspaceOrigin?: boolean,
  ): unknown;
};
