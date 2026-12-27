import { resolve as resolvePath } from "node:path";
import { OBJECT_STORE_EXTENSION_POINT, type ObjectStore } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { TRIGGER_EVENTS_BACKEND } from "../../automations/events/token.js";
import { type IsolatedCapacity, resolveCapacity } from "../../config/capacity-presets.js";
import { EXTERNAL_CONVERSATIONS_BACKEND } from "../../conversations/external/token.js";
import type { BusSubscriber } from "../../ctx/bus.js";
import type { KernelDeps } from "../../ctx/create-ctx.js";
import { ExtensionEffects } from "../../ctx/durable-effects.service.js";
import type { ExtensionNetSeams } from "../../ctx/net.js";
import type { Keyring } from "../../ctx/secrets.js";
import { type ExtensionDbConnection, extensionDbPool } from "../../db/extension-db.js";
import type {
  ExtensionCredentialRecovery,
  ExtensionDbCredentials,
} from "../../db/extension-db-pool.js";
import { kernelDb } from "../../db/kernel-schema.js";
import {
  DEVICE_ACCESS_BACKEND,
  LISTING_HISTORY_BACKEND,
  SERVICE_EVENTS_BACKEND,
} from "../../device-access/token.js";
import type { DialInAccess } from "../../dial-in/access.js";
import { INBOX_ITEMS_BACKEND } from "../../inbox/token.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import type { LockService } from "../../infra/lock/lock.service.js";
import {
  PRESENCE_DEFAULT_INTERVAL_MS,
  readLiveReplicas,
} from "../../infra/presence/replica-presence.js";
import {
  KERNEL_FIXTURE_TRUST,
  KERNEL_ISOLATION_TEST_SEAMS,
  KERNEL_KV_WRITE_FIXTURE,
} from "../../lifecycle/tokens.js";
import type { ModelEmbeddings } from "../../models/embeddings.js";
import type { ModelImages } from "../../models/images.js";
import { testResolutionOf } from "../../net/safe-fetch.js";
import { UpgradeLimiter } from "../../net/upgrade-limits.js";
import { PLUGIN_READS_BACKEND } from "../../plugin-reads/token.js";
import type { DeviceReports } from "../../sandbox/device-reports.js";
import type { E2bCreateBackend } from "../../sandbox/e2b-create.js";
import { E2B_CREATE_BACKEND } from "../../sandbox/e2b-create-token.js";
import { E2B_PLUGIN, type E2bEndpoint } from "../../sandbox/provider-transports/e2b-endpoint.js";
import type { ShareLiveness } from "../../shares/liveness.js";
import type { EmbedTickets } from "../../ui/embed-tickets.js";
import { DB_LOGIN_DEGRADED } from "../db-login-state.js";
import type { DeploymentProfileLease } from "../deployment-profile.js";
import { assertE2bFileFields, deployedE2bGrant, kernelE2bEndpoint } from "../e2b-endpoint-host.js";
import { GrantEpoch, grantEpochReader, grantEpochReadTimeoutMs } from "../grant-epoch.js";
import { HookRegistry } from "../hooks.js";
import type { LoadDeps } from "../instance.js";
import { IsolatedInvocationGrants } from "../isolated/authorization.js";
import type { SandboxBackend } from "../isolated/backend.js";
import { EngineBackend } from "../isolated/backends/engine.js";
import { PersonalStoreSlots } from "../isolated/backends/personal-store.js";
import { MINUTE_MS } from "../isolated/demand.js";
import { OrgLabels, observeGrantEpochLag, recordGrantFence } from "../isolated/metrics.js";
import { NetworkPolicyCache } from "../isolated/network-policy-cache.js";
import { ExtensionUsageFlusher } from "../isolated/usage.js";
import { leaseStateOf, RevisionLeases, readGrantSurfacesByLeaseKey } from "../revocation-leases.js";
import type { HostModules, HostRuntime } from "./runtime-contract.js";
import { type IsolationConfig, StagedReloadInterrupted } from "./types.js";

export interface HostConstructorServices {
  kdb: KernelDb;
  redis: Redis;
  busSubscriber: BusSubscriber;
  keyring: Keyring;
  embedTokens: EmbedTickets;
  shares: ShareLiveness;
  locks: LockService;
  embeddings: Pick<ModelEmbeddings, "embed" | "describe">;
  images: Pick<ModelImages, "generateForExtension" | "describeForExtension">;
  dialIn: DialInAccess;
  devices: DeviceReports;
  netSeams?: ExtensionNetSeams | undefined;
}

export interface HostRuntimeServices {
  hooks: HookRegistry;
  epochReader: ReturnType<typeof grantEpochReader>;
  grantEpoch: GrantEpoch;
  networkPolicies: NetworkPolicyCache;
  isolatedGrants: IsolatedInvocationGrants;
  revisionLeases: RevisionLeases;
  unobserveEpochLag: () => void;
  orgLabels: OrgLabels;
  usageFlusher: ExtensionUsageFlusher;
  deps: KernelDeps;
  resolveFrom: string;
}

function optionalModule<T>(
  modules: HostModules | undefined,
  getter: (m: HostModules) => T,
): T | undefined {
  try {
    return modules ? getter(modules) : undefined;
  } catch {
    return undefined;
  }
}

export function buildHostLoadDeps(host: HostRuntime): LoadDeps {
  return {
    kernel: host.deps,
    routeCeilings: () => host.config.get().extensionHost.routes,
    objectStore: () =>
      host.registry
        .list("object-store")
        .find((entry) => entry.capability === OBJECT_STORE_EXTENSION_POINT)?.impl as
        | ObjectStore
        | undefined,
    nextGeneration: (name) => {
      const g = (host.generations.get(name) ?? 0) + 1;
      host.generations.set(name, g);
      return g;
    },
    imports: host.imports,
  };
}

export function buildHostRuntimeServices(
  host: HostRuntime,
  args: HostConstructorServices,
  callbacks: {
    recheckCutoverOrgs: () => Promise<void>;
    fenceUnconfirmedCutovers: () => void;
    unloadDeclaredUnlessAdmitted: (plugin: string) => Promise<void>;
  },
): HostRuntimeServices {
  const {
    kdb,
    redis,
    busSubscriber,
    keyring,
    embedTokens,
    shares,
    locks,
    embeddings,
    images,
    dialIn,
    devices,
    netSeams,
  } = args;
  const { config, log, options, effective, allowances, modules, connectorReferences } = host;
  const c = config.get();
  const hooks = new HookRegistry({
    instances: () => host.registry.all(),
    current: (plugin) => host.registry.current(plugin),
    expectedPolicy: (mount) => host.expectedPolicy(mount),
    enabledPlugins: (orgId) => host.enabledPlugins(orgId),
    effectiveConfig: (orgId, plugin) => effective.get(orgId, plugin),
    locks,
    releaseCapacity: () => host.capacity(),
    config: () => ({ hooks: { timeoutMs: host.config.get().hooks.timeoutMs } }),
    log,
  });
  const capacity = host.capacity();
  const epochReader = grantEpochReader({
    url: c.db.url,
    readTimeoutMs: grantEpochReadTimeoutMs(capacity.grantEpochMaxAgeMs),
    connectTimeoutMs: c.db.connectTimeoutMs,
    onError: (err) => host.log.warn("grant epoch connection error", { err }),
  });
  const grantEpoch = new GrantEpoch({
    read: epochReader.read,
    maxAgeMs: capacity.grantEpochMaxAgeMs,
    onChange: () => {
      void host.isolatedGrants
        .epochChanged()
        .catch((err: unknown) =>
          host.log.warn("isolated extension grant revalidation failed", { err }),
        );
      void callbacks
        .recheckCutoverOrgs()
        .catch((err: unknown) =>
          host.log.warn("isolated cutover organization revalidation failed", { err }),
        );
      void host.revisionLeases
        .epochChanged()
        .then(() => callbacks.fenceUnconfirmedCutovers())
        .catch((err: unknown) => {
          callbacks.fenceUnconfirmedCutovers();
          host.log.warn("extension permission lease revalidation failed", { err });
        });
    },
    onUnchanged: (epoch, readAt) => {
      host.revisionLeases.epochUnchanged(epoch, readAt);
    },
    onSettleDeadline: (previousEpoch) => {
      host.isolatedGrants.fenceStale(previousEpoch);
      host.revisionLeases.fenceStale();
      callbacks.fenceUnconfirmedCutovers();
    },
    onExpired: () => {
      host.log.warn("isolated extension grants fenced: the grant epoch could not be read");
      host.isolatedGrants.fenceAll();
      host.revisionLeases.fenceAll();
      callbacks.fenceUnconfirmedCutovers();
    },
    onFault: (err) => host.log.warn("reading the extension grant epoch failed", { err }),
  });
  const networkPolicies = new NetworkPolicyCache(
    (org) => allowances.policyFor(org),
    () => grantEpoch.fresh(),
  );
  const isolatedGrants = new IsolatedInvocationGrants(
    grantEpoch,
    capacity.grantCacheEntries,
    () => performance.now(),
    capacity.grantFullRevalidationMs,
    ({ plugin, orgId, reason, calls }) => {
      // A fence that is not a revocation cancels live work: name it (#2195). Epoch outages
      // are already logged by the epoch reader (and fenceAll), so only counted here.
      if (reason === "recheck_failed" || reason === "recheck_deadline")
        host.log.warn("isolated extension grant fenced without a revocation", {
          plugin,
          orgId,
          reason,
          calls,
        });
      recordGrantFence(plugin, reason, calls);
    },
  );
  const grantReads = kernelDb(kdb.pool);
  const revisionLeases = new RevisionLeases({
    epochs: grantEpoch,
    // one query for every lease of a fence or epoch change
    read: async (sha256s) => {
      const grants = await readGrantSurfacesByLeaseKey(grantReads, sha256s);
      return new Map(sha256s.map((sha256) => [sha256, leaseStateOf(grants.get(sha256))]));
    },
    onUnload: (plugin) => {
      host.log.warn("extension grant revoked: unloading its generation", { plugin });
      // installs converge; a config-declared extension is admitted again by its own grant
      const after =
        host.specs.get(plugin)?.source === "config"
          ? callbacks.unloadDeclaredUnlessAdmitted(plugin)
          : host.converge();
      void after.catch((err: unknown) =>
        host.log.error("converging after a grant revocation failed", { plugin, err }),
      );
    },
    onRestored: (plugin) => {
      // withdrawn registrations come back only with a new setup
      host.log.info("extension grant restored withdrawn keys: reloading it", { plugin });
      void host.reload(plugin).catch((err: unknown) => {
        if (!(err instanceof StagedReloadInterrupted))
          host.log.error("reloading after a restored grant failed", { plugin, err });
      });
    },
    onFault: (plugin, err) =>
      host.log.warn("reading an extension's revision grant failed", { plugin, err }),
  });
  const unobserveEpochLag = observeGrantEpochLag(() => grantEpoch.lagSeconds());
  const orgLabels = new OrgLabels({
    limits: () => ({
      minMembers: host.config.get().metrics?.orgLabelMinMembers ?? 1_000,
      maxOrgs: host.config.get().metrics?.orgLabelMaxOrgs ?? 20,
    }),
    read: (minMembers, maxOrgs) =>
      asPlatform("pick the org labels of the isolation metrics", async () => {
        const rows = await kernelDb(host.deps.db)
          .selectFrom("memberships")
          .innerJoin("orgs", "orgs.id", "memberships.org_id")
          .where("orgs.deleted_at", "is", null)
          // Guests are not members for sizing: they do not make an org large.
          .where("memberships.role", "!=", "guest")
          .select(["memberships.org_id as orgId", (eb) => eb.fn.countAll<string>().as("members")])
          .groupBy("memberships.org_id")
          .having((eb) => eb.fn.countAll(), ">=", minMembers)
          .orderBy("members", "desc")
          .orderBy("memberships.org_id")
          .limit(maxOrgs)
          .execute();
        return rows.map((row) => ({ orgId: row.orgId, members: Number(row.members) }));
      }),
    onError: (err) => host.log.warn("reading the isolation metrics org labels failed", { err }),
  });
  const usageFlusher = new ExtensionUsageFlusher({
    db: kdb.pool,
    counters: host.usageCounters,
    onError: (err) => host.log.warn("flushing isolated extension usage failed", { err }),
    onDropped: (detail) =>
      host.log.warn("isolated extension usage increments were dropped", detail),
  });
  // tests only: the isolation harness maps reviewed hostnames to its fakes (never config)
  const testNet = options[KERNEL_ISOLATION_TEST_SEAMS]?.net;
  const seams: ExtensionNetSeams | undefined =
    testNet === undefined
      ? netSeams
      : {
          ...netSeams,
          testResolution: testResolutionOf(testNet.hosts, testNet.ca),
        };
  const deps: KernelDeps = {
    ...(effective.forArkDiscovery && {
      arkConfig: effective.forArkDiscovery.bind(effective),
    }),
    db: kdb.pool,
    dbUrl: c.db.url,
    connectTimeoutMs: c.db.connectTimeoutMs,
    redis,
    ...(options[KERNEL_FIXTURE_TRUST] === true &&
      options[KERNEL_KV_WRITE_FIXTURE] && {
        beforeKvWrite: options[KERNEL_KV_WRITE_FIXTURE],
      }),
    busSubscriber,
    redisUrl: c.redis.url,
    keyring,
    embedTokens,
    models: { embeddings, images },
    // ctx.models.embed and generateImage fire model.request through the same registry
    hooks,
    shares,
    net: {
      config,
      // the org policy per grant epoch, as for isolated destinations (plan task 2.7c, B2): a
      // change reaches every replica within the 5 s revocation bound
      allowances: { policyFor: (org) => networkPolicies.get(org) },
      ...(connectorReferences !== undefined && { connectorReferences }),
      ...(seams !== undefined && { seams }),
      // one replica-wide set of upgrade caps for every instance this host loads
      upgrades: new UpgradeLimiter(),
      upgradeOverride: async (plugin, orgId) => {
        if (!host.capacityOverrides) return undefined;
        return (await host.capacityOverrides.readFor(plugin, orgId)).org?.maxUpgrades;
      },
      usage: (orgId, plugin, direction, bytes) => {
        usageFlusher.start();
        host.usageCounters.add(orgId, plugin, `net_bytes_${direction}`, bytes);
      },
    },
    dialIn,
    devices,
    deviceAccess: () =>
      optionalModule(modules, (m) => m.get(DEVICE_ACCESS_BACKEND, { strict: false })),
    listingHistory: () =>
      optionalModule(modules, (m) => m.get(LISTING_HISTORY_BACKEND, { strict: false })),
    serviceEvents: () =>
      optionalModule(modules, (m) => m.get(SERVICE_EVENTS_BACKEND, { strict: false })),
    durableEffects: () =>
      optionalModule(modules, (m) => m.get(ExtensionEffects, { strict: false })),
    triggers: () =>
      optionalModule(modules, (m) => m.get(TRIGGER_EVENTS_BACKEND, { strict: false })),
    inbox: () => optionalModule(modules, (m) => m.get(INBOX_ITEMS_BACKEND, { strict: false })),
    pluginReads: () =>
      optionalModule(modules, (m) => m.get(PLUGIN_READS_BACKEND, { strict: false })),
    externalConversations: () =>
      optionalModule(modules, (m) => m.get(EXTERNAL_CONVERSATIONS_BACKEND, { strict: false })),
    locks,
    leases: revisionLeases,
    registrationsChanged: (plugin) => host.registry.registrationsChanged(plugin),
    runWorkers: c.roles.includes("worker"),
    // extension queue workers wait for the start gate (`openWorkers`)
    startWorker: (run) => {
      if (host.workersOpen) run();
      else host.pendingWorkers.push(run);
    },
    log,
  };
  host.registry.onChange(() => {
    host.installedCache = undefined;
  });
  return {
    hooks,
    epochReader,
    grantEpoch,
    networkPolicies,
    isolatedGrants,
    revisionLeases,
    unobserveEpochLag,
    orgLabels,
    usageFlusher,
    deps,
    resolveFrom: resolvePath(options.resolveFrom ?? process.cwd()),
  };
}

export function createHostPersonalSlots(
  host: HostRuntime,
  deployment: string,
  role: string,
  profile: DeploymentProfileLease,
): PersonalStoreSlots {
  return new PersonalStoreSlots(
    "/run/capybara/personal-store",
    10001,
    deployment,
    role,
    host.sandboxSession,
    profile,
  );
}

/** The E2B create intent (#2312 PR 4), found at the time of use; absent refuses every create. */
export function e2bCreateBackend(host: HostRuntime): E2bCreateBackend | undefined {
  return optionalModule(host.modules, (m) => m.get(E2B_CREATE_BACKEND, { strict: false }));
}

/**
 * The kernel-owned E2B endpoint (spec N7): `device-e2b`'s configured endpoint, read without its
 * schema (no secret is decrypted), sent through the kernel net under `device-e2b`'s standing
 * private-endpoint decision on this replica.
 */
export function buildE2bEndpoint(host: HostRuntime): E2bEndpoint {
  const services = host.deps.net;
  if (!services) throw new Error("The kernel net is unavailable for the E2B endpoint");
  const db = host.kernelDbHandle.db;
  host.e2b ??= kernelE2bEndpoint({
    services,
    log: host.log,
    config: () => {
      assertE2bFileFields(host.config.extensionFiles);
      return host.rawConfigOf(E2B_PLUGIN, undefined);
    },
    epochs: host.grantEpoch,
    leases: host.revisionLeases,
    // Deployment-wide install and grant rows carry no org (and no RLS).
    deployed: () => asPlatform("read device-e2b's deployed grant", () => deployedE2bGrant(db)),
    signal: host.kernelOwned.signal,
  });
  return host.e2b;
}

/** The replica's sandbox backend for `isolation`, built once (the guard of this node). */
export function getSandboxBackend(host: HostRuntime, isolation: IsolationConfig): SandboxBackend {
  if (!host.backend) {
    const config = host.config.get();
    host.backend = new EngineBackend({
      isolation,
      session: host.sandboxSession,
      databaseUrl: config.db.url,
      allowInsecureLoopback: config.net.allowInsecureLoopback,
      onCapacityError: (err) => host.log.warn("reading the node's sandbox budget failed", { err }),
    });
  }
  return host.backend;
}

/**
 * The resolved `extensionHost.capacity` (preset plus explicit fields), read at every isolated
 * admission and lane start so hot fields apply at once. Invalid fields fell back to the preset
 * when the config was parsed; the config service logs them.
 */
export function resolveHostCapacity(host: HostRuntime): IsolatedCapacity {
  const from = host.config.get().extensionHost?.capacity;
  if (host.capacityCache?.from !== from || host.capacityCache === undefined) {
    host.capacityCache = { from, limits: resolveCapacity(from) };
  }
  return host.capacityCache.limits;
}

/**
 * Warns once per replica when an extension login's connection limit cannot hold what this
 * replica alone opens for it: the multiplexer's backends, the in-process pool and three more
 * sessions.
 */
export function warnConnectionBudget(host: HostRuntime): void {
  if (host.connectionBudgetWarned) return;
  const { db } = host.config.get();
  const backends = host.capacity().backendsPerLogin;
  const needed = backends + db.extensionPoolMax + 3;
  if (needed <= db.extensionConnectionLimit) return;
  host.connectionBudgetWarned = true;
  host.log.warn(
    "db.extensionConnectionLimit is below what one replica opens for an isolated extension login",
    {
      extensionConnectionLimit: db.extensionConnectionLimit,
      backendsPerLogin: backends,
      extensionPoolMax: db.extensionPoolMax,
      needed,
    },
  );
}

/**
 * The `extension-db-login-changed` hint: this replica's pools of the extension open new
 * connections with the promoted password; the old pools drain as their sessions finish.
 */
export function refreshExtensionDbLogin(host: HostRuntime, name: string, revision: number): void {
  for (const pool of host.dbPools.get(name) ?? []) {
    pool.refresh(revision).catch((err: unknown) => {
      host.log.warn("cannot refresh the extension database login", { plugin: name, err });
    });
  }
}

/** A `ctx.db` pool that follows the extension's login rotations (hint and `28P01`). */
export function openExtensionDb(host: HostRuntime, identity: ExtensionDbConnection, name: string) {
  return extensionDbPool(
    identity,
    name,
    host.config.get().db,
    (err) => host.log.warn("extension database pool error", { plugin: name, err }),
    dbCredentials(host, name),
  );
}

/** The rotation source of one extension's pool, tracked for the hint once used. */
export function dbCredentials(host: HostRuntime, name: string): ExtensionDbCredentials {
  return {
    candidates: () => host.dbIdentity.candidates(name),
    recovery: host.credentialRecovery(name),
    track: (pool) => {
      let pools = host.dbPools.get(name);
      if (!pools) {
        pools = new Set();
        host.dbPools.set(name, pools);
      }
      pools.add(pool);
      return () => {
        pools.delete(pool);
        if (pools.size === 0 && host.dbPools.get(name) === pools) host.dbPools.delete(name);
      };
    },
  };
}

/**
 * The bounds of the `28P01` path for `name` on this replica: one recovery per 30 s with jitter
 * (past it the extension is noted degraded in this replica's status), and when neither password
 * works one owed reconcile that re-asserts the verifier (deduplicated by generation).
 */
export function buildCredentialRecovery(
  host: HostRuntime,
  name: string,
): ExtensionCredentialRecovery {
  return {
    admit: () => host.credentialRecoveries.admit(name),
    degraded: () => {
      if (host.degradedLogins.has(name)) return;
      host.degradedLogins.add(name);
      host.log.warn("extension database login refused again within the recovery bound", {
        plugin: name,
      });
      host.status.note(name, DB_LOGIN_DEGRADED).catch(() => {});
    },
    exhausted: async () => {
      try {
        if (await host.dbLogins?.oweVerifierReassert(name)) {
          host.log.warn("extension database login refused both passwords; reconcile owed", {
            plugin: name,
          });
        }
      } catch (err) {
        host.log.warn("cannot owe the extension database login reconcile", { plugin: name, err });
      }
    },
    recovered: () => {
      if (!host.degradedLogins.delete(name)) return;
      host.status.clearNote(name, DB_LOGIN_DEGRADED).catch(() => {});
    },
  };
}

export async function refreshDemandReplicaCount(host: HostRuntime): Promise<void> {
  if (host.closed || performance.now() < host.nextReplicaCountRead) return;
  if (host.replicaCountReading) return host.replicaCountReading;
  const roles = host.config.get().roles;
  host.replicaCountReading = readLiveReplicas(host.deps.redis, PRESENCE_DEFAULT_INTERVAL_MS * 3)
    .then(
      (replicas) => {
        const peers = replicas.filter(
          (replica) =>
            replica.id !== host.status.replicaId &&
            replica.roles.some((role) => roles.includes(role)),
        );
        host.demandReplicaCount = 1 + peers.length;
      },
      () => {
        host.demandReplicaCount = 1;
      },
    )
    .finally(() => {
      host.nextReplicaCountRead = performance.now() + MINUTE_MS;
      host.replicaCountReading = undefined;
    });
  return host.replicaCountReading;
}
