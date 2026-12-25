import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type DroppedUiContribution,
  EXTENSION_POINT_CARDINALITY,
  type ExtensionManifest,
  type ExtensionPointRef,
  extensionPointRefs,
  type LocalizedName,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  OBJECT_STORE_EXTENSION_POINT,
  type ObjectStore,
  type PluginExtensionSection,
  POLICY_HOOK_KEY_PREFIX,
  parseExtensionPoint,
  SDK_VERSION,
  type StaticExtensionManifest,
  staticPermissionDeclarations,
  type ToolSpec,
  type ToolWatcher,
  type UiContribution,
  type UiSlotSpec,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import type { core, z } from "zod";
import type { KernelAppOptions } from "../app.js";
import { TRIGGER_EVENTS_BACKEND } from "../automations/events/token.js";
import {
  OFFICIAL_MARKETPLACE_ID,
  officialPublisherProofMode,
} from "../catalog/publisher-policy.js";
import { type IsolatedCapacity, resolveCapacity } from "../config/capacity-presets.js";
import {
  changedPaths,
  configFields,
  getPath,
  secretValues,
  unreachableSecrets,
} from "../config/fields.js";
import type { KernelConfig } from "../config/schema.js";
import type { ExternalConversationsBackend } from "../conversations/external/external-conversations.service.js";
import { EXTERNAL_CONVERSATIONS_BACKEND } from "../conversations/external/token.js";
import type { BusSubscriber } from "../ctx/bus.js";
import {
  type DeviceAccessBackend,
  type InboxBackend,
  type KernelDeps,
  type KernelExtensionContext,
  type ListingHistorySource,
  type PluginReadsBackend,
  pluginSchemaName,
  queryEnabledPlugins,
  type RegisteredTool,
  type Route,
  type TriggersBackend,
} from "../ctx/create-ctx.js";
import { ExtensionEffects } from "../ctx/durable-effects.service.js";
import { ExtensionEffectKeys } from "../ctx/durable-keys.js";
import { EXTENSION_NET_SEAMS, type ExtensionNetSeams } from "../ctx/net.js";
import type { Keyring } from "../ctx/secrets.js";
import {
  ConfiguredExtensionDbIdentity,
  type ExtensionDbConnection,
  type ExtensionDbIdentity,
  extensionDbPool,
} from "../db/extension-db.js";
import {
  CredentialRecoveryBound,
  type ExtensionCredentialRecovery,
  type ExtensionDbCredentials,
  type ExtensionDbPoolControl,
  withExtensionCredential,
} from "../db/extension-db-pool.js";
import { type KernelSchemaDb, kernelDb } from "../db/kernel-schema.js";
import { migrate } from "../db/migrator.js";
import { createDb } from "../db/pool.js";
import type { ServiceEventsBackend } from "../device-access/service-events.js";
import {
  DEVICE_ACCESS_BACKEND,
  LISTING_HISTORY_BACKEND,
  SERVICE_EVENTS_BACKEND,
} from "../device-access/token.js";
import { DialInAccess } from "../dial-in/access.js";
import { ApiError } from "../errors.js";
import type { PluginRouteTable } from "../http/plugin-dispatch.js";
import { INBOX_ITEMS_BACKEND } from "../inbox/token.js";
import { waitWithin } from "../infra/close-within.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { LockService } from "../infra/lock/lock.service.js";
import {
  PRESENCE_DEFAULT_INTERVAL_MS,
  readLiveReplicas,
} from "../infra/presence/replica-presence.js";
import { KERNEL_LOGGER, KEYRING, REDIS, REDIS_SUBSCRIBER } from "../infra/tokens.js";
import {
  KERNEL_APP_OPTIONS,
  type KERNEL_CHANNEL_FIXTURE,
  KERNEL_FIXTURE_TRUST,
  KERNEL_ISOLATION_TEST_SEAMS,
  KERNEL_KV_WRITE_FIXTURE,
  KERNEL_SOURCE_FIXTURE_GRANT,
  type KernelFixtureTrust,
  type KernelIsolationTestSeams,
} from "../lifecycle/tokens.js";
import type { KernelLogger } from "../log.js";
import { ModelEmbeddings } from "../models/embeddings.js";
import { ModelImages } from "../models/images.js";
import { testResolutionOf } from "../net/safe-fetch.js";
import { UpgradeLimiter } from "../net/upgrade-limits.js";
import { OrgNetworkAllowances } from "../orgs/network-allowances.service.js";
import { packagePath } from "../packages/tgz.js";
import { PLUGIN_READS_BACKEND } from "../plugin-reads/token.js";
import { DeviceReports } from "../sandbox/device-reports.js";
import type { E2bCreateBackend } from "../sandbox/e2b-create.js";
import { E2B_CREATE_BACKEND } from "../sandbox/e2b-create-token.js";
import { E2B_PLUGIN, type E2bEndpoint } from "../sandbox/provider-transports/e2b-endpoint.js";
import { ShareLiveness } from "../shares/liveness.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { ConnectorReferences } from "../tools/connector-references.js";
import { extensionToolPolicies } from "../tools/default-policy.js";
import { EmbedTickets } from "../ui/embed-tickets.js";
import type { UiActionHandler, UiQueryHandler, UiRender } from "../ui/registry.js";
import { untilAborted } from "../until-aborted.js";
import {
  type AdmissionGrant,
  type ApprovalDecision,
  admissionGrantOf,
  type PendingExtension,
  planAdmission,
  SERVING,
} from "./admission.js";
import {
  approvedInstallForDiagnostic,
  confirmInstallPredecessor,
  type InstallWarmPermit,
  mayPrewarmInstall,
  revisionKey,
  revisionsLiveReplicasServe,
  servingKeysOf,
} from "./approved-permissions.js";
import { arkDeploymentSchema } from "./ark-discovery.js";
import { autoGrantRefusal } from "./auto-grant.js";
import { ExtensionBlobIntegrityError } from "./blobs.js";
import { deploymentConfigHash } from "./config-hash.js";
import { type ConfigIssue, extensionFileIssues, toIssues } from "./config-issues.js";
import { configFormSchema, describeConfigUiProblems } from "./config-json-schema.js";
import {
  DB_LOGIN_DEGRADED,
  dbLoginFailureOf,
  dbLoginGate,
  readExtensionDbLoginState,
} from "./db-login-state.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { schemaFields } from "./deployment-config-store.js";
import { DeploymentProfileLease } from "./deployment-profile.js";
import { assertE2bFileFields, deployedE2bGrant, kernelE2bEndpoint } from "./e2b-endpoint-host.js";
import { EffectiveConfigs } from "./effective-config.js";
import {
  deviceBrokerName,
  type HostIsolation,
  UNQUALIFIED_DEVICE_PROVIDER,
} from "./execution-realm.js";
import { GrantEpoch, grantEpochReader, grantEpochReadTimeoutMs } from "./grant-epoch.js";
import { HookRegistry } from "./hooks.js";
import { incompatibleExtensionPoint } from "./incompatible-extension-point.js";
import { ExtensionDrainingError, type InflightTracker } from "./inflight.js";
import { type DesiredExtension, ExtensionInstalls } from "./installs.js";
import {
  type ExtensionInstance,
  ImportTracker,
  importExtensionModule,
  type LoadDeps,
  ManifestMismatchError,
  matchesSection,
  setupInstance,
  warnUpgrades,
} from "./instance.js";
import {
  assertIsolatedBootSection,
  assertIsolatedSection,
  type IsolatedSectionGrant,
  inProcessE2bRefused,
  isolatedDeploymentSchema,
} from "./isolated/admission.js";
import {
  IsolatedInvocationGrants,
  type IsolatedRevocation,
  readIsolatedGrant,
} from "./isolated/authorization.js";
import type { SandboxBackend, SandboxProbe } from "./isolated/backend.js";
import { EngineBackend } from "./isolated/backends/engine.js";
import { PersonalStoreSlots } from "./isolated/backends/personal-store.js";
import { CapacityOverrides } from "./isolated/capacity-overrides.js";
import { CodecSinkBudget } from "./isolated/codecs/index.js";
import {
  readConfiguredExtensionPackage,
  stageConfiguredExtensionPackage,
} from "./isolated/configured-package.js";
import { type LaneDemandSample, LaneDemandStore, MINUTE_MS } from "./isolated/demand.js";
import { takeDockerRow } from "./isolated/device-docker-host.js";
import {
  IsolatedExtensionQuota,
  type IsolatedLanes,
  type WarmLaneTarget,
  warningWindow,
} from "./isolated/lanes.js";
import {
  IsolationObserver,
  OrgLabels,
  observeGrantEpochLag,
  recordGrantFence,
} from "./isolated/metrics.js";
import { isolatedDestinationAllowed } from "./isolated/network-allowance.js";
import { NetworkPolicyCache } from "./isolated/network-policy-cache.js";
import { isolatedRevision } from "./isolated/revision.js";
import type { ReplicaIsolationRecord } from "./isolated/status.js";
import {
  loadStorageFirst,
  StorageGrantEpochMoved,
  StorageReadiness,
  StorageReadinessError,
} from "./isolated/storage-readiness.js";
import {
  assertPlacementFits,
  BOOTSTRAP_PIN_MOVED,
  BootstrapPinMovedError,
  decidePlacement,
  deviceReviewDetail,
  type ExtensionTier,
  GrantReadError,
  isolatedSectionGrant,
  keepsServingAdmission,
  publisherProofMissing,
  publisherProofRefusal,
  type RevisionPlacement,
  revisionPlacementOf,
  withTestAdmission,
} from "./isolated/tier.js";
import { ExtensionUsageCounters, ExtensionUsageFlusher } from "./isolated/usage.js";
import {
  channelFixtureFor,
  testAdmissionFor,
  testIsolatedPointsFor,
  testModelLoadMemberFor,
} from "./isolation-test-seam.js";
import { assertHostMigrationGrant, migrationHostServices } from "./migrate-lock.js";
import { parseLoadGate } from "./org-levels.js";
import {
  declaredDisplayName,
  type ExtensionPackageSection,
  permissionSetOfSection,
  readMigrationSql,
} from "./package.js";
import { type PackageFileDigests, reviewedPackageFiles } from "./package-files.js";
import { computePermissionSet, type PermissionSet, permissionKeys } from "./permission-set.js";
import { type PersonalStorageIdentity, STORAGE_PLUGIN } from "./personal-storage.js";
import { type ExtensionPointEntry, ExtensionRegistry } from "./registry.js";
import {
  ExtensionResolveError,
  electSingleProviders,
  PROVIDER_CONFLICT,
  providerConflictMessage,
  resolveExtensions,
} from "./resolve.js";
import {
  ExtensionRevisionApprovals,
  type RevisionFacts,
  revisionDecision,
} from "./revision-approvals.js";
import {
  ExtensionRevisionGrants,
  instanceRevision,
  type RevisionIdentity,
  readLiveGrant,
} from "./revision-grants.js";
import { RevisionReviews } from "./revision-review.js";
import {
  type AdmissionLeaseState,
  type GrantSurface,
  type LeaseState,
  leaseStateOf,
  RevisionLeases,
  RevocationPendingError,
  readGrantSurfaceBySha256,
  readGrantSurfacesByLeaseKey,
  readGrantSurfacesBySha256,
  realmAfterRevocation,
  revisionLeaseKey,
} from "./revocation-leases.js";
import { pinSourceFixture, sourceGrantPin } from "./source-fixture-grant.js";
import {
  type ExtensionLoadStatus,
  type ExtensionSource,
  ISOLATION_UNAVAILABLE,
  ISOLATION_UNAVAILABLE_MESSAGE,
  type PendingReason,
  ReplicaStatusStore,
  replicaReportId,
} from "./sources.js";
import { PackageShaMismatchError, packageRootOf } from "./sync.js";

export { deploymentConfigHash };

/**
 * One item of {@link ExtensionHost.uiContributions}: a UI contribution from the manifest whose slot
 * resolved at load (dropped ones never appear), with its registered view / action (a view's or a
 * component's; embeds have none).
 */
export interface LoadedUiContribution {
  plugin: string;
  contribution: UiContribution;
  /** The catalog slot the contribution resolved to (from `slot`). */
  slot: UiSlotSpec;
  /** For a slot with anchors: the anchor it goes after (see `resolveUiSlots`). */
  after?: string;
  render?: UiRender;
  action?: UiActionHandler;
  /** A component's `ctx.ui.query` handler. */
  query?: UiQueryHandler;
}

export type { ExtensionPointEntry } from "./registry.js";

const CLOSED_DURING_LOAD = "plugin host closed during load";

/** 停机时等进行中的 unload / reload 的上限（之后直接关闭 setup 中的 ctx、撤销其余实例）。 */
const CLOSE_LIFECYCLE_WAIT_MS = 2_000;
async function warmBatch<T>(
  items: readonly T[],
  signal: AbortSignal,
  run: (item: T) => Promise<void>,
) {
  const pending = items.values();
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (!signal.aborted) {
        const item = pending.next();
        if (item.done) return;
        await run(item.value);
      }
    }),
  );
}

interface WarmPlan {
  inst: ExtensionInstance;
  lanes: IsolatedLanes;
  policy: boolean;
  requested: number;
  skipped: number;
  failed: boolean;
  candidates: { target: WarmLaneTarget; tier: "recent" | "seed" | "ordinary"; load: number }[];
  allocated: WarmLaneTarget[];
}

const STARTUP_LANE_WARMUP_MS = 3_000;
// Two normal setup windows give busy lanes time to drain without pinning the old generation.
const CUTOVER_LANE_WARMUP_MS = 120_000;
/** 部署已知插件名（配置声明 / 安装记录）缓存的有效期：路由闸门 503 / 404 用，跨副本靠它收敛。 */
const KNOWN_NAMES_TTL_MS = 5_000;
const ISOLATION_DIAGNOSTIC_TTL_MS = 2_000;

/** `extensionHost.isolation` when configured. */
type IsolationConfig = NonNullable<KernelConfig["extensionHost"]["isolation"]>;

type StorageStartup = {
  signal: AbortSignal;
  preparing: boolean;
  sameGrant: (identity: string) => boolean;
};

type StorageWarmFence = {
  epoch: string | undefined;
  live(): boolean;
  claimRecheck(): boolean;
};

type HostAdmission = AdmissionGrant & {
  unavailable?: true;
  lease?: AdmissionLeaseState | undefined;
};

class StagedReloadInterrupted extends Error {}

interface IsolatedCutover {
  previous: ExtensionInstance;
  stop: AbortController;
  targets: WarmLaneTarget[];
  withdrawnOrgs: Set<string>;
  cancelled: boolean;
  candidate?: ExtensionInstance;
}

interface PreparedReload {
  spec: InstanceSpec;
  original: InstanceSpec;
  instance: ExtensionInstance;
  cutover: IsolatedCutover | undefined;
}

/** The load parameters of one extension ({@link ExtensionHost.reload} runs setup again with the same ones). */
interface InstanceSpec {
  isolated?: IsolatedSource | undefined;
  manifest: ExtensionManifest;
  entryUrl: string;
  source: ExtensionSource;
  sha256: string | null;
  config: unknown;
  configHash: string;
  permissions: PermissionSet;
}

/**
 * 第 2 步里 `requires` 只能由安装记录满足的配置声明插件（C13 的遗留问题）：先挑出来，等安装记录加载完再解析。
 * 反复剔除直到不动点（剔除一个插件也拿掉了它提供的能力）。只有 `deferrable` 里的插件会被挑出。
 */
function splitDeferred(
  manifests: ExtensionManifest[],
  deferrable: Set<string>,
): { ready: ExtensionManifest[]; deferred: ExtensionManifest[] } {
  const deferred = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    const provided = new Set(
      manifests.filter((m) => !deferred.has(m.name)).flatMap((m) => m.provides),
    );
    for (const m of manifests) {
      if (deferred.has(m.name) || !deferrable.has(m.name)) continue;
      if (
        (m.requires ?? []).some((c) => !provided.has(c)) ||
        (m.permissions?.storage && !provided.has(OBJECT_STORE_EXTENSION_POINT))
      ) {
        deferred.add(m.name);
        changed = true;
      }
    }
  }
  return {
    ready: manifests.filter((m) => !deferred.has(m.name)),
    deferred: manifests.filter((m) => deferred.has(m.name)),
  };
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 把 specifier 解析成模块文件 URL；失败时错误点名 specifier 与 resolveFrom。 */
function toFileUrl(spec: string, resolveFrom: string): string {
  try {
    if (spec.startsWith("file:")) return spec;
    if (isAbsolute(spec)) return pathToFileURL(spec).href;
    const file = createRequire(join(resolveFrom, "noop.js")).resolve(spec);
    return pathToFileURL(file).href;
  } catch (e) {
    throw new Error(`cannot resolve plugin "${spec}" from "${resolveFrom}": ${errMsg(e)}`, {
      cause: e,
    });
  }
}

type IsolatedSource = {
  personalStorage?: PersonalStorageIdentity | undefined;
  root: string;
  section: PluginExtensionSection;
  /** What the install's grant admits beside the isolated server (plan task 1.3b). */
  grant?: IsolatedSectionGrant;
  digest?: string;
  /** A config-declared archive's lowercase hex sha512: the identity its revision grant has. */
  sha512?: string;
  /**
   * A config-declared archive's file digests, from its reviewed snapshot bytes (an install's are
   * read from its verified package at each isolated start, {@link InstalledExtensionLoader}).
   */
  files?: PackageFileDigests;
  migrationSql?: Awaited<ReturnType<typeof readMigrationSql>>;
  displayName?: LocalizedName;
  npmName?: string;
};

interface ImportedEntry {
  isolated?: IsolatedSource & { digest: string };
  manifest: ExtensionManifest;
  dir: string;
  url: string;
}

/** Read reviewed static packages. Only the test harness supplies executable fixtures directly. */
async function importEntries(
  specifiers: string[],
  resolveFrom: string,
  fixtureTrust: boolean,
  maxBytes?: number,
  cacheDir?: string,
): Promise<ImportedEntry[]> {
  const entries: ImportedEntry[] = [];
  for (const spec of specifiers) {
    if (fixtureTrust) {
      const url = toFileUrl(spec, resolveFrom);
      entries.push({
        manifest: await importExtensionModule(url, spec, resolveFrom),
        dir: dirname(fileURLToPath(url)),
        url,
      });
      continue;
    }
    const snapshot = await readConfiguredExtensionPackage(spec, resolveFrom, maxBytes);
    const { section, sha256, migrationSql, displayName, packageJson } = snapshot.review;
    // the files the isolated child may run, from the reviewed snapshot (never the cache)
    const files = await reviewedPackageFiles(
      section.name,
      snapshot.bytes(),
      { sha256, sha512: snapshot.sha512 },
      { maxBytes: snapshot.maxBytes },
    );
    const staged =
      cacheDir === undefined
        ? undefined
        : await stageConfiguredExtensionPackage(snapshot, cacheDir);
    const root = staged?.root ?? dirname(fileURLToPath(snapshot.archiveUrl));
    entries.push({
      manifest: manifestOfSection(section.manifest),
      dir: root,
      url: staged?.entryUrl ?? snapshot.archiveUrl,
      isolated: {
        section,
        root,
        digest: sha256,
        sha512: snapshot.sha512,
        files,
        migrationSql,
        ...(displayName && { displayName }),
        ...(typeof packageJson.name === "string" && { npmName: packageJson.name }),
      },
    });
  }
  return entries;
}

/**
 * The `name` (npm package name) of the nearest `package.json` above the module's directory; undefined
 * when there is none. Config-declared extensions register their name ownership with it
 * (`extension_name_owners`, I4).
 */
async function packageNameOf(dir: string): Promise<string | undefined> {
  for (let d = resolvePath(dir); ; ) {
    try {
      const pj = JSON.parse(await readFile(join(d, "package.json"), "utf8")) as { name?: unknown };
      if (typeof pj.name === "string" && pj.name !== "") return pj.name;
    } catch {
      // 没有或读不了：继续往上
    }
    const up = dirname(d);
    if (up === d) return undefined;
    d = up;
  }
}

/** One item of {@link ExtensionHost.inspect}. */
export interface InspectedExtension {
  isolated?: true;
  /** Always `config`: the startup config `extensions` list. */
  source: "config";
  manifest: ExtensionManifest;
  /** 插件模块所在目录（`migrations` 相对它解析）。 */
  dir: string;
  /** 规范化的权限集合，见 {@link computePermissionSet}。 */
  permissions: PermissionSet;
  /** The plugin.json `displayName` of the module's plugin directory, if any. */
  displayName: LocalizedName | null;
  /**
   * The revision its grant is keyed by and what its decision reads: the archive's sha512 and
   * section (the same identity the bootstrap review grants), or a fixture's
   * ({@link declaredRevisionFacts}).
   */
  facts: RevisionFacts;
}

/** 计算各插件的权限集合（按插件名索引）。 */
async function permissionSets(
  ordered: ExtensionManifest[],
  dirs: Map<string, string>,
  isolated: ReadonlyMap<string, IsolatedSource> = new Map(),
): Promise<Map<string, PermissionSet>> {
  const sets = new Map<string, PermissionSet>();
  for (const m of ordered) {
    const source = isolated.get(m.name);
    sets.set(
      m.name,
      source
        ? permissionSetOfSection(
            source.section,
            source.migrationSql ??
              (await readMigrationSql(source.root, source.section, source.files)),
          )
        : await computePermissionSet(m, dirs.get(m.name) as string),
    );
  }
  return sets;
}

/**
 * The revision of a config-declared extension as admission and its grant see it. A configured
 * archive is identified by its lowercase hex sha512 and reviewed by its section: the same identity
 * and inputs the bootstrap review grants (`BootstrapReviewService.collect` reads the archive with
 * the same `readConfiguredExtensionPackage`). A repository test fixture (`KERNEL_FIXTURE_TRUST`,
 * never reachable from config or the CLI) has no archive: its identity is the sha512 of its name,
 * version and canonical permission set, so a fixture whose permissions change needs a new grant
 * like an archive would, and its section is derived from its module manifest.
 */
export function declaredRevisionFacts(
  manifest: ExtensionManifest,
  set: PermissionSet,
  isolated: Pick<IsolatedSource, "section" | "sha512"> | undefined,
): RevisionFacts {
  if (isolated?.sha512 !== undefined) {
    return {
      revision: { plugin: manifest.name, version: manifest.version, sha512: isolated.sha512 },
      set,
      section: isolated.section,
      required: true,
    };
  }
  // Never reuse the pin's test grant for an ordinary source load against the same test DB.
  const pin = sourceGrantPin(manifest);
  const sha512 = createHash("sha512")
    .update(
      canonicalJson({
        fixture: manifest.name,
        version: manifest.version,
        set,
        ...(pin && { fixtureGrant: { entryUrl: pin.entryUrl, expectedKeys: pin.expectedKeys } }),
      }),
    )
    .digest("hex");
  return {
    revision: { plugin: manifest.name, version: manifest.version, sha512 },
    set,
    section: {
      ...((manifest as { client?: unknown }).client !== undefined && { client: {} }),
      manifest: { config: { deployment: set.config.deployment } },
    } as unknown as RevisionFacts["section"],
    required: true,
  };
}

/**
 * The reviewed revision an isolated start runs, as its grant is bound to, or undefined when there
 * is none (the caller refuses a model provider without it):
 * - an install: its `extension_packages` row (`readInstalled`, by the started package's sha256
 *   and the plugin's name; null while its sha512 is not recorded), whatever the activation carries;
 * - a config-declared archive: its own sha512, only when the started revision (`revision`, the
 *   archive's sha256 digest) is that archive. The binding is the snapshot itself: the sha256 and
 *   the sha512 are hashed from the same bytes read once (`readConfiguredExtensionPackage`), and the
 *   files the child runs are checked against digests derived from those bytes (`stagePackage`).
 */
export async function reviewedIsolatedRevisionOf(
  spec: Pick<InstanceSpec, "source" | "sha256" | "isolated"> & {
    manifest: { name: string; version: string };
  },
  revision: string,
  readInstalled: (plugin: string, sha256: string) => Promise<RevisionIdentity | null | undefined>,
): Promise<RevisionIdentity | undefined> {
  const plugin = spec.manifest.name;
  if (spec.source === "install") {
    if (!spec.sha256 || spec.sha256 !== revision) return undefined;
    const row = await readInstalled(plugin, spec.sha256);
    return row && row.plugin === plugin ? row : undefined;
  }
  const isolated = spec.isolated;
  if (!isolated?.sha512 || isolated.digest !== revision) return undefined;
  return { plugin, version: spec.manifest.version, sha512: isolated.sha512 };
}

/**
 * What an isolated start passes `isolatedRevision` for a model provider (`{}` for any other
 * section): the reviewed revision ({@link reviewedIsolatedRevisionOf}) and, from the isolation
 * test seam only, the load driver's member reader.
 */
export async function isolatedModelStart(
  spec: Parameters<typeof reviewedIsolatedRevisionOf>[0] & { isolated: IsolatedSource },
  revision: string,
  readInstalled: Parameters<typeof reviewedIsolatedRevisionOf>[2],
  seams: KernelIsolationTestSeams | undefined,
): Promise<{
  section?: ExtensionPackageSection;
  reviewed?: RevisionIdentity | undefined;
  testModelLoadMember?: ReturnType<typeof testModelLoadMemberFor>;
}> {
  const provides = extensionPointRefs(spec.isolated.section.manifest.provides);
  if (!provides.includes(MODEL_PROVIDER_EXTENSION_POINT_V2)) return {};
  const reviewed = await reviewedIsolatedRevisionOf(spec, revision, readInstalled);
  const { section } = spec.isolated;
  // ExtensionBlobs stores the two identity fields in the package row only. Restore them
  // from that grant-bound revision. Never overwrite conflicting copies or repair config.
  return {
    ...(spec.source === "install" &&
      reviewed &&
      !("name" in section) &&
      !("version" in section) && {
        section: { ...section, name: reviewed.plugin, version: reviewed.version },
      }),
    reviewed,
    testModelLoadMember: testModelLoadMemberFor(seams, spec.manifest.name),
  };
}

/**
 * The single-provider extension points `manifest` provides that `others` already provide, with
 * those providers (a `conflict` pending's {@link PendingExtension.conflicts}).
 */
function conflictsOf(
  manifest: ExtensionManifest,
  others: ExtensionManifest[],
): { extensionPoint: string; providers: string[] }[] {
  return manifest.provides
    .filter((ref) => EXTENSION_POINT_CARDINALITY[parseExtensionPoint(ref).name] === "single")
    .map((extensionPoint) => ({
      extensionPoint,
      providers: others
        .filter((m) => m.name !== manifest.name && m.provides.includes(extensionPoint))
        .map((m) => m.name),
    }))
    .filter((c) => c.providers.length > 0);
}

/** The replica status reason of a pending extension (a grant that does not serve: `approval`). */
function pendingReasonOf(p: PendingExtension): PendingReason {
  return p.reason === "dependency" || p.reason === "conflict" ? p.reason : "approval";
}

/** 待批准插件的 warn 日志：点名插件、原因与新增项（依赖原因写明阻塞的能力与提供方）。 */
function warnPending(log: KernelDeps["log"], p: PendingExtension): void {
  if (p.reason === "conflict") {
    log.warn(
      "extension not loaded: it provides a single-provider extension point another extension already provides (disable that one and this one loads, no restart)",
      { plugin: p.plugin, version: p.version, conflicts: p.conflicts },
    );
    return;
  }
  if (p.reason === "dependency") {
    const missing = (p.blockedBy ?? []).some((b) => b.providers.length === 0);
    log.warn(
      missing
        ? "extension not loaded: an extension point it needs has no provider (e.g. permissions.storage needs an object-store@1 extension such as object-store-s3)"
        : "extension not loaded: a required extension point is only provided by extensions awaiting permission approval",
      { plugin: p.plugin, version: p.version, blockedBy: p.blockedBy },
    );
    return;
  }
  log.warn(
    "extension not loaded: its revision has no serving grant (a super admin approves its permission review in the admin console, or run `capybara extensions review`, then the `capybara extensions approve <name> --review-hash <hash>` it prints; a config-declared extension or required bootstrap plugin is approved with `capybara bootstrap review` and `capybara bootstrap approve --review-hash <hash>`; running replicas load it without a restart)",
    { plugin: p.plugin, version: p.version, status: p.status, detail: p.detail },
  );
}

/**
 * The identity of a host built without dependency injection: extension logins need the kernel's
 * sealed rows (`ConfiguredExtensionDbIdentity`), so every use fails.
 */
const missingIdentity: ExtensionDbIdentity = {
  login() {
    throw new Error("An extension host needs the kernel's ConfiguredExtensionDbIdentity");
  },
  resolve: async () => {
    throw new Error("An extension host needs the kernel's ConfiguredExtensionDbIdentity");
  },
  candidates: async () => {
    throw new Error("An extension host needs the kernel's ConfiguredExtensionDbIdentity");
  },
};

/** The refusal of a login that is not ready (`extension.db_login_not_ready`). */
function isLoginNotReady(error: unknown): boolean {
  return error instanceof ApiError && error.code === "extension.db_login_not_ready";
}

function hasHostServices(source: IsolatedSource): boolean {
  return (source.section.manifest.permissions?.deviceAccess?.hostServices?.length ?? 0) > 0;
}

function archiveKey(manifest: { name: string; version: string }, source: IsolatedSource): string {
  if (!source.sha512)
    throw new Error(`plugin ${manifest.name}: a host service archive requires a revision sha512`);
  return revisionLeaseKey(manifest.name, { version: manifest.version, sha512: source.sha512 });
}

/**
 * Runs one extension's migrations (`migrationsDir` is the absolute migrations directory, undefined
 * when there are none) and returns the applied files, or undefined without migrations. The
 * migrator holds a per-schema advisory lock on its session: when several replicas start at once,
 * one runs them and the others then find them all applied.
 */
async function migratePlugin(
  db: KernelSchemaDb,
  connection: ExtensionDbConnection,
  manifest: ExtensionManifest,
  migrationsDir: string | undefined,
  connectTimeoutMs: number | undefined,
  signal?: AbortSignal,
  archive?: IsolatedSource,
): Promise<{ schema: string; applied: string[] } | undefined> {
  if (!migrationsDir) return undefined;
  // The initial admission predates login resolution. Recheck the exact archive before SQL
  // on both the migration command and activation, including credential changes.
  if (archive && hasHostServices(archive)) {
    await assertHostMigrationGrant(
      db,
      manifest.name,
      archiveKey(manifest, archive),
      migrationHostServices(archive.section),
    );
  }
  const schema = pluginSchemaName(manifest.name);
  try {
    const { applied } = await migrate(
      connection.url,
      { schema, dir: migrationsDir, reviewed: reviewedMigrationsOf(archive) },
      {
        connectTimeoutMs,
        signal,
        extensionLogin: connection.login,
      },
    );
    return { schema, applied };
  } catch (e) {
    throw new Error(`plugin ${manifest.name}: migration failed: ${errMsg(e)}`, { cause: e });
  }
}

/**
 * The reviewed migration files of a configured archive, whose migrations run from its unpacked
 * cache: the SQL is checked against the digests of its reviewed snapshot. Throws when they are
 * unknown; a module declared by path (no archive) has none.
 */
function reviewedMigrationsOf(archive: IsolatedSource | undefined) {
  if (archive === undefined) return undefined;
  if (archive.files === undefined)
    throw new Error("the reviewed package files of its migrations are unknown");
  return { path: packagePath(archive.section.migrations ?? ""), files: archive.files };
}

/**
 * Every `secret()` in an extension's deployment schema must sit on an object field path (see
 * `unreachableSecrets`); otherwise the kernel cannot store and mask it on its own and would keep
 * and echo it in clear, so the load is refused, naming the extension and the path.
 */
export function assertSecretsReachable(manifest: ExtensionManifest): void {
  const schema = manifest.config?.deployment;
  if (!schema) return;
  const bad = unreachableSecrets(schema);
  if (bad.length > 0) {
    throw new Error(
      `plugin ${manifest.name}: config.deployment: ${bad.map((p) => `secret() at "${p}"`).join(", ")} is not on an object field path; secret() inside union / intersection / transform / pipe / lazy / array / record / tuple is not supported — mark the whole enclosing object field secret instead`,
    );
  }
}

/** 按模块解析的插件（配置声明）的迁移目录：清单 `migrations` 相对模块所在目录。 */
const migrationsDirOf = (m: ExtensionManifest, dir: string): string | undefined =>
  m.migrations ? resolvePath(dir, m.migrations) : undefined;

/**
 * The load entry for install records (C13 / C16): the records desired enabled, syncing to local disk
 * (returns the entry URL) and migrating under the lock. Implemented by the kernel with
 * `ExtensionInstalls` + `syncPackage` + `ensureMigrated`; the host calls it only after the
 * config-declared extensions have loaded (the package may be in object storage, so the object-store
 * extension must be ready).
 */
export interface InstalledExtensionLoader {
  tier?(d: DesiredExtension, verifyBytes: boolean): Promise<ExtensionTier>;
  desired(): Promise<DesiredExtension[]>;
  sync(d: DesiredExtension): Promise<string>;
  /**
   * The file digests of the package `sha256` names, from its bytes verified against that digest
   * (never the unpacked cache): what an isolated start of the install checks its staged tree
   * against ({@link PackageFileDigests}).
   */
  packageFiles(d: { name: string; sha256: string }): Promise<PackageFileDigests>;
  /**
   * 该包的迁移（`dir` 为审阅过的 `capybara.migrations` 的绝对路径，没有迁移时为 undefined）：
   * 已迁移或本副本持锁迁移完成 → `migrated`；别的副本正在迁移 → `busy`（记 pending / migration，等
   * `plugins.migrated` 或下一个周期）；迁移出错时抛出。见 `ensureMigrated`。`signal` 在宿主关闭时中止（结束迁移会话）。
   */
  migrate(
    d: DesiredExtension,
    dir: string | undefined,
    signal: AbortSignal,
  ): Promise<"migrated" | "busy">;
}

/**
 * 安装记录加载失败的原因（写进副本状态行的 `reason`，`detail` 只写错误消息）：同步失败、包字节与 sha256 不符、
 * 导入失败、模块清单与审阅过的静态清单不符、setup 失败、迁移失败。
 */
export type InstallFailureReason =
  | "sync_failed"
  | "sha_mismatch"
  | "import_failed"
  | "manifest_mismatch"
  | "setup_failed"
  | "migration_failed";

/**
 * A pending status reason: the revision's grant could not be read (plan task 1.3b). It is retried
 * at the next convergence; a serving revision keeps its tier instead.
 */
export const GRANT_UNAVAILABLE = "grant_unavailable";

/**
 * A pending status reason: the revision runs isolated and this replica's supervisor is failing
 * (plan task 1.5a). It fails closed on this replica only: never an in-process fallback, and the
 * replicas whose supervisor is ready keep serving it.
 */

/** The pending detail of a revision whose grant does not cover what its realms force. */
function pendingReviewDetail(placement: RevisionPlacement): string {
  const deviceDetail = deviceReviewDetail(placement);
  if (deviceDetail) return deviceDetail;
  const uncovered = Object.entries(placement.uncovered)
    .map(([realm, keys]) => `${realm} (${(keys ?? []).join(", ")})`)
    .join(", ");
  return `Its grant does not cover full access for ${uncovered}; review the revision again`;
}

/** One item of {@link ExtensionHost.declaredPlugins}. */
export interface DeclaredExtensionInfo {
  name: string;
  source: "config";
  version: string;
  permissions: PermissionSet;
  /** 清单有部署级配置 schema。 */
  configurable: boolean;
  /** 启动配置里的部署配置按 schema 校验通过（没有 schema 时恒为 true）。 */
  configValid: boolean;
  /** The plugin.json `displayName` of the module's plugin directory, if any. */
  displayName: LocalizedName | null;
  /** The extension points the manifest provides, in declared order. */
  provides: string[];
  /** Its revision as its grant is keyed and decided ({@link declaredRevisionFacts}). */
  facts: RevisionFacts;
}

/** The extension sources of {@link ExtensionHost.load}, loaded in this order (see {@link ExtensionSource}). */
export interface ExtensionLoadPlan {
  /** The startup config `extensions` list. */
  config?: string[];
  /** 安装记录。 */
  installs?: InstalledExtensionLoader;
}

/** The load parameters of one extension (internal to {@link ExtensionHost}). */
interface Activation {
  isolated?: IsolatedSource | undefined;
  manifest: ExtensionManifest;
  source: ExtensionSource;
  optionalBootstrap?: boolean;
  sha256: string | null;
  /** 模块入口（`file:` URL）。 */
  entryUrl: string;
  migrationsDir: string | undefined;
  set: PermissionSet;
  decision: ApprovalDecision;
  /**
   * Its admission by its own grant, as last decided (a retry of a pending config-declared
   * extension decides it again, {@link activatePendingNow}).
   */
  grant: HostAdmission;
  /** 配置声明的插件出错直接抛（内核启动失败）；安装记录只记 failed，其余照常。 */
  fatal: boolean;
  /** Install records: migrate under the lock (see {@link InstalledExtensionLoader.migrate}) instead of migrating under the schema lock directly. */
  migrate?: () => Promise<"migrated" | "busy">;
  /**
   * 安装记录：`manifest` 只是审阅过的静态清单（{@link manifestOfSection}），权限闸门放行之后才调用它导入真实模块
   * 并核对静态清单（不一致抛 {@link ManifestMismatchError}）。批准之前不执行插件的任何代码（含模块顶层代码）。
   */
  importModule?: () => Promise<ExtensionManifest>;
}

/**
 * 安装记录准备好的加载候选（同步、按静态清单与迁移 SQL 算权限之后；不导入模块；同一个包结果不变，按 sha 缓存）。
 * `manifest` 是静态清单（{@link manifestOfSection}），只供依赖解析与权限闸门用。
 */
interface InstallCandidate {
  d: DesiredExtension;
  manifest: ExtensionManifest;
  set: PermissionSet;
  entryUrl: string;
  /** 包根目录（解包后的 `package/`）。 */
  root: string;
  migrationsDir: string | undefined;
}

/** Election precedes per-install admission. Leave broken optional records to applyInstalls
 * so an unrelated rejected revision cannot block withdrawals or storage recovery. */
export function storageCandidates(desired: DesiredExtension[]) {
  const pinned = desired.find((d) => d.personalStorage && d.required && d.name === STORAGE_PLUGIN);
  return desired.filter((item) => {
    if (pinned && item !== pinned && providesObjectStore(item)) return false;
    try {
      const points = extensionPointRefs(item.section.manifest.provides);
      if (points.every((point) => typeof point === "string")) return true;
    } catch {
      // A missing manifest or non-declaration cannot participate in the election.
    }
    if (item.required !== false)
      throw new Error(
        `Cannot determine storage requirements for ${item.name}. Check the required plugin manifest.`,
      );
    return false;
  });
}

/** Whether a record's reviewed manifest provides object-store@1 (a malformed one does not). */
function providesObjectStore(d: DesiredExtension): boolean {
  try {
    return extensionPointRefs(d.section.manifest.provides).includes(OBJECT_STORE_EXTENSION_POINT);
  } catch {
    return false;
  }
}

/**
 * The required install providing object-store@1 (the bootstrap pin), if any. No other provider,
 * config-declared or installed, runs beside it (P5.2): each is refused with
 * {@link competingStoreRefusal}, never elected instead.
 */
function requiredStoreOf(desired: readonly DesiredExtension[]): DesiredExtension | undefined {
  return (
    desired.find((d) => d.personalStorage && d.required && d.name === STORAGE_PLUGIN) ??
    desired.find((d) => d.required && providesObjectStore(d))
  );
}

const competingStoreRefusal = (name: string, required: string) =>
  `${name} provides object-store@1 beside the required plugin ${required}, which alone provides object storage`;

/** Why an object store is refused outside the isolated tier (P5.2; test fixtures excepted). */
const IN_PROCESS_STORE_REFUSAL =
  "Object storage runs only in the isolated extension tier, never in the kernel process; configure extensionHost.isolation";
const IN_PROCESS_STORE_FULL_ACCESS =
  "Object storage runs only in the isolated extension tier, never in the kernel process; this revision needs full access, so it cannot run";

/** Only the elected provider and its storage-independent prerequisites may run in this pass. */
export function storagePrerequisites(
  provider: DesiredExtension,
  inventory: DesiredExtension[],
  declared: ExtensionManifest[],
) {
  const selected = new Set<string>();
  const visiting = new Set<string>();
  const visit = (item: DesiredExtension) => {
    if (selected.has(item.name)) return;
    const manifest = manifestOfSection(item.section.manifest);
    if (visiting.has(item.name) || item.blobStore !== "pg" || manifest.permissions?.storage)
      throw new Error("Object storage bootstrap dependency cycle");
    visiting.add(item.name);
    for (const ref of manifest.requires ?? []) {
      if (declared.some((m) => m.provides.includes(ref))) continue;
      for (const next of inventory)
        if (extensionPointRefs(next.section.manifest.provides).includes(ref)) visit(next);
    }
    visiting.delete(item.name);
    selected.add(item.name);
  };
  visit(provider);
  return inventory.filter((d) => selected.has(d.name));
}

/**
 * 由审阅过的静态清单拼出解析依赖、判定权限闸门用的清单（没有 setup 与配置 schema，不能用来加载）。
 * 闸门放行后导入的真实模块必须与静态清单一致（{@link matchesSection}），两者在依赖解析上等价。
 */
function manifestOfSection(m: StaticExtensionManifest): ExtensionManifest {
  const declaration = staticPermissionDeclarations(m);
  return {
    name: m.name,
    version: m.version,
    sdk: m.sdk,
    provides: declaration.provides,
    requires: declaration.requires,
    optional: declaration.optional,
    permissions: declaration.permissions,
    ...(m.ui !== undefined && { ui: m.ui }),
    setup() {
      throw new Error(`plugin ${m.name}: static manifest cannot be set up`);
    },
  } as unknown as ExtensionManifest;
}

function isolatedManifestOf(section: PluginExtensionSection): ExtensionManifest {
  const manifest = manifestOfSection(section.manifest);
  const schema = section.configSchemas?.deployment;
  const checked = {
    ...manifest,
    ...(schema && {
      config: {
        deployment: manifest.permissions?.arkDiscovery
          ? arkDeploymentSchema(manifest, schema)
          : isolatedDeploymentSchema(schema),
      },
    }),
    ...(section.migrations && { migrations: packagePath(section.migrations) }),
  };
  assertSecretsReachable(checked);
  return checked;
}

export class CutoverAuthorityError extends Error {
  constructor(
    readonly reason: "epoch_changed" | "epoch_unavailable" | "authority" | "recheck_failed",
  ) {
    super(`Cannot confirm cutover authority (${reason})`);
  }
}

/** Only the local host can diagnose a shortfall in the serving quota shared by A and B. */
export class CutoverCapacityError extends Error {
  constructor(readonly missingWarmTargets: number) {
    super("Insufficient serving lanes for overlapping revisions");
  }
}

/** Resolves extensions and their configuration, runs migrations and registers capabilities. */
@Injectable()
export class ExtensionHost {
  /**
   * Only resolves extensions and runs migrations in dependency order: no deployment config check, no
   * setup, no Redis (for `capybara migrate`). Like `load()` it checks secret markers first
   * (`assertSecretsReachable`); if any extension has a problem, none is migrated.
   * Returns every extension that declares migrations, with the files applied this time.
   * The same admission as `load()`: an extension whose revision has no serving grant of its own (and
   * those whose `requires` only such extensions satisfy) is not migrated and is reported through
   * `onPending`; needs the kernel migrations to have run (reads `extension_revision_grants`). The
   * realms are decided for the configured host profile (`isolationConfigured`), as the bootstrap
   * review grants them.
   */
  static async migrateOnly(
    specifiers: string[],
    opts: KernelFixtureTrust &
      KernelIsolationTestSeams & {
        dbUrl: string;
        extensionIdentity: ExtensionDbIdentity;
        resolveFrom?: string;
        connectTimeoutMs?: number;
        migrationTimeoutMs?: number;
        packageCacheDir?: string;
        maxPackageBytes?: number;
        /** `extensionHost.isolation` is configured (the host profile the realms are decided for). */
        isolationConfigured?: boolean;
        onPending?: (pending: PendingExtension[]) => void;
        /**
         * Extensions whose login is not ready yet, not migrated here; the host migrates each once
         * the reconcile made its login ready.
         */
        onLoginPending?: (plugins: string[]) => void;
      },
  ): Promise<{ plugin: string; schema: string; applied: string[] }[]> {
    const from = resolvePath(opts.resolveFrom ?? process.cwd());
    const entries = await importEntries(
      specifiers,
      from,
      opts[KERNEL_FIXTURE_TRUST] !== undefined,
      opts.maxPackageBytes,
      opts.packageCacheDir ?? join(from, ".capybara", "plugins"),
    );
    const dirs = new Map(entries.map((e) => [e.manifest.name, e.dir]));
    const isolation = new Map(
      entries.flatMap((e) => (e.isolated ? [[e.manifest.name, e.isolated] as const] : [])),
    );
    const ordered = resolveExtensions(
      entries.map((e) => e.manifest),
      SDK_VERSION,
    );
    for (const manifest of ordered) assertSecretsReachable(manifest);
    const identity = opts.extensionIdentity;
    if (!ordered.length) return [];
    const sets = await permissionSets(ordered, dirs, isolation);
    const raw = createDb(opts.dbUrl, 1, () => {}, { connectTimeoutMs: opts.connectTimeoutMs });
    const host = opts.isolationConfigured ? "available" : "not_configured";
    const grants = new Map<string, AdmissionGrant>();
    try {
      for (const manifest of ordered) {
        const facts = declaredRevisionFacts(
          manifest,
          sets.get(manifest.name) as PermissionSet,
          isolation.get(manifest.name),
        );
        const own = await readLiveGrant(kernelDb(raw), {
          ...facts.revision,
          sha512: facts.revision.sha512 as string,
        });
        grants.set(
          manifest.name,
          admissionGrantOf(
            revisionDecision(
              facts,
              { own },
              host,
              autoGrantRefusal(),
              testIsolatedPointsFor(opts, facts.revision),
            ),
          ),
        );
      }
      const decisions = planAdmission(ordered, grants);
      const pending = decisions.flatMap((d) => (d.action === "pending" ? [d.pending] : []));
      if (pending.length > 0) opts.onPending?.(pending);
      const skip = new Set(pending.map((p) => p.plugin));
      const toMigrate = ordered.filter((m) => !skip.has(m.name));
      const out: { plugin: string; schema: string; applied: string[] }[] = [];
      const waiting: string[] = [];
      for (const manifest of toMigrate) {
        const name = manifest.name;
        let target: ExtensionDbConnection;
        try {
          target = await identity.resolve(name);
        } catch (error) {
          // the start gate's rule: no migration before the login is ready, never another login
          if (!isLoginNotReady(error)) throw error;
          waiting.push(name);
          continue;
        }
        const source = isolation.get(name);
        if (source) {
          assertIsolatedBootSection(source.section, testAdmissionFor(opts, name));
        }
        const r = await migratePlugin(
          kernelDb(raw),
          target,
          source ? isolatedManifestOf(source.section) : manifest,
          source?.section.migrations
            ? join(source.root, packagePath(source.section.migrations))
            : migrationsDirOf(manifest, dirs.get(name) as string),
          opts.connectTimeoutMs,
          source ? AbortSignal.timeout(opts.migrationTimeoutMs ?? 300_000) : undefined,
          source,
        );
        if (r) out.push({ plugin: manifest.name, ...r });
      }
      if (waiting.length > 0) opts.onLoginPending?.(waiting);
      return out;
    } finally {
      await raw.destroy();
    }
  }

  /** Reads configured package identities for bootstrap without starting extension code. */
  static async declaredNames(
    specifiers: string[],
    opts: KernelFixtureTrust & { resolveFrom?: string; maxPackageBytes?: number } = {},
  ): Promise<Set<string>> {
    const entries = await importEntries(
      specifiers,
      resolvePath(opts.resolveFrom ?? process.cwd()),
      opts[KERNEL_FIXTURE_TRUST] !== undefined,
      opts.maxPackageBytes,
    );
    return new Set(entries.map((e) => e.manifest.name));
  }

  /**
   * 只导入、校验并按依赖排序插件，计算各自的权限集合；不迁移、不调用 setup、不连数据库与 Redis
   * （供 `capybara extensions review / approve`）。返回依赖拓扑序。
   */
  static async inspect(
    specifiers: string[],
    opts: KernelFixtureTrust & { resolveFrom?: string; maxPackageBytes?: number } = {},
  ): Promise<InspectedExtension[]> {
    const from = resolvePath(opts.resolveFrom ?? process.cwd());
    const entries = await importEntries(
      specifiers,
      from,
      opts[KERNEL_FIXTURE_TRUST] !== undefined,
      opts.maxPackageBytes,
    );
    const dirs = new Map(entries.map((e) => [e.manifest.name, e.dir]));
    const isolation = new Map(
      entries.flatMap((e) => (e.isolated ? [[e.manifest.name, e.isolated] as const] : [])),
    );
    const ordered = resolveExtensions(
      entries.map((e) => e.manifest),
      SDK_VERSION,
    );
    for (const manifest of ordered) assertSecretsReachable(manifest);
    const sets = await permissionSets(ordered, dirs, isolation);
    const out: InspectedExtension[] = [];
    for (const manifest of ordered) {
      const dir = dirs.get(manifest.name) as string;
      const source = isolation.get(manifest.name);
      let inspected = manifest;
      if (source) {
        try {
          inspected = isolatedManifestOf(source.section);
        } catch {
          // The static permission review remains available for an inadmissible config schema.
        }
      }
      out.push({
        source: "config",
        ...(source && { isolated: true }),
        manifest: inspected,
        dir,
        permissions: sets.get(manifest.name) as PermissionSet,
        facts: declaredRevisionFacts(manifest, sets.get(manifest.name) as PermissionSet, source),
        displayName: source
          ? (source.displayName ?? null)
          : ((await declaredDisplayName(dir, manifest.name)).displayName ?? null),
      });
    }
    return out;
  }

  /**
   * M-1: plugin → mount points where deployment state expects `policy` hooks. A per-replica copy of PG
   * deployment state (like the registry), rebuilt on every load / converge, never written elsewhere.
   */
  private readonly declaredIsolation = new Map<string, IsolatedSource>();
  private readonly quota = new Map<string, IsolatedExtensionQuota>();
  /** The bytes every isolated codec result sink on this replica may hold together (3.2e L1). */
  private readonly codecSinkBudget = new CodecSinkBudget();
  // Web fetch results must not starve policy inputs of replica capacity.
  private readonly policyInputBudget = new CodecSinkBudget();
  private readonly isolatedAuthority = new WeakMap<ExtensionInstance, AbortController>();
  private requiredStorage: { name: string; sha256: string | null; mayBeNew: boolean } | undefined;
  private storageReason = "not registered";
  // Recovery must not inherit an org, transaction or request from the failing call.
  private readonly storageContext = AsyncLocalStorage.snapshot();
  private readonly stopStorageProbes = new AbortController();
  private initialStorage: { name: string; sha256: string | null } | undefined;
  private readonly storageGates = new WeakMap<ExtensionInstance, StorageReadiness>();
  private readonly coldStorage = new WeakMap<
    ExtensionInstance,
    StorageStartup & { deadline: number; rechecked: boolean }
  >();
  private readonly isolatedLanes = new WeakMap<ExtensionInstance, IsolatedLanes>();
  private readonly isolatedWarmChecks = new WeakMap<
    ExtensionInstance,
    (orgId?: string, startup?: StorageStartup) => Promise<boolean>
  >();
  private readonly isolatedCutovers = new Map<string, IsolatedCutover>();
  private readonly withdrawnCutovers = new Map<string, ExtensionInstance>();
  private demandReplicaCount = 1;
  private nextReplicaCountRead = 0;
  private replicaCountReading: Promise<void> | undefined;
  /** Failed isolated lane starts: one warning per plugin per minute through a crash loop. */
  private readonly laneStartWarnings = warningWindow(60_000);
  /** This replica's live `ctx.db` pools by extension, for the `extension-db-login-changed` hint. */
  private readonly dbPools = new Map<string, Set<ExtensionDbPoolControl>>();
  /** The `28P01` path's bound on this replica (per replica by design) and who is degraded here. */
  private readonly credentialRecoveries = new CredentialRecoveryBound();
  private readonly degradedLogins = new Set<string>();
  private readonly isolatedGrants: IsolatedInvocationGrants;
  /** The permission leases of this replica's instances (revocation, plan task 1.3e). */
  private readonly revisionLeases: RevisionLeases;
  /** The kernel-owned E2B sender (#2312 N7), built on first use; closed with the host. */
  private e2b: E2bEndpoint | undefined;
  private readonly kernelOwned = new AbortController();
  private readonly kernelDbHandle: KernelDb;
  /**
   * This replica's view of the deployment grant epoch; polls once an isolated grant was issued or
   * an instance with a package opened its permission lease.
   */
  private readonly grantEpoch: GrantEpoch;
  /** Each org's network policy for isolated `ctx.net` checks, per grant epoch (plan task 2.7c). */
  private readonly networkPolicies: NetworkPolicyCache;
  private readonly epochReader: ReturnType<typeof grantEpochReader>;
  /** Which orgs get their own label on the isolation metrics (the largest few). */
  private readonly orgLabels: OrgLabels;
  /** This replica's isolated usage increments, flushed every 10 s once isolated work started. */
  private readonly usageCounters = new ExtensionUsageCounters();
  private readonly usageFlusher: ExtensionUsageFlusher;
  private readonly unobserveEpochLag: () => void;
  private readonly sandboxSession = randomUUID();
  /**
   * This replica's sandbox backend, built from `extensionHost.isolation` on first use (its fields
   * need a restart). Its capacity view (3.1b) starts with the first isolated instance.
   */
  private backend: SandboxBackend | undefined;
  private personalSlots?: PersonalStoreSlots;
  private createPersonalSlots(deployment: string, role: string, profile: DeploymentProfileLease) {
    return new PersonalStoreSlots(
      "/run/capybara/personal-store",
      10001,
      deployment,
      role,
      this.sandboxSession,
      profile,
    );
  }
  private assertProfile() {
    this.profile?.assertFresh();
  }
  private capacityCache: { from: unknown; limits: IsolatedCapacity } | undefined;
  private readonly executionTier = new Map<string, ExtensionTier>();
  private policyExpected = new Map<string, readonly string[]>();
  /**
   * Runs the hooks of this process's active plugin instances (resolved from the registry on every
   * call, so an upgrade fires only the new generation; calls go through each instance's in-flight
   * tracker and are drained on revocation). Organization enablement is {@link enabledPlugins}.
   */
  readonly hooks: HookRegistry;
  /** 加载成功过的插件的加载参数（同进程重新加载用；撤销后保留，`unavailable` 据此判断）。 */
  private readonly specs = new Map<string, InstanceSpec>();
  /** 因必需能力没了而随提供方卸下的插件：提供方回来后重新加载。 */
  private readonly unloadedForDependency = new Set<string>();
  /** 每个插件已产生的实例代数。 */
  private readonly generations = new Map<string, number>();
  /** 本进程导入过的模块入口（不同入口数超过阈值时告警：旧代码留在内存直到重启）。 */
  private readonly imports = new ImportTracker();
  /** 串行化 unload / reload（同一时刻只做一件，依赖方的连锁处理不交错）。 */
  private lifecycle: Promise<unknown> = Promise.resolve();
  /** 安装记录里的插件名缓存（TTL + 注册表变化时作废）。 */
  private installedCache: { at: number; names: Promise<Set<string>> } | undefined;
  /** 本次因权限待批准（或依赖待批准插件）而未加载的插件。 */
  private readonly pendingPlugins: PendingExtension[] = [];
  /**
   * 待批准（或运行中加载失败）的配置声明插件的加载参数：{@link activatePending} / {@link converge} 据此重试。
   * 安装记录不在这里：每次 converge 都按 PG 期望状态重新判定。
   */
  private readonly pendingActivations = new Map<string, Activation>();
  /**
   * The load parameters of each config-declared extension that loaded: when its deployment config
   * is cleared and the rest is invalid it goes back to {@link pendingActivations} (pending config).
   */
  private readonly declaredActivations = new Map<string, Activation>();
  /** 安装记录准备好的候选（按插件名；sha 变了就作废）。 */
  private readonly prepared = new Map<string, InstallCandidate>();
  /** 闸门放行后导入过的安装记录真实清单（按插件名；部署配置 schema 用，含待配置而未加载的）。 */
  private readonly importedManifests = new Map<
    string,
    { sha256: string; manifest: ExtensionManifest }
  >();
  /** 本副本写过状态行的安装记录插件（停用 / 卸载后把未加载的那行标为 unloaded）。 */
  private readonly installRows = new Map<string, { version: string; sha256: string }>();
  /** Latest replica status writes that must be retried on the next convergence. */
  private readonly failedStatusWrites = new Map<string, ExtensionLoadStatus>();
  /** 启用的安装记录按静态清单声明提供的能力（最近一次 {@link applyInstalls}；待定插件的 blockedBy 用）。 */
  private installProvides = new Map<ExtensionPointRef, string[]>();
  /** 已记过 error 日志的加载失败（插件名 → `<sha>:<原因>`；加载成功后清掉）。 */
  private readonly loggedFailures = new Map<string, string>();
  /** 已告警过的「安装记录与配置声明重名」（每个名字只告警一次）。 */
  private readonly warnedConflicts = new Set<string>();
  /** 升级时被替换、后台排空中的旧实例（close() 等它们，最多 lifecycleWaitMs）。 */
  private readonly retiring = new Map<ExtensionInstance, Promise<void>>();
  /** 配置声明插件的清单与权限集合（含未加载的；后台列表与网页批准用）。 */
  private readonly declaredInfo = new Map<
    string,
    { source: "config"; manifest: ExtensionManifest; set: PermissionSet; facts: RevisionFacts }
  >();
  /**
   * Config-declared extensions' display names, read from their plugin directory's plugin.json at
   * load (from the startup config, the same on every replica; never written elsewhere).
   */
  private readonly declaredDisplayNames = new Map<string, LocalizedName>();
  /** 导入过的插件名 → 来源与包（含未加载的；重名被跳过的一方不在这里）。 */
  private readonly sources = new Map<string, { source: ExtensionSource; sha256: string | null }>();
  private didLoad = false;
  /** load() 的安装记录入口（{@link converge} 据此按 PG 期望状态收敛）。 */
  private installLoader: InstalledExtensionLoader | undefined;
  private closed = false;
  /** close() 时中止进行中的插件迁移。 */
  private readonly abort = new AbortController();
  /** 进行中的插件迁移（close() 等它结束，保证迁移连接不比宿主活得久）。 */
  private migrating: Promise<unknown> | undefined;
  /** 已创建、尚未登记（setup 进行中）的 ctx：close() 时立即关闭，不等 setup 返回。 */
  private settingUp: KernelExtensionContext | undefined;
  private readonly resolveFrom: string;
  /** What every extension's `ctx` is built from (kernel side only; nothing Nest crosses into `ctx`). */
  private readonly deps: KernelDeps;
  /** 配置声明插件的部署配置最近一次判定是否合法（后台列表用；没判定过时按启动配置校验）。 */
  private readonly configValidity = new Map<string, boolean>();
  /** The last config diagnostic by plugin, including its level, to deduplicate reconcile logs. */
  private readonly configReported = new Map<string, string>();
  /** `<name>@<version>` whose invalid config UI hints were warned about (a log dedupe only). */
  private readonly configUiWarned = new Set<string>();

  /**
   * The host builds each extension's `ctx` from the injected kernel services: the pool for
   * `ctx.db` on the extension's schema, Redis for `kv` / `lock` / `bus` and the queues, the
   * keyring for `secrets`. The config is read per call (`extensionConfig`, the drain and setup
   * time limits, `extensionPermissions.autoApprove`).
   *
   * `KERNEL_APP_OPTIONS.resolveFrom`: the directory bare package names are resolved from, default
   * `process.cwd()`; a relative path is made absolute against the cwd at construction. Absolute
   * paths and `file:` URL extension specifiers are used as they are; bare package names are
   * resolved with `createRequire(<resolveFrom>/noop.js).resolve`, so an extension package's exports
   * must expose the `default` (or `require`) condition.
   */
  constructor(
    /** The process's extension registry (one provider, shared with other domains). */
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    /**
     * The deployment's desired state (one way, spec §3): install record names (with the
     * config-declared ones the extensions "known to the deployment": routes of one not active on
     * this replica answer 503, an unknown name 404; cached {@link KNOWN_NAMES_TTL_MS}) and each
     * extension's effective deployment config (the startup config plus the fields stored in PG, C10).
     */
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    /** This replica's load status table (`extension_replica_status`): every load result writes a row. */
    @Inject(ReplicaStatusStore) private readonly status: ReplicaStatusStore,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KernelDb) kdb: KernelDb,
    @Inject(REDIS) redis: Redis,
    @Inject(REDIS_SUBSCRIBER) busSubscriber: BusSubscriber,
    @Inject(KEYRING) keyring: Keyring,
    @Inject(EmbedTickets) embedTokens: EmbedTickets,
    /** `ctx.ui.verifyEmbedToken`: the live check of a share-scoped token (file sharing spec §7). */
    @Inject(ShareLiveness) shares: ShareLiveness,
    @Inject(LockService) locks: LockService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(KERNEL_APP_OPTIONS)
    private readonly options: Pick<
      KernelAppOptions,
      | "resolveFrom"
      | typeof KERNEL_SOURCE_FIXTURE_GRANT
      | typeof KERNEL_KV_WRITE_FIXTURE
      | typeof KERNEL_CHANNEL_FIXTURE
      | typeof KERNEL_FIXTURE_TRUST
      | typeof KERNEL_ISOLATION_TEST_SEAMS
    >,
    /**
     * Each hook call's effective config for its organization, and the providers excluded from an
     * org's point resolution (layering spec A §6).
     */
    @Inject(EffectiveConfigs)
    private readonly effective: Pick<EffectiveConfigs, "get"> &
      Partial<Pick<EffectiveConfigs, "forArkDiscovery">>,
    /** `ctx.models`: the embeddings broker (spec B §5.4). */
    @Inject(ModelEmbeddings) embeddings: Pick<ModelEmbeddings, "embed" | "describe">,
    /** `ctx.models.generateImage`: the image generation calls (image generation spec §5.5). */
    @Inject(ModelImages) images: Pick<ModelImages, "generateForExtension" | "describeForExtension">,
    /** `ctx.net`: the internal endpoints each org's extension requests may reach (read per call). */
    @Inject(OrgNetworkAllowances) private readonly allowances: OrgNetworkAllowances,
    /** `ctx.dialIn`: the dial-in relay and the check that a device is the extension's own. */
    @Inject(DialInAccess) dialIn: DialInAccess,
    /** `ctx.devices`: the stored device reports, read again when a provider says they changed. */
    @Inject(DeviceReports) devices: DeviceReports,
    /**
     * Finds `DeviceAccessService` (`ctx.deviceAccess`, {@link DEVICE_ACCESS_BACKEND}) at the time
     * of use: its module imports the sandbox, devices and tools modules, which import this one (a
     * module cycle otherwise).
     * Absent (a hand-built host) or not found (the CLI): `ctx.deviceAccess` calls are refused.
     * `TriggerEventsService` (`ctx.triggers`, {@link TRIGGER_EVENTS_BACKEND}) and
     * `InboxItemsService` (`ctx.inbox`, {@link INBOX_ITEMS_BACKEND}) and `PluginReadsService`
     * (`ctx.agents`, `ctx.conversations`, `ctx.people`, {@link PLUGIN_READS_BACKEND}) and
     * `ExternalConversationsService` (`ctx.conversations`' external methods,
     * {@link EXTERNAL_CONVERSATIONS_BACKEND}) and
     * `ServiceEvents` (`ctx.devices.serviceEvent`, {@link SERVICE_EVENTS_BACKEND}) and
     * `ListingHistoryReader` (a loopback listing's history, {@link LISTING_HISTORY_BACKEND})
     * likewise.
     */
    @Optional()
    @Inject(ModuleRef)
    private readonly modules?: {
      get(token: typeof DEVICE_ACCESS_BACKEND, opts: { strict: false }): DeviceAccessBackend;
      get(token: typeof SERVICE_EVENTS_BACKEND, opts: { strict: false }): ServiceEventsBackend;
      get(token: typeof LISTING_HISTORY_BACKEND, opts: { strict: false }): ListingHistorySource;
      get(token: typeof ExtensionEffects, opts: { strict: false }): ExtensionEffects;
      get(token: typeof ExtensionEffectKeys, opts: { strict: false }): ExtensionEffectKeys;
      get(token: typeof TRIGGER_EVENTS_BACKEND, opts: { strict: false }): TriggersBackend;
      get(token: typeof INBOX_ITEMS_BACKEND, opts: { strict: false }): InboxBackend;
      get(token: typeof PLUGIN_READS_BACKEND, opts: { strict: false }): PluginReadsBackend;
      get(token: typeof E2B_CREATE_BACKEND, opts: { strict: false }): E2bCreateBackend;
      get(
        token: typeof EXTERNAL_CONVERSATIONS_BACKEND,
        opts: { strict: false },
      ): ExternalConversationsBackend;
    },
    /** Tests only: `ctx.net`'s DNS and dispatcher seams (`EXTENSION_NET_SEAMS`). */
    @Optional() @Inject(EXTENSION_NET_SEAMS) netSeams?: ExtensionNetSeams,
    @Inject(ConfiguredExtensionDbIdentity)
    private readonly dbIdentity: ExtensionDbIdentity = missingIdentity,
    /**
     * Revision approvals (plan task 1.5a): every admission decides by the revision's own grant.
     * A host without them (a hand-built one that passes none) admits nothing: it fails closed.
     */
    @Optional()
    @Inject(ExtensionRevisionApprovals)
    private readonly revisionApprovals?: Pick<
      ExtensionRevisionApprovals,
      "startGate" | "installedRevision" | "promoteIfCurrent" | "decideRevisionWithGrant"
    >,
    /** The `28P01` path owes the reconcile that re-asserts a changed verifier. */
    @Optional()
    @Inject(ExtensionDbLogins)
    private readonly dbLogins?: Pick<ExtensionDbLogins, "oweVerifierReassert">,
    /** `extensionPermissions.autoApprove` grants an install's revision ({@link autoGrantInstall}). */
    @Optional()
    @Inject(RevisionReviews)
    private readonly revisionReviews?: Pick<RevisionReviews, "autoGrant">,
    @Optional()
    @Inject(CapacityOverrides)
    private readonly capacityOverrides?: Pick<CapacityOverrides, "readFor">,
    @Optional() @Inject(LaneDemandStore) private readonly laneDemand?: LaneDemandStore,
    /**
     * Connector credential references, claimed by `ctx.net` (in process) and the isolated broker;
     * absent (a hand-built host): every such reference is refused.
     */
    @Optional()
    @Inject(ConnectorReferences)
    private readonly connectorReferences?: Pick<ConnectorReferences, "claim">,
    @Optional()
    @Inject(ExtensionRevisionGrants)
    private readonly pendingGrants?: Pick<ExtensionRevisionGrants, "owePendingProviderStops">,
    @Optional() @Inject(DeploymentProfileLease) private readonly profile?: DeploymentProfileLease,
  ) {
    const c = config.get();
    this.hooks = new HookRegistry({
      instances: () => this.registry.all(),
      current: (plugin) => this.registry.current(plugin),
      expectedPolicy: (mount) => this.expectedPolicy(mount),
      enabledPlugins: (orgId) => this.enabledPlugins(orgId),
      effectiveConfig: (orgId, plugin) => effective.get(orgId, plugin),
      locks,
      releaseCapacity: () => this.capacity(),
      config: () => ({ hooks: { timeoutMs: this.config.get().hooks.timeoutMs } }),
      log,
    });
    const capacity = this.capacity();
    this.epochReader = grantEpochReader({
      url: c.db.url,
      readTimeoutMs: grantEpochReadTimeoutMs(capacity.grantEpochMaxAgeMs),
      connectTimeoutMs: c.db.connectTimeoutMs,
      onError: (err) => this.log.warn("grant epoch connection error", { err }),
    });
    this.grantEpoch = new GrantEpoch({
      read: this.epochReader.read,
      maxAgeMs: capacity.grantEpochMaxAgeMs,
      onChange: () => {
        void this.isolatedGrants
          .epochChanged()
          .catch((err: unknown) =>
            this.log.warn("isolated extension grant revalidation failed", { err }),
          );
        void this.recheckCutoverOrgs().catch((err: unknown) =>
          this.log.warn("isolated cutover organization revalidation failed", { err }),
        );
        void this.revisionLeases
          .epochChanged()
          .then(() => this.fenceUnconfirmedCutovers())
          .catch((err: unknown) => {
            this.fenceUnconfirmedCutovers();
            this.log.warn("extension permission lease revalidation failed", { err });
          });
      },
      onUnchanged: (epoch, readAt) => {
        this.revisionLeases.epochUnchanged(epoch, readAt);
      },
      onSettleDeadline: (previousEpoch) => {
        this.isolatedGrants.fenceStale(previousEpoch);
        this.revisionLeases.fenceStale();
        this.fenceUnconfirmedCutovers();
      },
      onExpired: () => {
        this.log.warn("isolated extension grants fenced: the grant epoch could not be read");
        this.isolatedGrants.fenceAll();
        this.revisionLeases.fenceAll();
        this.fenceUnconfirmedCutovers();
      },
      onFault: (err) => this.log.warn("reading the extension grant epoch failed", { err }),
    });
    this.networkPolicies = new NetworkPolicyCache(
      (org) => this.allowances.policyFor(org),
      () => this.grantEpoch.fresh(),
    );
    this.isolatedGrants = new IsolatedInvocationGrants(
      this.grantEpoch,
      capacity.grantCacheEntries,
      () => performance.now(),
      capacity.grantFullRevalidationMs,
      ({ plugin, orgId, reason, calls }) => {
        // A fence that is not a revocation cancels live work: name it (#2195). Epoch outages
        // are already logged by the epoch reader (and fenceAll), so only counted here.
        if (reason === "recheck_failed" || reason === "recheck_deadline")
          this.log.warn("isolated extension grant fenced without a revocation", {
            plugin,
            orgId,
            reason,
            calls,
          });
        recordGrantFence(plugin, reason, calls);
      },
    );
    this.kernelDbHandle = kdb;
    const grantReads = kernelDb(kdb.pool);
    this.revisionLeases = new RevisionLeases({
      epochs: this.grantEpoch,
      // one query for every lease of a fence or epoch change
      read: async (sha256s) => {
        const grants = await readGrantSurfacesByLeaseKey(grantReads, sha256s);
        return new Map(sha256s.map((sha256) => [sha256, leaseStateOf(grants.get(sha256))]));
      },
      onUnload: (plugin) => {
        this.log.warn("extension grant revoked: unloading its generation", { plugin });
        // installs converge; a config-declared extension is admitted again by its own grant
        const after =
          this.specs.get(plugin)?.source === "config"
            ? this.unloadDeclaredUnlessAdmitted(plugin)
            : this.converge();
        void after.catch((err: unknown) =>
          this.log.error("converging after a grant revocation failed", { plugin, err }),
        );
      },
      onRestored: (plugin) => {
        // withdrawn registrations come back only with a new setup
        this.log.info("extension grant restored withdrawn keys: reloading it", { plugin });
        void this.reload(plugin).catch((err: unknown) => {
          if (!(err instanceof StagedReloadInterrupted))
            this.log.error("reloading after a restored grant failed", { plugin, err });
        });
      },
      onFault: (plugin, err) =>
        this.log.warn("reading an extension's revision grant failed", { plugin, err }),
    });
    this.unobserveEpochLag = observeGrantEpochLag(() => this.grantEpoch.lagSeconds());
    this.orgLabels = new OrgLabels({
      limits: () => ({
        minMembers: this.config.get().metrics?.orgLabelMinMembers ?? 1_000,
        maxOrgs: this.config.get().metrics?.orgLabelMaxOrgs ?? 20,
      }),
      read: (minMembers, maxOrgs) =>
        asPlatform("pick the org labels of the isolation metrics", async () => {
          const rows = await kernelDb(this.deps.db)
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
      onError: (err) => this.log.warn("reading the isolation metrics org labels failed", { err }),
    });
    this.usageFlusher = new ExtensionUsageFlusher({
      db: kdb.pool,
      counters: this.usageCounters,
      onError: (err) => this.log.warn("flushing isolated extension usage failed", { err }),
      onDropped: (detail) =>
        this.log.warn("isolated extension usage increments were dropped", detail),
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
    this.deps = {
      ...(this.effective.forArkDiscovery && {
        arkConfig: this.effective.forArkDiscovery.bind(this.effective),
      }),
      db: kdb.pool,
      dbUrl: c.db.url,
      connectTimeoutMs: c.db.connectTimeoutMs,
      redis,
      ...(this.options[KERNEL_FIXTURE_TRUST] === true &&
        this.options[KERNEL_KV_WRITE_FIXTURE] && {
          beforeKvWrite: this.options[KERNEL_KV_WRITE_FIXTURE],
        }),
      busSubscriber,
      redisUrl: c.redis.url,
      keyring,
      embedTokens,
      models: { embeddings, images },
      // ctx.models.embed and generateImage fire model.request through the same registry
      hooks: this.hooks,
      shares,
      net: {
        config,
        // the org policy per grant epoch, as for isolated destinations (plan task 2.7c, B2): a
        // change reaches every replica within the 5 s revocation bound
        allowances: { policyFor: (org) => this.networkPolicies.get(org) },
        ...(connectorReferences !== undefined && { connectorReferences }),
        ...(seams !== undefined && { seams }),
        // one replica-wide set of upgrade caps for every instance this host loads
        upgrades: new UpgradeLimiter(),
        upgradeOverride: async (plugin, orgId) => {
          if (!this.capacityOverrides) return undefined;
          return (await this.capacityOverrides.readFor(plugin, orgId)).org?.maxUpgrades;
        },
        usage: (orgId, plugin, direction, bytes) => {
          this.usageFlusher.start();
          this.usageCounters.add(orgId, plugin, `net_bytes_${direction}`, bytes);
        },
      },
      dialIn,
      devices,
      deviceAccess: () => {
        try {
          return modules?.get(DEVICE_ACCESS_BACKEND, { strict: false });
        } catch {
          return undefined;
        }
      },
      listingHistory: () => {
        try {
          return modules?.get(LISTING_HISTORY_BACKEND, { strict: false });
        } catch {
          return undefined;
        }
      },
      serviceEvents: () => {
        try {
          return modules?.get(SERVICE_EVENTS_BACKEND, { strict: false });
        } catch {
          return undefined;
        }
      },
      durableEffects: () => {
        try {
          return modules?.get(ExtensionEffects, { strict: false });
        } catch {
          return undefined;
        }
      },
      triggers: () => {
        try {
          return modules?.get(TRIGGER_EVENTS_BACKEND, { strict: false });
        } catch {
          return undefined;
        }
      },
      inbox: () => {
        try {
          return modules?.get(INBOX_ITEMS_BACKEND, { strict: false });
        } catch {
          return undefined;
        }
      },
      pluginReads: () => {
        try {
          return modules?.get(PLUGIN_READS_BACKEND, { strict: false });
        } catch {
          return undefined;
        }
      },
      externalConversations: () => {
        try {
          return modules?.get(EXTERNAL_CONVERSATIONS_BACKEND, { strict: false });
        } catch {
          return undefined;
        }
      },
      locks,
      leases: this.revisionLeases,
      registrationsChanged: (plugin) => this.registry.registrationsChanged(plugin),
      runWorkers: c.roles.includes("worker"),
      // extension queue workers wait for the start gate ({@link openWorkers})
      startWorker: (run) => {
        if (this.workersOpen) run();
        else this.pendingWorkers.push(run);
      },
      log,
    };
    this.registry.onChange(() => {
      this.installedCache = undefined;
    });
    this.resolveFrom = resolvePath(options.resolveFrom ?? process.cwd());
  }

  /** The startup config's `extensionConfig` (file / Nacos merged with env). */
  private get extensionConfig(): Record<string, unknown> {
    return this.config.get().extensionConfig;
  }

  /** Warning deduplication for the current revision of each loaded plugin. */
  private readonly silentToolWarnings = new Map<string, { revision: string; names: Set<string> }>();

  private isCurrentToolGeneration(instance: ExtensionInstance, generation: number): boolean {
    return (
      !this.closed &&
      generation === instance.generation &&
      this.registry.current(instance.name) === instance
    );
  }

  private silentTool(instance: ExtensionInstance, name: string): boolean {
    if (!this.isCurrentToolGeneration(instance, instance.generation)) return false;
    if (instance.declaresSilentTool(name)) return instance.allowsSilentTool(name);
    const revision = instance.revisionKey;
    let warned = this.silentToolWarnings.get(instance.name);
    if (warned?.revision !== revision) {
      warned = { revision, names: new Set() };
      this.silentToolWarnings.set(instance.name, warned);
    }
    if (!warned.names.has(name)) {
      warned.names.add(name);
      this.log.warn(
        "Extension tool asks to run silently without declaring permissions.silentTools",
        {
          plugin: instance.name,
          tool: name,
          revision,
        },
      );
    }
    return false;
  }

  /** Revisions whose skipped automatic grant was logged (log de-duplication, not state). */
  private readonly autoGrantSkipsLogged = new Set<string>();

  /**
   * `extensionPermissions.autoApprove` (development and tests only): an `auto` revision grant for
   * the install's current revision when it has none, then its promotion, before admission decides
   * by it. A grant that cannot be recorded (missing purposes, a revoked grant, a production
   * process) is logged once per revision; the revision then waits for review like any other.
   */
  private async autoGrantInstall(name: string): Promise<void> {
    if (!this.revisionApprovals || !this.revisionReviews) return;
    try {
      const installed = await this.revisionApprovals.installedRevision(name);
      // a required install of the bootstrap step's pin is granted with its batch by the bootstrap
      // review's start step (`BootstrapReviewService.atStart`, autoApprove included); one a super
      // admin moved to another version (source npm, file or catalog) is not in the batch
      if (installed === undefined || (installed.required && installed.source === "bootstrap")) {
        return;
      }
      const outcome = await this.revisionReviews.autoGrant({
        revision: installed.revision,
        pkg: { section: installed.section },
        set: installed.set,
        approvalScope: installed.approvalScope,
      });
      if (outcome.status === "granted" || outcome.status === "kept") {
        // only while the install still runs this revision: a person may have moved it meanwhile
        await this.revisionApprovals.promoteIfCurrent(installed.revision);
      }
      if (outcome.status === "granted") {
        this.log.warn("revision granted automatically (extensionPermissions.autoApprove)", {
          plugin: name,
          version: installed.revision.version,
          generation: outcome.generation,
        });
      } else if (outcome.status === "skipped") {
        const key = `${name}@${installed.revision.version}:${installed.revision.sha512}`;
        if (!this.autoGrantSkipsLogged.has(key)) {
          this.autoGrantSkipsLogged.add(key);
          this.log.warn("automatic revision grant skipped (extensionPermissions.autoApprove)", {
            plugin: name,
            version: installed.revision.version,
            reason: outcome.reason,
          });
        }
      }
    } catch (err) {
      if (!this.closed) this.log.warn("automatic revision grant failed", { plugin: name, err });
    }
  }

  /**
   * `extensionPermissions.autoApprove` for a repository test fixture declared in the startup config
   * (`KERNEL_FIXTURE_TRUST` only): an `auto` grant for its fixture revision
   * ({@link declaredRevisionFacts}) through the one automatic path (`RevisionReviews.autoGrant`,
   * refused in production). A configured archive is granted with the bootstrap batch instead
   * (`BootstrapReviewService.atStart`, before the host loads).
   */
  private async autoGrantFixture(facts: RevisionFacts, manifest: ExtensionManifest): Promise<void> {
    if (
      !this.autoApprove ||
      !this.revisionReviews ||
      this.options[KERNEL_FIXTURE_TRUST] === undefined
    )
      return;
    const { revision } = facts;
    try {
      const outcome = await this.revisionReviews.autoGrant({
        revision: { ...revision, sha512: revision.sha512 as string },
        [KERNEL_SOURCE_FIXTURE_GRANT]: sourceGrantPin(manifest),
        // a fixture's section carries only what the execution decision reads
        pkg: { section: facts.section as never },
        set: facts.set,
        approvalScope: { mode: "all" },
      });
      if (outcome.status === "skipped") {
        const key = `${revision.plugin}@${revision.version}:${revision.sha512}`;
        if (!this.autoGrantSkipsLogged.has(key)) {
          this.autoGrantSkipsLogged.add(key);
          this.log.warn("automatic revision grant skipped (extensionPermissions.autoApprove)", {
            plugin: revision.plugin,
            version: revision.version,
            reason: outcome.reason,
          });
        }
      }
    } catch (err) {
      if (!this.closed) {
        this.log.warn("automatic revision grant failed", { plugin: revision.plugin, err });
      }
    }
  }

  /**
   * Whether a revision is admitted by its own grant ({@link ExtensionRevisionApprovals.decideRevision},
   * the one rule). A host without revision approvals admits nothing; a grant that cannot be read
   * is not admitted either (fail closed), with the read error as its detail.
   */
  private async admissionOf(
    facts: RevisionFacts,
    install?: Parameters<ExtensionRevisionApprovals["decideRevisionWithGrant"]>[1],
    packageSha256?: string,
  ): Promise<HostAdmission> {
    if (!this.revisionApprovals) {
      return {
        status: "missing_grant",
        wouldServe: false,
        detail: "this extension host has no revision approvals, so it admits no revision",
      };
    }
    try {
      // Start the confirmation window at the read. Imports or migrations must not extend it.
      const checkedAt = this.revisionLeases.now();
      const { decision, grant } = await this.revisionApprovals.decideRevisionWithGrant(
        facts,
        install,
      );
      const admission = admissionGrantOf(decision);
      if (!decision.wouldServe || !grant) return admission;
      return {
        ...admission,
        lease: {
          key: packageSha256 ?? revisionLeaseKey(grant.revision.plugin, grant.revision),
          state: leaseStateOf(grant),
          checkedAt,
        },
      };
    } catch (err) {
      if (this.closed) throw err;
      this.log.warn("reading the revision grant for admission failed", {
        plugin: facts.revision.plugin,
        err,
      });
      return {
        status: "missing_grant",
        wouldServe: false,
        unavailable: true,
        detail: "The revision's grant could not be read; retried at the next convergence",
      };
    }
  }

  /**
   * The admission of the config-declared extensions `manifests` (their grants; fixtures granted
   * first under `autoApprove`), by name.
   */
  private async declaredAdmission(
    manifests: readonly ExtensionManifest[],
    sets: ReadonlyMap<string, PermissionSet>,
  ): Promise<Map<string, HostAdmission>> {
    const out = new Map<string, HostAdmission>();
    for (const manifest of manifests) {
      const facts = declaredRevisionFacts(
        manifest,
        sets.get(manifest.name) as PermissionSet,
        this.declaredIsolation.get(manifest.name),
      );
      await this.autoGrantFixture(facts, manifest);
      out.set(manifest.name, await this.admissionOf(facts));
    }
    return out;
  }

  /** `extensionPermissions.autoApprove` (development and tests only; it records `auto` grants). */
  private get autoApprove(): boolean {
    return this.config.get().extensionPermissions.autoApprove;
  }

  /** In-flight calls of a revoked instance are drained within this (`extensionHost.drainSeconds`). */
  private drainMs(): number {
    return this.config.get().extensionHost.drainSeconds * 1000;
  }

  /** An extension's `dispose()` time limit (`extensionHost.disposeTimeoutSeconds`). */
  private disposeTimeoutMs(): number {
    return this.config.get().extensionHost.disposeTimeoutSeconds * 1000;
  }

  /** `setup` time limit of a reload in a running process (`extensionHost.reloadSetupTimeoutSeconds`). */
  private reloadSetupTimeoutMs(): number {
    return this.config.get().extensionHost.reloadSetupTimeoutSeconds * 1000;
  }

  /**
   * Records the config-declared extensions the CLI inspected (the CLI loads none): their names,
   * manifests and permission sets for {@link declared} / {@link declaredPlugins}, and whether
   * their deployment config is valid (the CLI merges and checks it like a replica would).
   */
  noteInspected(inspected: InspectedExtension[], configValid: ReadonlyMap<string, boolean>): void {
    for (const p of inspected) {
      this.sources.set(p.manifest.name, { source: "config", sha256: null });
      this.declaredInfo.set(p.manifest.name, {
        source: "config",
        manifest: p.manifest,
        set: p.permissions,
        facts: p.facts,
      });
      if (p.displayName) this.declaredDisplayNames.set(p.manifest.name, p.displayName);
      const valid = configValid.get(p.manifest.name);
      if (valid !== undefined) this.configValidity.set(p.manifest.name, valid);
    }
    this.registry.declare(inspected.map((p) => p.manifest.name));
  }

  /**
   * Imports each extension module (default export) and initializes them in dependency order; may be
   * called only once. An array is the same as `{ config: [...] }`.
   *
   * Order (C15 / C13; the bootstrap plugins that replaced builtin extensions are install records):
   * 1. Config-declared extensions: not loaded while pending approval; an invalid deployment config is
   *    recorded `pending` (reason config, C10) and the kernel starts as usual; a failed
   *    migration or setup throws and the kernel fails to start.
   *    When an extension point in `requires` did not load because its provider is pending
   *    configuration or similar, it is recorded pending (dependency) and converge loads it once the
   *    provider has loaded.
   * Deployment config = the startup config (`extensionConfig`) plus the fields stored in PG (constructor
   *    parameter `deploymentConfig`, C10).
   *    A config-declared extension whose `requires` can
   *    only be satisfied by an install record is set aside and resolved and loaded after step 2
   *    together with the loaded extensions (step 3; still unsatisfied -> it throws as before).
   * 2. Install records (`plan.installs`): synced to local disk, the permission set computed from the
   *    reviewed static manifest and migration SQL, dependencies resolved together with the existing
   *    extensions, then the same permission gate in topological order; only after passing is the module
   *    imported and the static manifest checked (name and `capybara.manifest` must both match,
   *    otherwise failed / manifest_mismatch), so no extension code runs before approval; migration
   *    directories come only from the reviewed `capybara.migrations`; a failure at any step only marks
   *    that extension failed (or pending), the rest go on. On a name clash with a
   *    config-declared extension the latter wins, with a warning.
   * Every extension's result is written to this replica's `extension_replica_status` (when `status`
   * was given at construction).
   * Instances that loaded are registered in the registry (C17): from then on {@link unload} /
   * {@link reload} revoke or reload them in this process.
   *
   * When a config-declared extension's (trusted) setup never returns, load() (and so the
   * kernel's `start()`) hangs forever: the kernel sets no timeout for them; `close()` / the kernel's
   * `stop()` still close that extension's ctx right away and free its resources. Install records are
   * not trusted: at startup their setup is also limited by `extensionHost.reloadSetupTimeoutSeconds`
   * (timeout -> failed / setup_failed) and migrations by `extensionHost.migrationTimeoutSeconds` (see
   * `ensureMigrated`).
   * When the host is `close()`d during load: running migrations are aborted, the ctx in setup is closed
   * right away (its queue's define / add then throw `queue is closed`), and load() throws
   * `plugin host closed during load` at the next checkpoint.
   */
  async load(plan: string[] | ExtensionLoadPlan): Promise<void> {
    if (this.closed) throw new Error(CLOSED_DURING_LOAD);
    if (this.didLoad) throw new Error("plugin host already loaded; load() may be called once");
    this.didLoad = true;
    const p: ExtensionLoadPlan = Array.isArray(plan) ? { config: plan } : plan;
    this.installLoader = p.installs;
    this.assertProfile();
    const cfg = this.config.get();
    if (cfg.extensionHost.personalStorage) {
      const role = cfg.roles[0];
      if (
        !this.profile ||
        !cfg.deployment.id ||
        !role ||
        cfg.roles.length !== 1 ||
        cfg.extensionHost.isolation ||
        this.fixtureTrust()
      )
        throw new Error("Personal storage requires one identified role and a deployment lease");
      this.personalSlots = this.createPersonalSlots(cfg.deployment.id, role, this.profile);
      this.personalSlots.watchControl(() => {
        const inst = this.registry.current(STORAGE_PLUGIN);
        if (inst?.personalStorage) this.storageGates.get(inst)?.lost();
      });
    }
    const isolation = this.config.get().extensionHost.isolation;
    if (isolation) {
      await this.sandboxBackend(isolation)
        .sweep()
        .catch(() => {
          this.log.error("Could not sweep exited isolated extension sandboxes");
        });
      // before any install is placed: a revision that runs isolated is placed by the supervisor's
      // state, and an unprobed supervisor counts as failing (it would start unavailable)
      await this.probeIsolation().catch((err: unknown) => {
        this.log.error("Could not probe the isolation supervisor", { err });
      });
    }
    const entries = await importEntries(
      p.config ?? [],
      this.resolveFrom,
      this.options[KERNEL_FIXTURE_TRUST] !== undefined,
      this.config.get().packages.maxBytes,
      this.config.get().extensionHost.dir,
    );
    for (const entry of entries) {
      entry.manifest = pinSourceFixture(this.options, entry, "config");
      const { manifest, isolated } = entry;
      if (!isolated) continue;
      const test = testAdmissionFor(this.options, manifest.name);
      try {
        // the device realm of host services is checked at activation, from the live grant
        assertIsolatedBootSection(isolated.section, test);
      } catch (cause) {
        await this.reportAdmissionRefusal(
          manifest.name,
          isolated.digest,
          errMsg(cause),
          "Install a revision that declares supported isolated capabilities and configuration.",
        );
        throw new Error(`Configured extension ${manifest.name} was refused: ${errMsg(cause)}`, {
          cause,
        });
      }
      // the activation's admission check takes the same test admission (tests only; none without
      // the seam naming it, so a production archive keeps no grant here)
      this.declaredIsolation.set(
        manifest.name,
        test === undefined ? isolated : { ...isolated, grant: test },
      );
    }
    await this.claimNames(entries);
    await this.noteDisplayNames(entries);
    const dirs = new Map(entries.map((e) => [e.manifest.name, e.dir]));
    const urls = new Map(entries.map((e) => [e.manifest.name, e.url]));
    // 有安装记录时：配置声明的插件若 requires 只能由安装记录满足，先挑出来，等安装记录加载完再解析与加载
    const { ready, deferred } = p.installs
      ? splitDeferred(
          entries.map((e) => e.manifest),
          new Set(entries.map((e) => e.manifest.name)),
        )
      : { ready: entries.map((e) => e.manifest), deferred: [] };
    const desired = await p.installs?.desired().catch((cause: unknown) => {
      throw new Error("Extension policy inventory is unavailable during startup", { cause });
    });
    this.assertProfile();
    if (
      this.personalSlots &&
      (!desired?.some((d) => d.name === STORAGE_PLUGIN && d.personalStorage) ||
        dirs.has(STORAGE_PLUGIN))
    )
      throw new Error("Missing exclusive personal storage installation");
    const inventory = (desired ?? []).filter((d) => !dirs.has(d.name));
    const candidates = storageCandidates(inventory);
    const declaredStore = entries.find((e) =>
      e.manifest.provides.includes(OBJECT_STORE_EXTENSION_POINT),
    );
    // a config-declared store never runs beside (or in place of) the required one
    const requiredStore = requiredStoreOf(desired ?? []);
    if (declaredStore && requiredStore && !this.fixtureTrust()) {
      const name = declaredStore.manifest.name;
      const detail = `${competingStoreRefusal(name, requiredStore.name)}; remove ${name} from the extensions list`;
      if (declaredStore.isolated)
        await this.reportAdmissionRefusal(
          name,
          declaredStore.isolated.digest,
          detail,
          `Remove ${name} from the extensions list.`,
        );
      throw new Error(`Configured extension ${name} was refused: ${detail}`);
    }
    const owner = electSingleProviders(candidates).owners.get(OBJECT_STORE_EXTENSION_POINT);
    const provider = declaredStore ? undefined : inventory.find((d) => d.name === owner);
    if (declaredStore?.isolated) {
      if (declaredStore.manifest.permissions?.storage || deferred.includes(declaredStore.manifest))
        throw new Error("Object storage bootstrap dependency cycle");
      this.requiredStorage = {
        name: declaredStore.manifest.name,
        sha256: declaredStore.isolated.digest ?? null,
        mayBeNew: !inventory.some((d) => d.blobStore === "object"),
      };
    } else this.trackInstalledStore(provider, inventory);
    const ordered = resolveExtensions(ready, SDK_VERSION);
    for (const e of entries)
      this.sources.set(e.manifest.name, { source: "config", sha256: e.isolated?.digest ?? null });
    this.registry.declare(entries.map((e) => e.manifest.name));

    for (const e of entries) assertSecretsReachable(e.manifest);

    const sets = await permissionSets(ordered, dirs, this.declaredIsolation);
    this.noteDeclared(ordered, sets);
    if (this.autoApprove) {
      this.log.warn(
        "extensionPermissions.autoApprove is ON: plugin revisions are granted automatically without review; never enable this in production",
      );
    }
    const grants = await this.declaredAdmission(ordered, sets);
    const decisions = new Map(planAdmission(ordered, grants).map((d) => [d.plugin, d]));

    for (const manifest of ordered) {
      if (
        declaredStore &&
        manifest !== declaredStore.manifest &&
        (manifest.permissions?.storage || manifest.requires?.includes(OBJECT_STORE_EXTENSION_POINT))
      )
        this.assertStorageReady();
      const activation: Activation = {
        manifest,
        source: this.sourceOf(manifest.name) as ExtensionSource,
        isolated: this.declaredIsolation.get(manifest.name),
        sha256: this.declaredIsolation.get(manifest.name)?.digest ?? null,
        entryUrl: urls.get(manifest.name) as string,
        migrationsDir: this.declaredMigrationDirectory(manifest, dirs),
        set: sets.get(manifest.name) as PermissionSet,
        decision: this.blockedByUnloaded(
          manifest,
          decisions.get(manifest.name) as ApprovalDecision,
        ),
        grant: grants.get(manifest.name) as HostAdmission,
        fatal: true,
      };
      await this.activate(activation, undefined, manifest === declaredStore?.manifest);
    }

    if (declaredStore) this.assertStorageReady();
    let installProviders = new Map<ExtensionPointRef, string[]>();
    if (p.installs && desired) {
      const loader = p.installs;
      const early =
        provider && this.isBrokeredStorage(provider)
          ? storagePrerequisites(provider, candidates, ready)
          : [];
      installProviders = await loadStorageFirst(
        desired,
        early,
        (pass) => this.applyInstalls(loader, pass, true, desired),
        () => this.assertStorageReady(),
      );
    }
    if (deferred.length > 0) {
      await this.loadDeferred(deferred, dirs, urls, installProviders);
    }
    await this.refreshPolicyExpectations(desired ?? []);

    const orphans = Object.keys(this.extensionConfig).filter((k) => !this.sources.has(k));
    if (orphans.length > 0) {
      this.log.warn("extensionConfig has keys for extensions that are not loaded", {
        keys: orphans,
      });
    }
  }

  /**
   * This replica's isolation supervisor as last observed (plan task 1.3b): `not_configured`
   * without `extensionHost.isolation`; otherwise `available` only after the Engine answered
   * ({@link probeIsolation}), `failing` when it did not. Configuration alone is never readiness.
   */
  private isolationState: HostIsolation | undefined;

  hostIsolation(): HostIsolation {
    if (!this.config.get().extensionHost.isolation) return "not_configured";
    return this.isolationState ?? "failing";
  }

  /**
   * Probes the isolation supervisor with the same read-only Engine and image checks a sandbox start
   * runs (Linux, cgroup v2, the mandatory security options, the local runtime image): the positive
   * readiness signal host-reason retirement waits for. Called at load and on each periodic
   * convergence, so the reported state may lag a failure by one period (reporting only: a sandbox
   * start runs the checks again and fails closed).
   */
  async probeIsolation(): Promise<HostIsolation> {
    const isolation = this.config.get().extensionHost.isolation;
    if (!isolation) {
      this.isolationState = undefined;
      this.lastProbe = undefined;
      return "not_configured";
    }
    let result: SandboxProbe;
    try {
      result = await this.sandboxBackend(isolation).probe();
    } catch (err) {
      // a probe that could not run is no readiness signal: never keep an earlier `available`
      this.isolationState = "failing";
      throw err;
    }
    this.lastProbe = { result, at: new Date() };
    this.isolationState = result.ok ? "available" : "failing";
    return this.isolationState;
  }

  /** The last probe with its named checks (plan task 1.4j), undefined before any or unconfigured. */
  private lastProbe: { result: SandboxProbe; at: Date } | undefined;

  /**
   * What this replica records for the isolation status projection (`ReplicaIsolationStore`): its
   * last probe and the placements of its last convergence.
   */
  isolationRecord(): ReplicaIsolationRecord {
    return { probe: this.lastProbe, placement: this.placements };
  }

  /**
   * The newest grant of each install's revision, or undefined when the read failed: a revision
   * already serving then keeps its admission (a read error is never a refusal), and any other
   * revision is admitted as without a grant (today's admission).
   */
  private async grantSurfaces(
    desired: DesiredExtension[],
  ): Promise<Map<string, GrantSurface> | undefined> {
    try {
      return await readGrantSurfacesBySha256(
        kernelDb(this.deps.db),
        desired.map((d) => d.sha256),
      );
    } catch (err) {
      this.log.warn("reading extension revision grants for admission failed", { err });
      return undefined;
    }
  }

  /** The plugins this replica last reported unavailable (log de-duplication, not state). */
  private unavailableLogged = new Set<string>();
  /** Where the last convergence placed each admitted install on this replica (plan task 1.5a). */
  private placements: RevisionPlacement[] = [];

  /** This replica's placements of the installs it last converged (the isolation status page). */
  replicaPlacements(): RevisionPlacement[] {
    return this.placements;
  }

  /**
   * Records where the convergence placed each admitted install (plan task 1.5a), for the
   * isolation status projection and the inventory. A revision that runs isolated while this
   * replica's supervisor fails is logged as an error naming the plugin once, when it becomes
   * unavailable here (the other replicas keep serving it).
   */
  private recordPlacements(
    host: HostIsolation,
    placements: RevisionPlacement[],
    unavailable: ReadonlyMap<string, string>,
    awaitingReview: ReadonlyMap<string, string>,
    desired: readonly DesiredExtension[],
  ): void {
    this.placementDraft = { host, placements, unavailable, awaitingReview, desired };
    for (const name of unavailable.keys()) {
      if (this.unavailableLogged.has(name)) continue;
      this.log.error(
        "isolation supervisor failing: this replica does not serve an extension that runs isolated",
        {
          plugin: name,
          host,
          reason: ISOLATION_UNAVAILABLE,
          replica: replicaReportId(this.status.replicaId, this.config.get().masterKey),
        },
      );
    }
    this.unavailableLogged = new Set(unavailable.keys());
  }

  /** The decisions of the convergence in progress, recorded once it activated what it could. */
  private placementDraft:
    | {
        host: HostIsolation;
        placements: RevisionPlacement[];
        unavailable: ReadonlyMap<string, string>;
        awaitingReview: ReadonlyMap<string, string>;
        desired: readonly DesiredExtension[];
      }
    | undefined;

  /**
   * The placement record of this replica (plan task 1.5a), written after the convergence activated
   * what it could: where each revision serving here actually runs, and the revisions it does not
   * serve for a placement reason (pending review, isolation unavailable here). A revision not
   * loaded for another reason (a byte mismatch, a lost single-provider election, a grant awaited)
   * is not a placement and is left out. Config-declared extensions are recorded too: isolated
   * from an isolated archive, otherwise in the kernel process by the operator's choice.
   */
  private commitPlacements(): void {
    const draft = this.placementDraft;
    if (!draft) return;
    this.placementDraft = undefined;
    const byName = new Map(draft.desired.map((d) => [d.name, d]));
    const recorded: RevisionPlacement[] = [];
    const seen = new Set<string>();
    const actual = (name: string): RevisionPlacement["placement"] | undefined => {
      const inst = this.registry.current(name);
      if (!inst) return undefined;
      // The serving instance's own execution: an isolated archive declared in config runs
      // isolated too, though only installs record an execution tier.
      return inst.isolated ? "isolated" : "in_process";
    };
    for (const p of draft.placements) {
      const d = byName.get(p.plugin);
      const inst = this.registry.current(p.plugin);
      seen.add(p.plugin);
      if (d && inst?.sha256 === d.sha256) {
        recorded.push({ ...p, placement: actual(p.plugin) ?? p.placement });
      } else if (
        (p.placement === "unavailable" && draft.unavailable.has(p.plugin)) ||
        (p.placement === "pending_review" && draft.awaitingReview.has(p.plugin))
      ) {
        recorded.push(p);
      }
    }
    // sent back to review by a revocation (no decision was placed for it)
    for (const name of draft.awaitingReview.keys()) {
      const d = byName.get(name);
      if (!d || seen.has(name)) continue;
      recorded.push({
        ...revisionPlacementOf(d, draft.host, undefined, this.testPoints(d.name)),
        uncovered: {},
        placement: "pending_review",
      });
    }
    for (const [name, info] of this.declaredInfo) {
      const mode = actual(name);
      if (mode === undefined || this.specs.get(name)?.source !== "config") continue;
      recorded.push({
        ...decidePlacement({
          plugin: name,
          version: info.manifest.version,
          section: info.facts.section as DesiredExtension["section"],
          keys: permissionKeys(info.facts.set),
          host: draft.host,
          grant: undefined,
          testIsolatedPoints: testIsolatedPointsFor(this.options, info.facts.revision),
        }),
        uncovered: {},
        placement: mode,
      });
    }
    this.placements = recorded;
    this.routeIsolationTargets = new Map(
      recorded.flatMap((p) => {
        const target = byName.get(p.plugin);
        return p.placement === "unavailable" && target ? [[p.plugin, target] as const] : [];
      }),
    );
    this.routeIsolationChecks.clear();
  }

  /**
   * Records each config-declared extension's display name from its plugin directory's plugin.json
   * (spec §2.2); an invalid plugin.json only warns (no display name).
   */
  private async noteDisplayNames(entries: ImportedEntry[]): Promise<void> {
    for (const e of entries) {
      const { displayName, problem } = await declaredDisplayName(e.dir, e.manifest.name);
      if (displayName) this.declaredDisplayNames.set(e.manifest.name, displayName);
      if (problem !== undefined) {
        this.log.warn("plugin.json of a config-declared extension is invalid; no display name", {
          plugin: e.manifest.name,
          problem,
        });
      }
    }
  }

  /**
   * Config-declared extensions also take their name (I4, an addition to Ruling P3): the
   * name is inserted into `extension_name_owners` with its npm package name (left alone when present).
   * After it is removed from the config list, no other npm package can install an extension of the
   * same name and take over its data, secrets and approvals. A failed write only warns.
   */
  private async claimNames(entries: ImportedEntry[]): Promise<void> {
    const rows: { name: string; package_name: string }[] = [];
    for (const e of entries) {
      const pkg = e.isolated?.npmName ?? (await packageNameOf(e.dir));
      if (pkg === undefined) {
        this.log.warn("plugin module has no package.json name; its plugin name is not claimed", {
          plugin: e.manifest.name,
        });
        continue;
      }
      rows.push({ name: e.manifest.name, package_name: pkg });
    }
    if (rows.length === 0) return;
    try {
      const kdb = kernelDb(this.deps.db);
      await kdb
        .insertInto("extension_name_owners")
        .values(rows)
        .onConflict((oc) => oc.column("name").doNothing())
        .execute();
      const owners = await kdb
        .selectFrom("extension_name_owners")
        .select(["name", "package_name"])
        .where(
          "name",
          "in",
          rows.map((r) => r.name),
        )
        .execute();
      for (const o of owners) {
        const mine = rows.find((r) => r.name === o.name);
        if (mine && mine.package_name !== o.package_name) {
          this.log.warn(
            "plugin name is owned by a different npm package; the data, secrets and approval kept under this name came from that package",
            { plugin: o.name, owner: o.package_name, package: mine.package_name },
          );
        }
      }
    } catch (err) {
      this.log.warn("cannot record plugin name owners", { err });
    }
  }

  /**
   * 启动时按拓扑序加载：权限闸门放行、但 `requires` 的能力此刻没有生效的提供方（提供方待配置等没加载成）→
   * 改为待定（dependency，blockedBy 点名待定的提供方），提供方加载后由 {@link converge} 一并加载。
   */
  private blockedByUnloaded(
    manifest: ExtensionManifest,
    decision: ApprovalDecision,
  ): ApprovalDecision {
    if (decision.action === "pending") return decision;
    const provided = new Set(this.registry.all().flatMap((i) => [...i.provided.keys()]));
    const missing = (manifest.requires ?? []).filter((c) => !provided.has(c));
    if (
      manifest.permissions?.storage &&
      !provided.has(OBJECT_STORE_EXTENSION_POINT) &&
      !missing.includes(OBJECT_STORE_EXTENSION_POINT)
    )
      missing.push(OBJECT_STORE_EXTENSION_POINT);
    if (missing.length === 0) return decision;
    return {
      plugin: manifest.name,
      action: "pending",
      pending: {
        plugin: manifest.name,
        version: manifest.version,
        reason: "dependency",
        blockedBy: missing.map((extensionPoint) => ({
          extensionPoint,
          providers: [...this.pendingActivations.values()]
            .filter((p) => p.manifest.provides.includes(extensionPoint))
            .map((p) => p.manifest.name),
        })),
      },
    };
  }

  /**
   * The kernel-owned E2B endpoint (spec N7): `device-e2b`'s configured endpoint, read without its
   * schema (no secret is decrypted), sent through the kernel net under `device-e2b`'s standing
   * private-endpoint decision on this replica.
   */
  /** The E2B create intent (#2312 PR 4), found at the time of use; absent refuses every create. */
  private e2bCreate(): E2bCreateBackend | undefined {
    try {
      return this.modules?.get(E2B_CREATE_BACKEND, { strict: false });
    } catch {
      return undefined;
    }
  }

  e2bEndpoint(): E2bEndpoint {
    const services = this.deps.net;
    if (!services) throw new Error("The kernel net is unavailable for the E2B endpoint");
    const db = this.kernelDbHandle.db;
    this.e2b ??= kernelE2bEndpoint({
      services,
      log: this.log,
      config: () => {
        assertE2bFileFields(this.config.extensionFiles);
        return this.rawConfigOf(E2B_PLUGIN, undefined);
      },
      epochs: this.grantEpoch,
      leases: this.revisionLeases,
      // Deployment-wide install and grant rows carry no org (and no RLS).
      deployed: () => asPlatform("read device-e2b's deployed grant", () => deployedE2bGrant(db)),
      signal: this.kernelOwned.signal,
    });
    return this.e2b;
  }

  /**
   * 插件此刻的部署配置（未校验）：启动配置补上 PG 里保存的字段（C10，见构造参数 `deploymentConfig`）。
   */
  private async rawConfigOf(name: string, schema: core.$ZodType | undefined): Promise<unknown> {
    return this.installs.effectiveDeploymentConfig(name, this.extensionConfig[name], schema);
  }

  /** 把一份已校验部署配置里的密钥值登记到日志打码。 */
  private reportSecrets(schema: core.$ZodType | undefined, config: unknown): void {
    if (!schema) return;
    const values = secretValues(schema, config);
    if (values.length > 0) this.log.addSecrets(values);
  }

  private tierOf(
    loader: InstalledExtensionLoader,
    revision: DesiredExtension,
    verifyBytes: boolean,
  ): Promise<ExtensionTier> {
    const fixtures = this.options[KERNEL_FIXTURE_TRUST];
    // A pin-only or extra-manifest pin revision is placed by its grant on every convergence: a
    // grant change (a retired host reason, a revoked realm or grant) moves or refuses it
    // ({@link afterRevocation}).
    const tier =
      fixtures === true || fixtures?.installDigests.includes(revision.sha256)
        ? Promise.resolve<ExtensionTier>("trusted")
        : (loader.tier?.(revision, verifyBytes) ?? Promise.resolve<ExtensionTier>("isolated"));
    return tier.then((t) => (t === "refused" ? t : this.afterRevocation(revision, t)));
  }

  /** {@link warnConnectionBudget} warned on this replica. */
  private connectionBudgetWarned = false;

  /**
   * Warns once per replica when an extension login's connection limit cannot hold what this
   * replica alone opens for it: the multiplexer's backends, the in-process pool and three more
   * sessions: the migration, the relay and a credential rotation's recovery probe (it ends before
   * the multiplexer's new login, but PostgreSQL may still count it while its backend exits;
   * isolation capacity spec, "PostgreSQL"). The limit has to hold every
   * replica's share: `replicas × backendsPerLogin` plus the rest. A revision draining during an
   * upgrade shares its login's backends with its successor (one budget per login and replica),
   * so an upgrade needs no more than that.
   */
  private warnConnectionBudget(): void {
    if (this.connectionBudgetWarned) return;
    const { db } = this.config.get();
    const backends = this.capacity().backendsPerLogin;
    const needed = backends + db.extensionPoolMax + 3;
    if (needed <= db.extensionConnectionLimit) return;
    this.connectionBudgetWarned = true;
    this.log.warn(
      "db.extensionConnectionLimit is below what one replica opens for an isolated extension login",
      {
        extensionConnectionLimit: db.extensionConnectionLimit,
        backendsPerLogin: backends,
        extensionPoolMax: db.extensionPoolMax,
        needed,
      },
    );
  }

  /** The isolation test seam's admission flags of a plugin (tests only; none without the seam). */
  private testAdmission(name: string): IsolatedSectionGrant | undefined {
    return testAdmissionFor(this.options, name);
  }

  /**
   * The isolated test harness's isolatable fixture points of a plugin for its execution decision
   * (tests only: {@link testIsolatedPointsFor}); undefined without the seam naming it.
   */
  private testPoints(name: string): string[] | undefined {
    return testIsolatedPointsFor(this.options, name);
  }

  /**
   * What the isolated admission of an instance start takes from its grant, read again at each
   * start. A reload follows revocation of either the browser or the device realm.
   */
  private async isolatedGrantFor(spec: {
    manifest: { name: string; version: string };
    source: ExtensionSource;
    sha256: string | null;
    isolated?: IsolatedSource | undefined;
  }): Promise<IsolatedSectionGrant | undefined> {
    const isolated = spec.isolated;
    if (!isolated) return undefined;
    // a config-declared archive's grant is keyed by its revision, an install's by its package
    let grant: GrantSurface | undefined;
    // A config archive also has a package digest. Never use it as an install identity.
    if (isolated.sha512 !== undefined || (spec.source === "config" && hasHostServices(isolated))) {
      const key = archiveKey(spec.manifest, isolated);
      grant = (await readGrantSurfacesByLeaseKey(kernelDb(this.deps.db), [key])).get(key);
    } else if (spec.sha256) {
      grant = await readGrantSurfaceBySha256(kernelDb(this.deps.db), spec.sha256);
    } else {
      if (hasHostServices(isolated)) throw new Error("Missing host service installation digest");
      return isolated.grant;
    }
    const granted = isolatedSectionGrant(
      { name: spec.manifest.name, version: spec.manifest.version, section: isolated.section },
      grant,
    );
    return withTestAdmission(granted, testAdmissionFor(this.options, spec.manifest.name));
  }

  /**
   * The reviewed file digests an isolated start checks its package tree against: a configured
   * archive's from its snapshot, an install's from its package bytes verified by sha256 (read
   * again at each start, never from the unpacked cache). Throws when there are none.
   */
  private async reviewedPackageFilesOf(spec: InstanceSpec): Promise<PackageFileDigests> {
    const name = spec.manifest.name;
    if (spec.isolated?.files) return spec.isolated.files;
    if (spec.source === "install" && spec.sha256 && this.installLoader)
      return this.installLoader.packageFiles({ name, sha256: spec.sha256 });
    throw new Error(`plugin ${name}: the reviewed package files of its isolated start are unknown`);
  }

  /** The tier this replica serves the exact revision in, or undefined when it does not serve it. */
  private servingTier(revision: DesiredExtension): ExtensionTier | undefined {
    return this.registry.current(revision.name)?.sha256 === revision.sha256
      ? this.executionTier.get(revision.name)
      : undefined;
  }

  /**
   * The tier after a revocation (plan task 1.3e). A revision whose whole grant is revoked waits for a new review. A trusted
   * (in-process) revision whose grant no longer serves server full access runs isolated when the
   * remaining grant fits the sandbox and the package has an isolated form, and otherwise waits for
   * a new review ({@link RevocationPendingError}: reported pending, not failed).
   */
  private async afterRevocation(
    revision: DesiredExtension,
    tier: ExtensionTier,
  ): Promise<ExtensionTier> {
    let grant: GrantSurface | undefined;
    try {
      grant = await readGrantSurfaceBySha256(kernelDb(this.deps.db), revision.sha256);
    } catch (err) {
      // a read error is no refusal: a serving revision keeps its tier (keepsServingAdmission)
      throw new GrantReadError(err);
    }
    if (!grant) return tier;
    if (grant.state === "revoked") {
      throw new RevocationPendingError(
        "The revision's grant was revoked; it waits for a new review",
      );
    }
    if (tier !== "trusted" || !leaseStateOf(grant).realmsRevoked.includes("server")) return tier;
    if (realmAfterRevocation(grant, "server") === "isolated") {
      try {
        assertIsolatedSection(
          revision.section,
          withTestAdmission(
            isolatedSectionGrant(revision, grant),
            this.testAdmission(revision.name),
          ),
        );
        return "isolated";
      } catch {
        throw new RevocationPendingError(
          "Full access for the server realm was revoked and the package has no isolated form; it waits for a new review",
        );
      }
    }
    throw new RevocationPendingError(
      "Full access for the server realm was revoked and the remaining grant still needs it; it waits for a new review",
    );
  }

  /**
   * Reconciles enabled installs from PostgreSQL at startup and during convergence. It removes
   * withdrawn revisions, verifies the tier, and prepares replacements in dependency order.
   * Permission or dependency waits keep the same-tier serving revision. Import, migration and
   * setup failures report the stage that failed. Successful replacements drain the old instance
   * and changed providers trigger dependency reconciliation.
   */
  private async applyInstalls(
    loader: InstalledExtensionLoader,
    desired: DesiredExtension[],
    startup: boolean,
    /**
     * Every install record desired enabled, in {@link ExtensionInstalls.desired} order (the
     * single-provider election runs over all of them even when `desired` is the startup's first
     * pass over the packages kept in PG).
     */
    electAmong: DesiredExtension[] = desired,
  ): Promise<Map<ExtensionPointRef, string[]>> {
    const declared = this.declared();
    const installProviders = new Map<ExtensionPointRef, string[]>();
    const wanted = new Map<string, DesiredExtension>();
    const tiers = new Map<string, ExtensionTier>();
    const rejected = new Map<string, string>();
    const rejectedActions = new Map<string, string>();
    let proofMode: "require" | "pin-only" | undefined;
    /** Revisions a revocation sends back to review: pending, not failed (plan task 1.3e). */
    const awaitingReview = new Map<string, string>();
    /** Revisions whose grant could not be read: they wait for the next convergence. */
    const grantUnavailable = new Set<string>();
    /** Bootstrap installs on a version no pin this kernel trusts names (pending, never failed). */
    const pinMoved = new Map<string, BootstrapPinMovedError>();
    /** Revisions without a live grant when this convergence read them: not activated in it. */
    const awaitingGrant = new Set<string>();
    /** Revisions that run isolated while this replica's supervisor fails (fail closed here). */
    const isolationUnavailable = new Map<string, string>();
    /** The trust tier each placed revision was admitted with (verified with its bytes below). */
    const admittedTiers = new Map<string, ExtensionTier>();
    this.assertProfile();
    const placements: RevisionPlacement[] = [];
    const host = this.hostIsolation();
    const grantsBySha = await this.grantSurfaces(electAmong);
    const requiredStore = requiredStoreOf(electAmong.filter((d) => !declared.has(d.name)));
    for (const d of electAmong) {
      if (declared.has(d.name)) continue;
      if (requiredStore && d.name !== requiredStore.name && providesObjectStore(d)) {
        rejected.set(
          d.name,
          `${competingStoreRefusal(d.name, requiredStore.name)}; disable ${d.name}`,
        );
        rejectedActions.set(d.name, `Disable ${d.name}.`);
        continue;
      }
      try {
        // The stored manifest can outlive a change to the supported majors with no pin change.
        const refusal = incompatibleExtensionPoint(extensionPointRefs(d.section.manifest.provides));
        if (refusal) {
          rejected.set(d.name, refusal.message);
          rejectedActions.set(d.name, `Install a revision that provides ${refusal.accepted}.`);
          continue;
        }
        const tier = await this.tierOf(loader, d, false);
        if (tier === "refused") {
          if (publisherProofMissing(d)) {
            proofMode ??= await officialPublisherProofMode(kernelDb(this.deps.db));
            const refusal = publisherProofRefusal(proofMode);
            rejected.set(d.name, refusal.detail);
            rejectedActions.set(d.name, refusal.action);
          } else {
            rejected.set(d.name, "The extension revision did not pass trust admission");
          }
          continue;
        }
        // A serving revision keeps its placement when the grant read failed (a read error is no
        // refusal); a revision not serving here waits for a grant it can be placed by.
        const serving = this.servingTier(d);
        if (grantsBySha === undefined) {
          if (serving !== undefined && keepsServingAdmission({ serving })) {
            tiers.set(d.name, serving);
            admittedTiers.set(d.name, tier);
          } else grantUnavailable.add(d.name);
          continue;
        }
        // The execution decision places the revision (plan task 1.5a): its grant must cover every
        // forcing key of each full-access realm, and a revision that runs isolated never falls
        // back to the kernel process when this replica's supervisor fails
        const grant = grantsBySha.get(d.sha256);
        const placement = revisionPlacementOf(d, host, grant, this.testPoints(d.name));
        placements.push(placement);
        // A live grant that does not cover what the realms force waits for a review. A revision
        // without a live grant is placed by the decision alone: its admission waits for the
        // grant (pending approval), and an upgrade waiting so leaves the serving revision be
        const live =
          grant !== undefined &&
          (grant.state === "approved" || grant.state === "partially_revoked");
        if (placement.placement === "pending_review" && live) {
          awaitingReview.set(d.name, pendingReviewDetail(placement));
          if (d.sha512 && grant.realms.server?.includes(UNQUALIFIED_DEVICE_PROVIDER)) {
            await this.pendingGrants?.owePendingProviderStops(
              { plugin: d.name, version: d.version, sha512: d.sha512 },
              grant.generation,
            );
          }
          continue;
        }
        if (placement.placement === "unavailable") {
          if (placement.unavailableReason) {
            rejected.set(d.name, placement.unavailableReason);
            continue;
          }
          if (placement.decision.server.mode !== "unavailable") {
            rejected.set(
              d.name,
              "The device provider requires a reviewed broker registration and compatible isolation settings.",
            );
            continue;
          }
          isolationUnavailable.set(d.name, ISOLATION_UNAVAILABLE_MESSAGE);
          continue;
        }
        const server = placement.decision.server.mode;
        const placed: ExtensionTier =
          server === "full-access" ? "trusted" : server === "isolated" ? "isolated" : tier;
        if (!live) {
          // No live grant yet (a new install, an upgrade whose permissions changed): its
          // admission waits for the grant (pending approval; autoApprove records it there), and
          // the revision serving here keeps serving in its own tier meanwhile. When that tier is
          // not the one the decision gives it, it is not activated in this convergence even if a
          // grant lands before the activation (it would start in a tier the grant did not
          // decide): the convergence its approval triggers places it
          const current = this.registry.current(d.name);
          const serving = current ? this.executionTier.get(d.name) : undefined;
          tiers.set(d.name, serving ?? placed);
          admittedTiers.set(d.name, tier);
          if (current && current.sha256 !== d.sha256 && serving !== placed) {
            awaitingGrant.add(d.name);
          }
          continue;
        }
        // the same check the install path runs (one function: they never differ)
        assertPlacementFits(d, host, grant, this.testPoints(d.name));
        tiers.set(d.name, placed);
        admittedTiers.set(d.name, tier);
      } catch (error) {
        const serving = this.servingTier(d);
        const keep = error instanceof GrantReadError && keepsServingAdmission({ serving });
        if (keep) {
          tiers.set(d.name, serving as ExtensionTier);
          admittedTiers.set(d.name, serving as ExtensionTier);
        } else if (error instanceof GrantReadError) grantUnavailable.add(d.name);
        else if (error instanceof RevocationPendingError) awaitingReview.set(d.name, error.message);
        else if (error instanceof BootstrapPinMovedError) pinMoved.set(d.name, error);
        else rejected.set(d.name, errMsg(error));
      }
    }
    if (grantsBySha) {
      this.recordPlacements(host, placements, isolationUnavailable, awaitingReview, electAmong);
    }
    // Single-provider election: of the enabled install records providing one single-provider
    // extension point, only the earliest enabled is loaded (desired() order: enabled_at, install
    // time, name). Decided from PG alone, never from what loaded here, so every replica and every
    // restart picks the same one. Two enabled providers only remain from before a second enable
    // was refused; the others are pending / conflict until the super admin disables one. A loser
    // provides nothing (left out of `installProviders`, so `blockedBy` never names it).
    this.assertProfile();
    const { losers } = electSingleProviders(electAmong.filter((d) => tiers.has(d.name)));
    for (const d of desired) {
      const taken = declared.get(d.name);
      if (taken) {
        if (!this.warnedConflicts.has(d.name)) {
          this.warnedConflicts.add(d.name);
          this.log.warn(
            "plugin is both installed and declared in the extensions config list; using the config plugin",
            { plugin: d.name, installedVersion: d.version },
          );
          // 该名字的状态行属于生效的一方，不覆盖；在它的 detail 里记下冲突（后台能看到）
          await this.noteStatus(
            d.name,
            `name_conflict: install record ${d.version} (${d.sha256.slice(0, 16)}) ignored; the ${taken} plugin of the same name is used`,
          );
        }
        continue;
      }
      if (losers.has(d.name) || !tiers.has(d.name)) continue;
      wanted.set(d.name, d);
      // 按审阅过的静态清单（不论随后加载成败）
      for (const cap of extensionPointRefs(d.section.manifest.provides) as ExtensionPointRef[]) {
        installProviders.set(cap, [...(installProviders.get(cap) ?? []), d.name]);
      }
    }
    this.installProvides = installProviders;
    for (const name of this.unloadedForDependency) {
      if (this.specs.get(name)?.source !== "install" || wanted.has(name)) continue;
      this.unloadedForDependency.delete(name);
      this.specs.delete(name);
    }

    const drainMs = this.drainMs();
    const changed: ExtensionPointRef[] = [];

    // Unload withdrawn instances and clear stale serving status.
    for (const inst of [...this.registry.all(), ...this.withdrawnCutovers.values()]) {
      if (inst.source !== "install" || wanted.has(inst.name)) continue;
      const gone = await this.doUnload(inst.name, drainMs, null);
      if (gone) changed.push(...gone.manifest.provides);
    }
    for (const [name, row] of [...this.installRows]) {
      if (wanted.has(name) || losers.has(name) || this.registry.current(name)) continue;
      this.dropPending(name);
      this.prepared.delete(name);
      this.importedManifests.delete(name);
      await this.writeStatus({
        plugin: name,
        version: row.version,
        sha256: row.sha256,
        source: "install",
        state: "unloaded",
        reason: null,
        detail: null,
      });
    }

    for (const d of desired) {
      if (!grantUnavailable.has(d.name)) continue;
      await this.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: GRANT_UNAVAILABLE,
        detail: "The revision's grant could not be read; retried at the next convergence",
      });
    }
    for (const d of desired) {
      const failing = isolationUnavailable.get(d.name);
      if (failing === undefined) continue;
      // not serving here: a call this replica takes gets a clear unavailable error (work is not
      // routed around it: org admission and dispatch are deployment-wide)
      await this.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: ISOLATION_UNAVAILABLE,
        detail: failing,
      });
    }
    for (const d of desired) {
      const waiting = awaitingReview.get(d.name);
      if (waiting === undefined) continue;
      await this.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: "approval",
        detail: waiting,
      });
    }
    for (const d of desired) {
      const moved = pinMoved.get(d.name);
      if (moved === undefined) continue;
      await this.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: BOOTSTRAP_PIN_MOVED,
        detail: `${moved.message}. ${moved.action}`,
      });
    }
    for (const d of desired) {
      const detail = rejected.get(d.name);
      if (!detail) continue;
      await this.reportAdmissionRefusal(
        d.name,
        d.sha256,
        detail,
        rejectedActions.get(d.name) ??
          "Review the plugin revision and install a package eligible for this deployment.",
      );
      await this.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "failed",
        reason: "import_failed",
        detail,
      });
    }

    const candidates: InstallCandidate[] = [];
    for (const d of wanted.values()) {
      if (this.closed) throw new Error(CLOSED_DURING_LOAD);
      const tier = tiers.get(d.name);
      const current = this.registry.current(d.name);
      if (
        current &&
        (this.executionTier.get(d.name) !== tier ||
          (d.personalStorage &&
            grantsBySha &&
            current.personalStorageGeneration !== grantsBySha.get(d.sha256)?.generation))
      ) {
        const removed = await this.doUnload(d.name, drainMs, null);
        if (removed) changed.push(...removed.manifest.provides);
      } else if (current?.sha256 === d.sha256) {
        continue;
      }
      if (awaitingGrant.has(d.name)) {
        await this.writeStatus({
          plugin: d.name,
          version: d.version,
          sha256: d.sha256,
          source: "install",
          state: "pending",
          reason: "approval",
          detail: "The revision has no live grant yet; it is placed once a review grants it",
        });
        continue;
      }
      // a trusted or pin-only revision (no publisher proof) is verified with its bytes against the
      // tier it was admitted with, whatever the execution decision placed it in
      const admitted = admittedTiers.get(d.name) ?? tier;
      if (admitted === "trusted" || publisherProofMissing(d)) {
        let verified: ExtensionTier = "refused";
        try {
          verified = await this.tierOf(loader, d, true);
        } catch (error) {
          if (error instanceof GrantReadError) {
            await this.writeStatus({
              plugin: d.name,
              version: d.version,
              sha256: d.sha256,
              source: "install",
              state: "pending",
              reason: GRANT_UNAVAILABLE,
              detail: "The revision's grant could not be read; retried at the next convergence",
            });
            continue;
          }
          // The refusal below reports the failed integrity check without logging verifier internals.
        }
        if (verified !== admitted) {
          const detail = "The extension package did not match its verified integrity";
          await this.reportAdmissionRefusal(
            d.name,
            d.sha256,
            detail,
            "Check publisher verification and reimport the verified package.",
          );
          await this.writeStatus({
            plugin: d.name,
            version: d.version,
            sha256: d.sha256,
            source: "install",
            state: "failed",
            reason: "sha_mismatch",
            detail,
          });
          continue;
        }
      }
      const c = await this.prepare(loader, d);
      if (c) candidates.push(c);
    }

    // Resolve dependencies together with the serving extensions: a replaced old instance still
    // counts as a provider until its replacement is accepted; candidates that fail to resolve are
    // retried until no new one can be added
    const accepted: InstallCandidate[] = [];
    const base = () => {
      const replaced = new Set(accepted.map((a) => a.d.name));
      return this.registry
        .all()
        .filter((i) => !replaced.has(i.name))
        .map((i) => i.manifest);
    };
    const tryResolve = (c: InstallCandidate) =>
      resolveExtensions(
        [
          ...base().filter((m) => m.name !== c.d.name),
          ...accepted.map((a) => a.manifest),
          c.manifest,
        ],
        SDK_VERSION,
      );
    let remaining = candidates;
    for (let progress = true; progress && remaining.length > 0; ) {
      progress = false;
      const next: InstallCandidate[] = [];
      for (const c of remaining) {
        try {
          tryResolve(c);
          accepted.push(c);
          progress = true;
        } catch {
          next.push(c);
        }
      }
      remaining = next;
    }
    for (const c of remaining) {
      let detail = "cannot resolve the plugin's dependencies";
      let conflict = false;
      try {
        tryResolve(c);
      } catch (e) {
        detail = errMsg(e);
        conflict = e instanceof ExtensionResolveError && e.code === PROVIDER_CONFLICT;
      }
      // A single-provider point another extension already provides: a conflict, not a missing
      // dependency. Converge tries it again on every pass, so it loads once the other is gone.
      const reason: PendingReason = conflict ? "conflict" : "dependency";
      this.notePending({
        plugin: c.d.name,
        version: c.d.version,
        reason,
        blockedBy: (c.manifest.requires ?? []).map((extensionPoint) => ({
          extensionPoint,
          providers: (installProviders.get(extensionPoint) ?? []).filter((n) => n !== c.d.name),
        })),
        ...(conflict && {
          conflicts: conflictsOf(c.manifest, [...base(), ...accepted.map((a) => a.manifest)]),
        }),
      });
      await this.writeStatus({
        plugin: c.d.name,
        version: c.d.version,
        sha256: c.d.sha256,
        source: "install",
        state: "pending",
        reason,
        detail,
      });
    }
    if (accepted.length === 0) {
      await this.noteLosers(desired, losers);
      if (!startup && changed.length > 0) await this.cascade(changed, drainMs);
      this.commitPlacements();
      return installProviders;
    }
    for (const c of accepted) this.sources.set(c.d.name, { source: "install", sha256: c.d.sha256 });

    // 4. 按拓扑序逐个：权限闸门 → 配置 → 迁移 → setup → 登记（替换旧实例）
    const order = resolveExtensions([...base(), ...accepted.map((a) => a.manifest)], SDK_VERSION);
    const byName = new Map(accepted.map((c) => [c.d.name, c]));
    const activated = new Set<string>();
    for (const m of order) {
      const c = byName.get(m.name);
      if (!c) continue;
      if (this.closed) throw new Error(CLOSED_DURING_LOAD);
      // admission by the revision's own grant; `autoApprove` records an `auto` grant first (a
      // required install of the bootstrap pin is granted with the bootstrap batch instead, which
      // autoGrantInstall skips; one a super admin moved off its pin is granted here)
      if (this.autoApprove) await this.autoGrantInstall(m.name);
      const grant = await this.admissionOf(
        {
          revision: { plugin: c.d.name, version: c.d.version, sha512: c.d.sha512 },
          set: c.set,
          section: c.d.section,
          required: c.d.required,
        },
        { catalogItemId: c.d.catalogItemId },
        c.d.sha256,
      );
      if (grant.unavailable) {
        await this.writeStatus({
          plugin: c.d.name,
          version: c.d.version,
          sha256: c.d.sha256,
          source: "install",
          state: "pending",
          reason: GRANT_UNAVAILABLE,
          detail: grant.detail ?? null,
        });
        continue;
      }
      this.assertProfile();
      const isolated = tiers.get(m.name) === "isolated";
      const personalStorage =
        c.d.personalStorage &&
        placements.find(
          (p) => p.plugin === m.name && p.generation === grant.lease?.state.generation,
        )?.personalStorage;
      if (c.d.personalStorage && (!isolated || !personalStorage)) continue;
      const a: Activation = {
        manifest: c.manifest,
        ...(isolated && {
          isolated: {
            root: c.root,
            personalStorage,
            section: c.d.section,
            grant: withTestAdmission(
              isolatedSectionGrant(c.d, grantsBySha?.get(c.d.sha256)),
              this.testAdmission(c.d.name),
            ),
          },
        }),
        source: "install",
        optionalBootstrap: c.d.source === "bootstrap" && !c.d.required,
        sha256: c.d.sha256,
        entryUrl: c.entryUrl,
        migrationsDir: c.migrationsDir,
        set: c.set,
        decision: { plugin: m.name, action: "load" },
        grant,
        fatal: false,
        migrate: () => loader.migrate(c.d, c.migrationsDir, this.abort.signal),
        ...(!isolated && { importModule: () => this.importInstalled(c) }),
      };
      a.decision = this.decidePending(m.name, a, installProviders);
      const old = this.registry.current(m.name);
      // 安装记录不受信任：启动时 setup 同样限时（I3），挂住的 setup 不卡住内核启动；配置声明的启动时不限
      const inst = await this.activate(a, this.reloadSetupTimeoutMs(), startup);
      if (inst) {
        this.executionTier.set(m.name, isolated ? "isolated" : "trusted");
        activated.add(m.name);
        changed.push(...inst.manifest.provides, ...(old?.manifest.provides ?? []));
      }
    }
    await this.noteLosers(desired, losers);
    if (!startup && changed.length > 0) await this.cascade(changed, drainMs, activated);
    this.commitPlacements();
    return installProviders;
  }

  /**
   * Marks the losers of the single-provider election pending / conflict, naming the winner; after
   * this pass loaded what it could, so a winner not loaded here (failed, pending) is known: the
   * election stays (replicas must agree), but the loser's detail says the point has no running
   * provider and the admin view warns about it.
   */
  private async noteLosers(
    desired: DesiredExtension[],
    losers: Map<string, { extensionPoint: string; winner: string }>,
  ): Promise<void> {
    for (const d of desired) {
      const lost = losers.get(d.name);
      if (!lost) continue;
      const unloaded = this.registry.current(lost.winner) === undefined;
      this.notePending({
        plugin: d.name,
        version: d.version,
        reason: "conflict",
        conflicts: [{ extensionPoint: lost.extensionPoint, providers: [lost.winner] }],
      });
      await this.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: "conflict",
        detail: providerConflictMessage(
          lost.extensionPoint,
          [lost.winner, d.name],
          unloaded ? lost.winner : undefined,
        ),
      });
    }
  }

  /**
   * The load candidate of an install record: sync it locally, then compute the permission set from
   * the reviewed static manifest and the package's migration SQL (the same algorithm as
   * `permissionSetOfPackage` at review; the migrations directory comes only from
   * `extension.migrations`). Does not import the module: that happens after the permission gate
   * ({@link importInstalled}). A failure is recorded as failed (`sync_failed` / `sha_mismatch`, the
   * detail is the error message only) and returns undefined. The result for a package never changes, so successes are cached by sha (a
   * reconcile cycle does not unpack again).
   */
  private async prepare(
    loader: InstalledExtensionLoader,
    d: DesiredExtension,
  ): Promise<InstallCandidate | undefined> {
    const hit = this.prepared.get(d.name);
    if (hit && hit.d.sha256 === d.sha256) return { ...hit, d };
    this.prepared.delete(d.name);
    // 换了包：上一个包导入的真实清单作废（部署配置 schema 不能再按旧版本给）
    if (this.importedManifests.get(d.name)?.sha256 !== d.sha256)
      this.importedManifests.delete(d.name);
    const fail = async (reason: InstallFailureReason, e: unknown): Promise<undefined> => {
      this.logFailure(d.name, d.sha256, reason, e, { version: d.version });
      await this.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "failed",
        reason,
        detail: errMsg(e),
      });
      return undefined;
    };
    let url: string;
    let root: string;
    let set: PermissionSet;
    try {
      url = await loader.sync(d);
      root = packageRootOf(url, packagePath(d.section.entry));
      // the permissions are computed from SQL checked against the verified package bytes
      const reviewed =
        d.section.migrations === undefined ? undefined : await loader.packageFiles(d);
      set = permissionSetOfSection(d.section, await readMigrationSql(root, d.section, reviewed));
    } catch (e) {
      const mismatch =
        e instanceof ExtensionBlobIntegrityError || e instanceof PackageShaMismatchError;
      return fail(mismatch ? "sha_mismatch" : "sync_failed", e);
    }
    const migrations = d.section.migrations;
    const c: InstallCandidate = {
      d,
      manifest: manifestOfSection(d.section.manifest),
      set,
      entryUrl: url,
      root,
      migrationsDir:
        migrations === undefined ? undefined : resolvePath(root, packagePath(migrations)),
    };
    this.prepared.set(d.name, c);
    return c;
  }

  /**
   * 权限闸门放行后导入安装记录的真实模块（模块顶层代码此时才执行）并核对：密钥标记、与审阅过的静态清单一致
   * （名字、版本、能力、权限、界面、配置字段；不一致抛 {@link ManifestMismatchError}）。同一入口 URL 由 Node 模块缓存，
   * 重复调用不重复执行顶层代码。导入限 `extensionHost.reloadSetupTimeoutSeconds`（与 setup 同一时限）：顶层代码
   * 永不结束时记 failed / import_failed，不卡住启动与 reconcile（挂住的模块留在内存里，下次导入同样超时）。
   */
  private async importInstalled(c: InstallCandidate): Promise<ExtensionManifest> {
    const ms = this.reloadSetupTimeoutMs();
    let timer: NodeJS.Timeout | undefined;
    const importing = importExtensionModule(c.entryUrl, c.d.name, c.root);
    importing.catch(() => {});
    const manifest = await Promise.race([
      importing,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `plugin ${c.d.name}: importing its module did not finish within ${Math.round(ms / 1000)}s (extensionHost.reloadSetupTimeoutSeconds); its top-level code may never finish`,
              ),
            ),
          ms,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    assertSecretsReachable(manifest);
    if (!matchesSection(manifest, c.d.name, c.d.section.manifest)) {
      throw new ManifestMismatchError(c.d.name, manifest.name);
    }
    // Never pass raw management credentials to an imported refinement or transform.
    const reviewed = c.d.section.manifest.permissions?.arkDiscovery
      ? {
          ...manifest,
          config: {
            ...manifest.config,
            deployment: arkDeploymentSchema(manifest, c.d.section.configSchemas?.deployment),
          },
        }
      : manifest;
    this.importedManifests.set(c.d.name, { sha256: c.d.sha256, manifest: reviewed });
    return reviewed;
  }

  /**
   * 安装记录加载失败的 error 日志：每个周期都会重试，同一个包、同一个原因只记一次（状态行每次照写）。
   */
  private async reportAdmissionRefusal(
    plugin: string,
    sha256: string,
    detail: string,
    action: string,
  ): Promise<void> {
    const recorded = await kernelDb(this.deps.db)
      .insertInto("extension_admission_refusals")
      .values({ plugin, sha256 })
      .onConflict((conflict) => conflict.doNothing())
      .returning("plugin")
      .executeTakeFirst();
    if (recorded) {
      this.log.error("Extension revision refused", {
        plugin,
        sha256,
        detail: this.log.redact(detail).slice(0, 500),
        action,
      });
    }
  }

  private logFailure(
    plugin: string,
    sha256: string | null,
    reason: InstallFailureReason,
    err: unknown,
    fields: Record<string, unknown>,
  ): void {
    const key = `${sha256}:${reason}`;
    if (this.loggedFailures.get(plugin) === key) return;
    this.loggedFailures.set(plugin, key);
    this.log.error("installed extension not loaded", {
      plugin,
      sha256,
      reason,
      err,
      ...fields,
    });
  }

  /** 记下（替换同名的）待定插件，供 {@link pending} 列出。 */
  private notePending(p: PendingExtension): void {
    const at = this.pendingPlugins.findIndex((x) => x.plugin === p.plugin);
    if (at >= 0) this.pendingPlugins[at] = p;
    else this.pendingPlugins.push(p);
  }

  /** Removes an extension from the pending list. */
  private dropPending(plugin: string): void {
    const at = this.pendingPlugins.findIndex((x) => x.plugin === plugin);
    if (at >= 0) this.pendingPlugins.splice(at, 1);
  }

  /**
   * 第 4 步：第 2 步挑出来的配置声明插件（`requires` 只能由安装记录满足）。与已加载的插件一起解析依赖：
   * - 满足的按拓扑序走同一道权限闸门后加载（出错直接抛，与其他配置声明插件一致）；
   * - 缺的能力有启用的安装记录声明提供、只是它没加载成（待批准 / 失败）→ 待定（pending，原因 dependency），
   *   与「配置声明插件依赖待批准的配置声明插件」一致，内核照常启动；
   * - 缺的能力没有任何提供方 → 与此前一样抛错（内核启动失败）。
   */
  private declaredMigrationDirectory(manifest: ExtensionManifest, dirs: Map<string, string>) {
    const source = this.declaredIsolation.get(manifest.name);
    if (source) {
      return source.section.migrations
        ? join(source.root, packagePath(source.section.migrations))
        : undefined;
    }
    return migrationsDirOf(manifest, dirs.get(manifest.name) as string);
  }

  private async loadDeferred(
    deferred: ExtensionManifest[],
    dirs: Map<string, string>,
    urls: Map<string, string>,
    installProviders: Map<ExtensionPointRef, string[]>,
  ): Promise<void> {
    if (this.closed) throw new Error(CLOSED_DURING_LOAD);
    const loaded = this.registry.all();
    const { ready, deferred: blocked } = splitDeferred(
      [...loaded.map((i) => i.manifest), ...deferred],
      new Set(deferred.map((m) => m.name)),
    );
    const deferredSets = await permissionSets(deferred, dirs, this.declaredIsolation);
    this.noteDeclared(deferred, deferredSets);
    const sets = new Map([...loaded.map((i) => [i.name, i.permissions] as const), ...deferredSets]);
    const grants = await this.declaredAdmission(deferred, deferredSets);
    const blockedProvides = new Set(blocked.flatMap((m) => m.provides));
    const readyProvides = new Set(ready.flatMap((m) => m.provides));
    for (const m of blocked) {
      const missing = (m.requires ?? []).filter((c) => !readyProvides.has(c));
      if (missing.some((c) => !installProviders.has(c) && !blockedProvides.has(c))) {
        // No provider at all: throw as before (resolveExtensions names the extension and the extension point)
        resolveExtensions([...loaded.map((i) => i.manifest), ...deferred], SDK_VERSION);
      }
    }
    for (const m of blocked) {
      const blockedBy = (m.requires ?? [])
        .filter((c) => !readyProvides.has(c))
        .map((extensionPoint) => ({
          extensionPoint,
          providers: [
            ...(installProviders.get(extensionPoint) ?? []),
            ...blocked.filter((b) => b.provides.includes(extensionPoint)).map((b) => b.name),
          ],
        }));
      await this.activate({
        manifest: m,
        source: "config",
        isolated: this.declaredIsolation.get(m.name),
        sha256: this.declaredIsolation.get(m.name)?.digest ?? null,
        entryUrl: urls.get(m.name) as string,
        migrationsDir: this.declaredMigrationDirectory(m, dirs),
        set: sets.get(m.name) as PermissionSet,
        decision: {
          plugin: m.name,
          action: "pending",
          pending: { plugin: m.name, version: m.version, reason: "dependency", blockedBy },
        },
        grant: grants.get(m.name) as HostAdmission,
        fatal: true,
      });
    }
    const loadable = deferred.filter((m) => !blocked.includes(m));
    if (loadable.length === 0) return;
    const all = resolveExtensions([...loaded.map((i) => i.manifest), ...loadable], SDK_VERSION);
    // the running extensions keep their admission
    const allGrants = new Map<string, AdmissionGrant>([
      ...loaded.map((i) => [i.name, SERVING] as const),
      ...grants,
    ]);
    const decisions = new Map(planAdmission(all, allGrants).map((d) => [d.plugin, d]));
    const names = new Set(loadable.map((m) => m.name));
    for (const manifest of all) {
      if (!names.has(manifest.name)) continue;
      await this.activate({
        manifest,
        source: "config",
        isolated: this.declaredIsolation.get(manifest.name),
        sha256: this.declaredIsolation.get(manifest.name)?.digest ?? null,
        entryUrl: urls.get(manifest.name) as string,
        migrationsDir: this.declaredMigrationDirectory(manifest, dirs),
        set: sets.get(manifest.name) as PermissionSet,
        // a provider in the same batch may have just been recorded as waiting for config: its
        // dependents wait too instead of failing the start
        decision: this.blockedByUnloaded(
          manifest,
          decisions.get(manifest.name) as ApprovalDecision,
        ),
        grant: grants.get(manifest.name) as HostAdmission,
        fatal: true,
      });
    }
  }

  /**
   * Checks the config UI hints of a loaded module's deployment schema (spec §4.1). Invalid
   * hints never fail the load: the form schemas drop their `x-ui` (`configFormSchema`), one warning
   * per `<name>@<version>` is logged, and the returned text goes into the status detail (null when
   * every hint is valid). The packer refuses such a package; this covers hand-made ones. It never
   * throws (it runs after the instance is active, before its status row is written): a conversion
   * that throws is warned about and reported in the detail the same way.
   */
  private checkConfigUi(manifest: ExtensionManifest): string | null {
    const parts: string[] = [];
    for (const level of ["deployment"] as const) {
      const schema = manifest.config?.[level];
      if (!schema) continue;
      try {
        const { problems } = configFormSchema(schema as z.ZodTypeAny, level, {
          provides: manifest.provides,
        });
        if (problems.length > 0) parts.push(describeConfigUiProblems(level, problems));
      } catch (err) {
        parts.push(
          `${level} config UI hints could not be checked (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
    if (parts.length === 0) return null;
    const detail = parts.join("; ");
    const key = `${manifest.name}@${manifest.version}`;
    if (!this.configUiWarned.has(key)) {
      this.configUiWarned.add(key);
      this.log.warn(
        "extension config UI hints are invalid and ignored: its config forms show plain fields",
        { plugin: manifest.name, version: manifest.version, detail },
      );
    }
    return detail;
  }

  /** 给已有状态行补说明；失败只记 warn。 */
  private async noteStatus(plugin: string, detail: string): Promise<void> {
    try {
      await this.status.note(plugin, detail);
    } catch (e) {
      this.log.warn("cannot write plugin replica status", { plugin, err: e });
    }
  }

  /**
   * Writes this replica's load status; a failure only warns (the status is for the admin console
   * and never affects the load). When this row's version did not load (failed / pending) while
   * another version still runs here, that version is recorded (`servingVersion`: the console shows
   * the new version failing while the old one still serves).
   * `servingSha256` is the package this replica actually serves for the plugin (client code follows
   * it, client extensions spec §9.3): the row's own package when loaded; for a failed / pending row
   * the package of the instance still running here (an older one, or the row's own package when it
   * stays loaded, e.g. beside a provider conflict), else null.
   */
  /**
   * The sha512 of the config-declared revision this replica serves for `plugin` (its grant's
   * identity, {@link declaredRevisionFacts}): the activation that loaded the current instance.
   * Null when nothing runs here or the plugin is an install.
   */
  private servedDeclaredSha512(plugin: string, serving: boolean): string | null {
    const a = this.declaredActivations.get(plugin);
    if (!serving || a === undefined || this.registry.current(plugin)?.source !== "config") {
      return null;
    }
    return declaredRevisionFacts(a.manifest, a.set, a.isolated).revision.sha512;
  }

  private async writeStatus(s: ExtensionLoadStatus): Promise<void> {
    const waiting = s.state === "failed" || s.state === "pending";
    if (this.requiredStorage?.name === s.plugin && this.requiredStorage.sha256 === s.sha256) {
      this.storageReason = waiting ? (s.reason ?? s.state) : "lane, backend or current grant";
      if (waiting && this.storageReason !== "config") this.initialStorage = undefined;
    }
    const cur = waiting ? this.registry.current(s.plugin) : undefined;
    const other = cur && (cur.sha256 !== s.sha256 || cur.version !== s.version) ? cur : null;
    s = {
      ...s,
      ...(waiting && s.servingVersion === undefined && { servingVersion: other?.version ?? null }),
      servingSha256:
        s.servingSha256 !== undefined
          ? s.servingSha256
          : s.state === "loaded"
            ? s.sha256
            : (cur?.sha256 ?? null),
      // a config-declared extension's served revision (an install's is its package's digest): the
      // activation that loaded the instance serving here, if any
      servingSha512:
        s.servingSha512 !== undefined
          ? s.servingSha512
          : this.servedDeclaredSha512(s.plugin, s.state === "loaded" || cur !== undefined),
    };
    if (s.source === "install") {
      if (s.state === "unloaded") this.installRows.delete(s.plugin);
      else this.installRows.set(s.plugin, { version: s.version, sha256: s.sha256 as string });
    }
    await this.persistStatus(s);
  }

  private async persistStatus(s: ExtensionLoadStatus): Promise<void> {
    this.failedStatusWrites.set(s.plugin, s);
    try {
      await this.status.write(s);
      if (this.failedStatusWrites.get(s.plugin) === s) this.failedStatusWrites.delete(s.plugin);
    } catch (e) {
      this.log.warn("cannot write plugin replica status", { plugin: s.plugin, err: e });
    }
  }

  /**
   * Admit a reviewed revision, resolve deployment config, migrate, and register it. Ineligible
   * config leaves the extension pending. A same-tier replacement keeps the previous instance
   * available until the new instance registers. Tier transitions drain before replacement.
   */
  private async activate(
    a: Activation,
    setupTimeoutMs?: number,
    startup = false,
  ): Promise<ExtensionInstance | undefined> {
    const { decision } = a;
    let manifest = a.manifest;
    const name = manifest.name;
    const base = { plugin: name, version: manifest.version, sha256: a.sha256, source: a.source };
    // Install records are reconciled from PostgreSQL, while declarations need a local retry.
    const retryLater = () => {
      if (a.source !== "install") this.pendingActivations.set(name, a);
    };
    const failSoft = async (
      reason: InstallFailureReason,
      e: unknown,
      admission?: { action: string; refuseDeclaration?: boolean },
    ): Promise<undefined> => {
      const detail = errMsg(e);
      if (admission && a.sha256) {
        await this.reportAdmissionRefusal(name, a.sha256, detail, admission.action);
      } else {
        this.logFailure(name, a.sha256, reason, e, { version: manifest.version });
      }
      await this.writeStatus({ ...base, state: "failed", reason, detail, ...dbLoginFailureOf(e) });
      if (e instanceof StorageReadinessError && this.requiredStorage?.name === name)
        this.storageReason = `${reason}: ${detail}`;
      if (a.fatal && a.isolated && admission?.refuseDeclaration) {
        throw new Error(`Configured extension ${name} was refused: ${errMsg(e)}`, { cause: e });
      }
      if (a.isolated) retryLater();
      return undefined;
    };
    // P5.2: an object store never runs in the kernel process (test fixtures excepted), and no
    // other provider is elected in its place: before any of its code is imported
    if (
      !a.isolated &&
      !this.fixtureRevision(a) &&
      manifest.provides.includes(OBJECT_STORE_EXTENSION_POINT)
    ) {
      const isolation = this.config.get().extensionHost.isolation !== undefined;
      return failSoft(
        "setup_failed",
        new Error(isolation ? IN_PROCESS_STORE_FULL_ACCESS : IN_PROCESS_STORE_REFUSAL),
        {
          action: isolation
            ? "Install a store revision whose capabilities all fit the isolated tier."
            : "Configure extensionHost.isolation and restart the replica.",
        },
      );
    }
    // Approved trusted installs may import here. Pending installs use only their static manifest.
    if (a.importModule && decision.action !== "pending") {
      try {
        manifest = await a.importModule();
      } catch (e) {
        if (this.closed) throw new Error(CLOSED_DURING_LOAD, { cause: e });
        return failSoft(
          e instanceof ManifestMismatchError ? "manifest_mismatch" : "import_failed",
          e,
        );
      }
    }
    if (a.isolated && decision.action !== "pending") {
      try {
        // Neither a cached placement nor a declaration flag authorizes host services.
        assertIsolatedSection(
          a.isolated.section,
          hasHostServices(a.isolated) ? await this.isolatedGrantFor(a) : a.isolated.grant,
        );
        manifest = isolatedManifestOf(a.isolated.section);
      } catch (error) {
        return failSoft("import_failed", error, {
          action:
            "Install a revision that declares supported isolated capabilities and configuration.",
          refuseDeclaration: true,
        });
      }
    }
    if (this.initialStorage?.name === name) this.initialStorage = undefined;
    const schema = manifest.config?.deployment;
    const readConfig = !((a.importModule || a.isolated) && decision.action === "pending");
    if (readConfig && this.config.extensionFiles.length) {
      const issues = extensionFileIssues(this.config.extensionFiles, name, schemaFields(schema));
      if (issues.length) {
        if (a.source !== "install") this.configValidity.set(name, false);
        const detail = issues.map((i) => i.message).join(" ");
        if (this.configReported.get(name) !== detail) {
          this.configReported.set(name, detail);
          this.log.warn("extension not loaded: invalid file configuration", {
            plugin: name,
            detail,
          });
        }
        retryLater();
        await this.writeStatus({ ...base, state: "pending", reason: "config", detail });
        return undefined;
      }
    }
    let raw: unknown;
    try {
      if (readConfig) raw = await this.rawConfigOf(name, schema);
    } catch (e) {
      if (this.closed) throw new Error(CLOSED_DURING_LOAD, { cause: e });
      // 读不到 PG 里保存的部署配置：按待配置处理，下次 reconcile 再试
      this.log.error("cannot read the stored deployment config of plugin", {
        plugin: name,
        err: e,
      });
      retryLater();
      await this.writeStatus({
        ...base,
        state: "pending",
        reason: "config",
        detail: "cannot read the stored deployment config",
      });
      return undefined;
    }
    let config: unknown = raw;
    // the load gate (spec A §5.4a): overridable fields may stay empty on the platform, so
    // `ctx.config` may lack them; hidden and read-only fields must be complete
    const parsed = readConfig && schema ? parseLoadGate(schema, raw) : undefined;
    if (a.source !== "install") this.configValidity.set(name, parsed?.success ?? true);
    if (decision.action === "pending") {
      // awaiting approval: no config check, migration or setup; a valid config's secrets are still
      // registered so the log never leaks them
      if (parsed?.success) this.reportSecrets(schema, parsed.data);
      const before = this.pendingPlugins.find((p) => p.plugin === name);
      this.notePending(decision.pending);
      retryLater();
      // 每个周期都会重新判定：同一版本、同一原因只告警一次
      if (
        before?.version !== decision.pending.version ||
        before.reason !== decision.pending.reason ||
        before.status !== decision.pending.status
      ) {
        warnPending(this.log, decision.pending);
      }
      const reason = pendingReasonOf(decision.pending);
      await this.writeStatus({
        ...base,
        state: "pending",
        reason,
        detail: decision.pending.detail ?? null,
      });
      return undefined;
    }
    this.dropPending(name);
    if (schema && parsed) {
      if (!parsed.success) {
        if (
          this.requiredStorage?.name === name &&
          this.requiredStorage.mayBeNew &&
          this.requiredStorage.sha256 === a.sha256 &&
          !this.registry.current(name) &&
          !Object.hasOwn(this.extensionConfig, name) &&
          !(await this.installs.hasStoredDeploymentConfig(name)) &&
          parsed.error.issues.every(
            (issue) =>
              issue.code === "invalid_type" &&
              getPath(raw, issue.path.map(String).join(".")) === undefined,
          )
        ) {
          this.initialStorage = { name, sha256: a.sha256 };
        }
        // Report schema paths and issue kinds only, since custom messages can expose input values.
        const issues = toIssues(parsed.error);
        const detail = issues.map((i) => `${i.path || "<root>"}: ${i.message}`).join("; ");
        const unconfigured =
          a.optionalBootstrap === true &&
          issues.every((issue) => {
            const value = issue.path === "" ? raw : getPath(raw, issue.path);
            return value === undefined || value === "";
          });
        const level = unconfigured ? "info" : "warn";
        const report = `${level}:${detail}`;
        if (this.configReported.get(name) !== report) {
          this.configReported.set(name, report);
          const next =
            "set it on its extension page in Admin → Plugins or in the startup config; it loads without a restart";
          this.log[level](
            unconfigured
              ? `optional preinstalled extension is waiting for deployment config (${next})`
              : `extension not loaded: its deployment config is missing or invalid (${next})`,
            { plugin: name, source: a.source, detail },
          );
        }
        retryLater();
        await this.writeStatus({ ...base, state: "pending", reason: "config", detail });
        return undefined;
      }
      this.configReported.delete(name);
      config = parsed.data;
      this.reportSecrets(schema, config);
    }
    if (this.closed) throw new Error(CLOSED_DURING_LOAD);
    // The start gate: without a ready login the extension stays off, before its migration step,
    // with the cause in its status; it never falls back to another login
    const gate = dbLoginGate(await readExtensionDbLoginState(kernelDb(this.deps.db), name));
    if (gate) {
      retryLater();
      await this.writeStatus({ ...base, ...gate });
      return undefined;
    }
    // The isolated runner must be available before an isolated revision can migrate or activate.
    if (
      a.isolated &&
      !this.config.get().extensionHost.isolation &&
      !(a.isolated.personalStorage && this.personalSlots)
    ) {
      return failSoft(
        "setup_failed",
        new Error("The isolated extension supervisor is not configured"),
        {
          action: "Configure extensionHost.isolation and restart the replica.",
          refuseDeclaration: true,
        },
      );
    }
    if (a.isolated) {
      try {
        await this.dbIdentity.resolve(name);
      } catch {
        return failSoft(
          "migration_failed",
          new Error("The isolated extension has no dedicated database identity"),
          { action: "Provision the extension database login with capybara migrate." },
        );
      }
    }
    const migrating: Promise<unknown> = a.migrate
      ? a.migrate()
      : this.dbIdentity.resolve(name).then((identity) => {
          // abort-any(rare): once per extension migration
          const signal = a.isolated
            ? AbortSignal.any([
                this.abort.signal,
                AbortSignal.timeout(this.config.get().extensionHost.migrationTimeoutSeconds * 1000),
              ])
            : this.abort.signal;
          // a refused password tries the current, then the pending one, once (28P01 seam)
          return withExtensionCredential(
            identity,
            () => this.dbIdentity.candidates(name),
            (connection) =>
              migratePlugin(
                kernelDb(this.deps.db),
                connection,
                manifest,
                a.migrationsDir,
                this.deps.connectTimeoutMs,
                signal,
                a.isolated,
              ),
            {
              connectTimeoutMs: this.deps.connectTimeoutMs,
              recovery: this.credentialRecovery(name),
            },
          );
        });
    this.migrating = migrating;
    try {
      let result = await migrating;
      if (
        result === "busy" &&
        a.migrate &&
        this.requiredStorage?.name === name &&
        !this.workersOpen
      ) {
        const until =
          performance.now() + this.config.get().extensionHost.migrationTimeoutSeconds * 1000;
        for (
          let pause = 50;
          result === "busy" && performance.now() < until;
          pause = Math.min(1000, pause * 2)
        ) {
          await delay(Math.min(pause, until - performance.now()), undefined, {
            signal: this.abort.signal,
          });
          if (performance.now() < until) result = await a.migrate();
        }
      }
      if (result === "busy") {
        await this.writeStatus({
          ...base,
          state: "pending",
          reason: "migration",
          detail: "another replica is running this package's migrations",
        });
        return undefined;
      }
    } catch (e) {
      if (this.closed) throw new Error(CLOSED_DURING_LOAD, { cause: e });
      if (a.fatal && !a.isolated) throw e;
      return failSoft("migration_failed", e);
    } finally {
      this.migrating = undefined;
    }
    if (this.closed) throw new Error(CLOSED_DURING_LOAD);
    const spec: InstanceSpec = {
      manifest,
      isolated: a.isolated,
      entryUrl: a.entryUrl,
      source: a.source,
      sha256: a.sha256,
      config,
      configHash: deploymentConfigHash(schema, config),
      permissions: a.set,
    };
    let inst: ExtensionInstance;
    try {
      const stage = this.installStages.get(name);
      const cold =
        startup &&
        !stage &&
        !this.personalSlots &&
        !this.workersOpen &&
        !this.registry.current(name) &&
        !this.specs.has(name);
      if (
        stage &&
        spec.source === "install" &&
        stage.permit.sha256 === spec.sha256 &&
        spec.isolated
      ) {
        if (
          stage.configHash !== spec.configHash ||
          stage.previous !== this.registry.current(name)
        ) {
          await this.discardStage(name);
          throw new Error("The staged generation changed before activation");
        }
        this.assertReloadDependencies(spec);
        const committed = await kernelDb(this.deps.db)
          .selectFrom("extension_install_attempts as a")
          .innerJoin("extension_installs as i", "i.name", "a.plugin")
          .where("a.id", "=", stage.permit.attemptId)
          .where("a.phase", "=", "published")
          .whereRef("i.install_generation", "=", "a.published_generation")
          .whereRef("i.sha256", "=", "a.target_sha")
          .select(
            sql<number>`greatest(0,extract(epoch from (a.drain_until-clock_timestamp()))*1000)`.as(
              "remaining",
            ),
          )
          .executeTakeFirst();
        if (!committed) {
          await this.discardStage(name);
          throw new Error("The publication no longer matches this stage");
        }
        const old = stage.previous && this.predecessors.get(stage.previous);
        if (old) {
          old.deadline = performance.now() + Number(committed.remaining);
          old.publishedSha = stage.permit.sha256;
        }
        this.installStages.delete(name);
        stage.release(true);
        inst = await stage.instance;
      } else inst = await this.setupReplacement(spec, setupTimeoutMs, a.grant.lease);
      await this.prepareStorage(inst, false, undefined, cold);
    } catch (e) {
      if (this.closed) throw new Error(CLOSED_DURING_LOAD, { cause: e });
      if (a.fatal && !a.isolated) throw e;
      return failSoft("setup_failed", e);
    }
    if (this.closed || this.stopping) {
      await inst.dispose({ drainMs: 0 }).catch((err: unknown) => {
        this.log.warn("plugin context close failed", { plugin: name, err });
      });
      throw new Error(CLOSED_DURING_LOAD);
    }
    // 升级：替换加载参数（之后的依赖方连锁与 reload 用新版本），先登记新实例、再撤销旧实例
    this.specs.set(name, spec);
    this.withdrawnCutovers.delete(name);
    if (a.source !== "install") this.declaredActivations.set(name, a);
    this.unloadedForDependency.delete(name);
    const old = this.switchGeneration(inst);
    this.loggedFailures.delete(name);
    await this.writeStatus({
      ...base,
      state: "loaded",
      reason: null,
      detail: this.checkConfigUi(manifest),
    });
    if (old) this.retire(old);
    return inst;
  }

  private async refreshDemandReplicaCount(): Promise<void> {
    if (this.closed || performance.now() < this.nextReplicaCountRead) return;
    if (this.replicaCountReading) return this.replicaCountReading;
    const roles = this.config.get().roles;
    this.replicaCountReading = readLiveReplicas(this.deps.redis, PRESENCE_DEFAULT_INTERVAL_MS * 3)
      .then(
        (replicas) => {
          const peers = replicas.filter(
            (replica) =>
              replica.id !== this.status.replicaId &&
              replica.roles.some((role) => roles.includes(role)),
          );
          this.demandReplicaCount = 1 + peers.length;
        },
        () => {
          this.demandReplicaCount = 1;
        },
      )
      .finally(() => {
        this.nextReplicaCountRead = performance.now() + MINUTE_MS;
        this.replicaCountReading = undefined;
      });
    return this.replicaCountReading;
  }

  /** A staged child may register and warm. It cannot bind any adapter until publication. */
  private readonly installStages = new Map<
    string,
    {
      permit: InstallWarmPermit;
      configHash: string;
      previous: ExtensionInstance | undefined;
      lanes: IsolatedLanes;
      policy: boolean;
      release: (published: boolean) => void;
      instance: Promise<ExtensionInstance>;
      resume?: () => void;
      frozen?: string;
      generation: number;
      remainingMs: number;
    }
  >();
  private readonly predecessors = new WeakMap<
    ExtensionInstance,
    { attemptId: string; generation: number; deadline: number; publishedSha?: string }
  >();

  async stageInstall(
    input: {
      plugin: string;
      id: string;
      target_sha: string;
      review_intent: { keys: string[]; realms: Record<string, string[]> } | null;
      target_version: string;
      previous_sha: string;
      previous_generation: number;
      config_hash: string;
      section: unknown;
      remaining: number;
      drain_seconds: number;
    },
    freeze: boolean,
  ) {
    const budget = AbortSignal.timeout(Math.max(1, Math.ceil(Number(input.remaining))));
    // abort-any(rare): bounded by the active attempt and host lifetime
    const signal = AbortSignal.any([budget, this.abort.signal]);
    // Wait outside host serialization so withdrawal and shutdown can still proceed.
    const source = freeze ? this.registry.current(input.plugin) : undefined;
    const resumeGroups = source ? await this.hooks.pausePolicyGroups(source, signal) : undefined;
    const preparing = this.serial(async () => {
      this.assertProfile();
      signal.throwIfAborted();
      const loader = this.installLoader;
      const name = input.plugin;
      const previous = this.registry.current(name);
      if (
        !loader ||
        this.stopping ||
        this.hostIsolation() !== "available" ||
        (previous &&
          (!previous.isolated ||
            previous.sha256 !== input.previous_sha ||
            previous.source !== "install"))
      )
        throw new Error("The serving revision is not available for cutover");
      const db = kernelDb(this.deps.db);
      // A still-fresh cache or an in-flight poll may predate this approval.
      // Keep the two fences separate: setup between them may take seconds.
      if ((await untilAborted(this.grantEpoch.refreshAfterCommit(), signal)) === undefined)
        throw new CutoverAuthorityError("epoch_unavailable");
      const confirm = async (permit: InstallWarmPermit, targets: WarmLaneTarget[] = []) => {
        const check = async () => {
          signal.throwIfAborted();
          const epoch = this.grantEpoch.fresh();
          if (epoch === undefined) throw new CutoverAuthorityError("epoch_unavailable");
          const eligible: WarmLaneTarget[] = [];
          for (const target of targets) {
            signal.throwIfAborted();
            const org = target.orgId;
            if (
              org === undefined
                ? await mayPrewarmInstall(db, permit)
                : await withOrgScope(
                    org,
                    async () =>
                      (await mayPrewarmInstall(db, permit, org)) &&
                      (await this.effective.get(org, name)).ok,
                  )
            )
              eligible.push(target);
          }
          signal.throwIfAborted();
          if (!(await mayPrewarmInstall(db, permit))) throw new CutoverAuthorityError("authority");
          const current = this.grantEpoch.fresh();
          if (current === undefined) throw new CutoverAuthorityError("epoch_unavailable");
          return { eligible, stable: current === epoch };
        };
        const first = await untilAborted(check(), signal);
        if (first.stable) return first.eligible;
        // The epoch covers the whole deployment. Recheck the same attempt and
        // targets once under the new epoch, within the original stage budget.
        // Never normalize a withdrawal into a smaller successful warm-up.
        const second = await untilAborted(check(), signal).catch((err: unknown) => {
          signal.throwIfAborted();
          if (err instanceof CutoverAuthorityError) throw err;
          throw new CutoverAuthorityError("recheck_failed");
        });
        if (!second.stable) throw new CutoverAuthorityError("epoch_changed");
        if (
          second.eligible.length !== first.eligible.length ||
          second.eligible.some((t, i) => t !== first.eligible[i])
        )
          throw new CutoverAuthorityError("authority");
        return second.eligible;
      };
      let stage = this.installStages.get(name);
      if (stage && stage.permit.attemptId !== input.id) {
        await this.discardStage(name);
        stage = undefined;
      }
      if (!stage) {
        if (freeze) throw new Error("The replica missed the warm phase");
        const section = input.section as PluginExtensionSection;
        const d = { name, version: input.target_version, sha256: input.target_sha, section };
        // Only the staged registration uses this reviewed surface. Its lease stays
        // suspended until the real grant and the matching install generation commit.
        const surface: GrantSurface | undefined = input.review_intent
          ? {
              keys: input.review_intent.keys,
              realms: input.review_intent.realms,
              disabledKeys: [],
              retiredKeys: [],
              retiredForcing: {},
              state: "approved",
              generation: 0,
            }
          : await readGrantSurfaceBySha256(db, d.sha256);
        if (
          revisionPlacementOf(d, this.hostIsolation(), surface, this.testPoints(name)).placement !==
          "isolated"
        )
          throw new Error("The target no longer admits isolated execution");
        const entryUrl = await loader.sync({
          ...d,
          source: "file",
          required: false,
          catalogItemId: null,
          sha512: null,
          migratedSha: null,
        });
        const root = packageRootOf(entryUrl, packagePath(section.entry));
        const reviewed =
          section.migrations === undefined ? undefined : await loader.packageFiles(d);
        const permissions = permissionSetOfSection(
          section,
          await readMigrationSql(root, section, reviewed),
        );
        const permit = {
          plugin: name,
          attemptId: input.id,
          sha256: d.sha256,
          configHash: input.config_hash,
          permissions,
        };
        await confirm(permit);
        const manifest = isolatedManifestOf(section);
        const schema = manifest.config?.deployment;
        const [issue] = extensionFileIssues(this.config.extensionFiles, name, schemaFields(schema));
        if (issue) throw new Error(issue.message);
        const raw = await this.rawConfigOf(name, schema);
        const parsed = schema ? parseLoadGate(schema, raw) : undefined;
        if (parsed && !parsed.success) throw new Error("The target deployment config is invalid");
        const config = parsed?.data ?? raw;
        const spec: InstanceSpec = {
          manifest,
          entryUrl,
          permissions,
          config,
          source: "install",
          sha256: d.sha256,
          configHash: deploymentConfigHash(schema, config),
          isolated: {
            root,
            section,
            grant: withTestAdmission(isolatedSectionGrant(d, surface), this.testAdmission(d.name)),
          },
        };
        this.assertReloadDependencies(spec);
        let registered!: (value: { lanes: IsolatedLanes; policy: boolean }) => void;
        let release!: (published: boolean) => void;
        const ready = new Promise<{ lanes: IsolatedLanes; policy: boolean }>((resolve) => {
          registered = resolve;
        });
        const decision = new Promise<boolean>((resolve) => {
          release = resolve;
        });
        const instance = this.setup(
          spec,
          Math.ceil(Number(input.remaining)) + this.reloadSetupTimeoutMs(),
          undefined,
          {
            permit,
            beforeBind: async (lanes, policy) => {
              registered({ lanes, policy });
              if (!(await untilAborted(decision, this.abort.signal)))
                throw new Error("Cutover cancelled");
            },
          },
        );
        void instance.catch(() => {});
        try {
          const result = await untilAborted(
            Promise.race([
              ready,
              instance.then(() => {
                throw new Error("Missing stage");
              }),
            ]),
            signal,
          );
          stage = {
            ...result,
            permit,
            configHash: spec.configHash,
            previous,
            release,
            instance,
            generation: input.previous_generation,
            remainingMs: input.drain_seconds * 1000,
          };
          this.installStages.set(name, stage);
        } catch (error) {
          release(false);
          throw error;
        }
      }
      if (stage.previous !== previous)
        throw new Error("The serving generation changed during preparation");
      if (freeze && previous !== source)
        throw new Error("The policy generation changed before freeze");
      if (freeze && previous && !stage.resume) {
        signal.throwIfAborted();
        const old = this.isolatedLanes.get(previous);
        if (!old) throw new Error("Missing serving lanes");
        const resume = old.freezeDispatch();
        previous.inflight.installGate = {
          source: old.admissionIdentity,
          wait: (signal, deadline) => old.beforeAdmission(signal, deadline),
          config: async (orgId) => {
            if (orgId === undefined) return this.registry.deploymentConfig(name);
            if ((await this.enabledPlugins(orgId)).has(name)) {
              const effective = await this.effective.get(orgId, name);
              if (effective.ok) return effective.config;
            }
            throw new Error("The replacement is unavailable in this organization");
          },
        };
        stage.resume = () => {
          delete previous.inflight.installGate;
          resume();
        };
        this.predecessors.set(previous, {
          attemptId: input.id,
          generation: stage.generation,
          deadline: performance.now() + stage.remainingMs,
        });
      }
      const targets = previous ? (this.isolatedLanes.get(previous)?.warmTargets() ?? []) : [];
      if (stage.policy) {
        const limit = this.capacity().servingLanes;
        if (!this.laneDemand) throw new Error("Cannot read policy demand");
        let after: string | undefined;
        do {
          const page = await this.laneDemand.policyOrgs(name, limit + 1, after);
          for (const orgId of page) {
            if (targets.some((t) => t.orgId === orgId)) continue;
            targets.push({ orgId, mode: "org", count: 1 });
          }
          after = page.length > limit ? page.at(-1) : undefined;
          signal.throwIfAborted();
        } while (after);
      }
      const eligible = await confirm(stage.permit, targets);
      eligible.sort((a, b) => (a.orgId ?? "").localeCompare(b.orgId ?? ""));
      const targetsHash = createHash("sha256")
        .update(JSON.stringify([stage.configHash, eligible]))
        .digest("hex");
      return { stage, eligible, targetsHash };
    });
    const { stage, eligible, targetsHash } = await preparing.finally(resumeGroups);
    // Waiting for spare capacity must not serialize unrelated reconciliation or withdrawal.
    const total = eligible.reduce((sum, t) => sum + t.count, 0);
    if (!freeze && stage.lanes.warmStatus(eligible) < total) {
      // Preserve the serving snapshot while warming its replacement. Count only ready,
      // non-closing lanes on A. Temporary charges (e.g. a retiring child) can still
      // clear, so quota.atCapacity alone must never reject the attempt.
      // Node memory and engine launch limits are shared across plugins. Their
      // snapshots cannot establish a lasting shortage. The guard checks each launch.
      const serving = stage.previous
        ? this.isolatedLanes.get(stage.previous)?.warmTargets()
        : undefined;
      const retained = serving?.reduce((sum, t) => sum + t.count, 0) ?? 0;
      const missing = retained + total - this.capacity().servingLanes;
      if (missing > 0) throw new CutoverCapacityError(missing);
      await stage.lanes.prewarm(eligible, signal, "cutover");
    }
    if (
      signal.aborted ||
      this.stopping ||
      this.installStages.get(input.plugin) !== stage ||
      this.registry.current(input.plugin) !== stage.previous ||
      stage.lanes.warmStatus(eligible) !== total ||
      (freeze && stage.frozen !== targetsHash)
    )
      throw new Error("The staged capacity changed or could not be reserved");
    stage.frozen = targetsHash;
    return { permit: stage.permit, targetsHash };
  }

  stagedAttempts() {
    return [...this.installStages.values()].map((s) => s.permit);
  }

  discardInstall(permit: InstallWarmPermit) {
    return this.serial(async () => {
      if (this.installStages.get(permit.plugin)?.permit.attemptId === permit.attemptId)
        await this.discardStage(permit.plugin);
    });
  }

  private async discardStage(plugin: string) {
    const stage = this.installStages.get(plugin);
    if (!stage) return;
    this.installStages.delete(plugin);
    if (stage.previous) this.predecessors.delete(stage.previous);
    stage.resume?.();
    stage.release(false);
    await stage.instance.then(
      (i) => this.disposeQuietly(i, 0),
      () => {},
    );
  }

  private async eligibleWarmTargets(
    inst: ExtensionInstance,
    targets: readonly WarmLaneTarget[],
    signal: AbortSignal,
  ): Promise<WarmLaneTarget[]> {
    const check = this.isolatedWarmChecks.get(inst);
    const eligible: WarmLaneTarget[] = [];
    if (!check) return eligible;
    for (const target of targets) {
      if (signal.aborted) break;
      const allowed = await untilAborted(check(target.orgId), signal).catch(() => false);
      if (allowed && !signal.aborted) eligible.push(target);
    }
    return eligible;
  }

  private stopping = false;
  private readonly drainingRoutes = new WeakSet<Route>();
  private readonly drainingInstances = new Set<ExtensionInstance>();

  /** Fence old dispatch before registry listeners observe the replacement. */
  private switchGeneration(
    inst: ExtensionInstance,
    drainMs = this.drainMs(),
  ): ExtensionInstance | undefined {
    const previous = this.registry.current(inst.name);
    const lanes = previous && this.isolatedLanes.get(previous);
    const retained = previous && this.predecessors?.get(previous);
    const predecessor =
      retained?.publishedSha && retained.publishedSha === inst.sha256 ? retained : undefined;
    const graceful =
      previous &&
      lanes &&
      inst.isolated &&
      (predecessor ||
        (previous.confirmedForCutover() &&
          (previous.source !== "install" || previous.sha256 === inst.sha256)));
    if (predecessor && previous?.inflight.installGate)
      previous.inflight.installGate.target = new WeakRef(inst.inflight);
    this.isolatedLanes.get(inst)?.activate();
    const old = this.registry.activate(inst, () => {
      if (graceful) {
        const drain = this.drainIsolated(
          previous,
          lanes,
          predecessor?.deadline ?? performance.now() + drainMs,
        );
        const retired = drain
          .then(() => this.disposeQuietly(previous, 0))
          .finally(() => {
            this.isolatedAuthority.get(previous)?.abort();
            this.retiring.delete(previous);
          });
        this.retiring.set(previous, retired);
      } else if (previous) this.isolatedAuthority.get(previous)?.abort();
    });
    if (!old || !this.workersOpen) this.warmActivated(inst);
    return graceful ? undefined : old;
  }

  private async drainIsolated(
    inst: ExtensionInstance,
    lanes: IsolatedLanes,
    deadline: number,
  ): Promise<void> {
    if (!this.drainingInstances.has(inst)) {
      this.drainingInstances.add(inst);
      for (const route of inst.routes) this.drainingRoutes.add(route);
      inst.beginIsolatedDrain();
    }
    const left = Math.max(0, deadline - performance.now());
    await Promise.all([lanes.beginDrain(deadline), inst.inflight.drain(left)]);
    inst.inflight.abort();
    this.drainingInstances.delete(inst);
  }

  /** Start at the shutdown signal while HTTP, grant confirmation and broker resources still work. */
  async drainReplica(remainingMs: number): Promise<void> {
    this.stopping = true;
    this.stopStorageProbes.abort();
    const configuredMs = this.drainMs();
    const graceMs = Math.max(0, Math.min(configuredMs, remainingMs - 2000));
    const deadline = performance.now() + graceMs;
    const pending: Promise<void>[] = [];
    const stores: ExtensionInstance[] = [];
    for (const inst of new Set([...this.registry.all(), ...this.drainingInstances])) {
      const lanes = this.isolatedLanes.get(inst);
      if (this.storageGates.has(inst)) stores.push(inst);
      else if (lanes) pending.push(this.drainIsolated(inst, lanes, deadline));
    }
    if (pending.length && graceMs < configuredMs)
      this.log.warn("Isolated drain shortened by shutdown budget", {
        configuredMs,
        graceMs,
        remainingMs,
      });
    await Promise.all(pending);
    await Promise.all(
      stores.map((inst) =>
        this.drainIsolated(inst, this.isolatedLanes.get(inst) as IsolatedLanes, deadline),
      ),
    );
  }

  private startupReports?: Map<ExtensionInstance, { ready: () => number; report: () => void }>;
  private readonly startupPending = new Set<ExtensionInstance>();
  private startupWarmMs = CUTOVER_LANE_WARMUP_MS;

  private warmActivated(inst: ExtensionInstance): void {
    if (!this.isolatedLanes.has(inst) || this.storageGates.has(inst)) return;
    if (!this.workersOpen) this.startupPending.add(inst);
    else void this.prewarmAtStartup([inst], AbortSignal.timeout(STARTUP_LANE_WARMUP_MS));
  }

  /** A kernel started with the repository's test fixtures (`KERNEL_FIXTURE_TRUST`, tests only). */
  private fixtureTrust(): boolean {
    return this.options[KERNEL_FIXTURE_TRUST] !== undefined;
  }

  /**
   * Whether this activation is a repository test fixture: `KERNEL_FIXTURE_TRUST` is set (it has no
   * config, environment or CLI representation, {@link KERNEL_FIXTURE_TRUST}) and, unless it is
   * `true` (kernel tests), the revision is a config-declared source fixture or an install whose
   * digest the test pinned. A bootstrap or marketplace install in such a kernel is no fixture.
   */
  private fixtureRevision(a: Pick<Activation, "source" | "sha256">): boolean {
    const fixtures = this.options[KERNEL_FIXTURE_TRUST];
    if (fixtures === undefined) return false;
    if (fixtures === true) return true;
    return a.source === "config"
      ? fixtures.config
      : a.sha256 !== null && fixtures.installDigests.includes(a.sha256);
  }

  private isBrokeredStorage(provider: DesiredExtension) {
    if (provider.personalStorage) return true;
    return (
      revisionPlacementOf(provider, this.hostIsolation(), undefined, this.testPoints(provider.name))
        .decision.server.mode !== "full-access"
    );
  }

  private refreshStorageRequirement(desired: DesiredExtension[]) {
    this.assertProfile();
    const declared = this.declared();
    if (this.requiredStorage && declared.has(this.requiredStorage.name)) return;
    const inventory = desired.filter((d) => !declared.has(d.name));
    const candidates = storageCandidates(inventory);
    const name = electSingleProviders(candidates).owners.get(OBJECT_STORE_EXTENSION_POINT);
    this.trackInstalledStore(
      inventory.find((d) => d.name === name),
      inventory,
    );
  }

  private trackInstalledStore(
    provider: DesiredExtension | undefined,
    inventory: DesiredExtension[],
  ) {
    if (!provider?.required) {
      this.requiredStorage = undefined;
      return;
    }
    // Unless it is a test fixture revision, a required store that would run in process is refused
    // (activate), so it stays tracked and never becomes ready: storage fails closed.
    this.requiredStorage =
      this.fixtureRevision({ source: "install", sha256: provider.sha256 }) &&
      !this.isBrokeredStorage(provider)
        ? undefined
        : {
            name: provider.name,
            sha256: provider.sha256,
            mayBeNew:
              !provider.personalStorage &&
              provider.migratedSha === null &&
              !inventory.some((d) => d.blobStore === "object"),
          };
  }

  assertStorageReady() {
    this.assertProfile();
    const required = this.requiredStorage;
    if (!required) return;
    const current = this.registry.current(required.name);
    if (
      !current &&
      required.mayBeNew &&
      this.initialStorage?.name === required.name &&
      this.initialStorage.sha256 === required.sha256
    )
      return;
    if (
      this.closed ||
      this.stopping ||
      !current ||
      current.sha256 !== required.sha256 ||
      !this.storageGates.get(current)?.ready() ||
      (this.personalSlots && (!current.personalStorage || !this.personalSlots.confirmed())) ||
      this.grantEpoch.fresh() === undefined
    ) {
      if (!this.personalSlots && !this.config.get().extensionHost.isolation && !this.fixtureTrust())
        throw new Error(
          `Required object storage ${required.name} runs only in the isolated extension tier; configure extensionHost.isolation`,
        );
      if (this.storageReason === "approval")
        throw new Error(
          `Required object storage ${required.name} has no serving grant for its installed revision ${required.sha256}. Review it at /admin/plugins/pending. Upgrade required stores only through isolated cutover (#1919).`,
        );
      throw new Error(
        `Required object storage ${required.name} is unavailable (${this.storageReason}). Check revision approval, deployment config, login, migrations, lane capacity and S3 endpoint access.`,
      );
    }
  }

  private async prepareStorage(
    inst: ExtensionInstance,
    recover = false,
    startup?: AbortSignal,
    cold = false,
  ) {
    this.assertProfile();
    const gate = this.storageGates.get(inst);
    if (!gate) return;
    const start = performance.now();
    try {
      const lanes = this.isolatedLanes.get(inst);
      const check = this.isolatedWarmChecks.get(inst);
      if (!lanes || !check) throw new Error("Object storage registration is missing");
      this.grantEpoch.start();
      const preparing =
        !recover &&
        (!this.workersOpen || !!inst.personalStorage) &&
        !this.registry.current(inst.name);
      // A legacy supervisor can retire a worker but cannot prove idle liveness.
      if (!recover && inst.personalStorage && !this.personalSlots?.confirmed())
        await this.personalSlots?.checkControl();
      const controlEpoch = this.personalSlots?.controlEpoch();
      const controlLive = () =>
        !inst.personalStorage ||
        (this.personalSlots?.confirmed() && this.personalSlots.controlEpoch() === controlEpoch);
      let identity: string | undefined;
      const sameGrant = (observed: string) => {
        identity ??= observed;
        return identity === observed;
      };
      const timeout = this.reloadSetupTimeoutMs();
      const deadline = performance.now() + timeout;
      await gate.verify(
        lanes,
        async (signal) => {
          await this.grantEpoch.ensureFresh();
          if (!controlLive()) return false;
          const pass = startup || preparing ? { signal, preparing, sameGrant } : undefined;
          const required = this.requiredStorage;
          if (
            !cold ||
            !preparing ||
            !pass ||
            inst.personalStorage ||
            required?.name !== inst.name ||
            required.sha256 !== inst.sha256 ||
            identity !== undefined
          )
            return check(undefined, pass);

          // Only the initial check can bind this verifier. Never carry it into recovery.
          if (!(await check(undefined, pass)) || !identity || signal.aborted) return false;
          const bound = { ...pass, deadline, rechecked: false };
          this.coldStorage.set(inst, bound);
          signal.addEventListener(
            "abort",
            () => {
              if (this.coldStorage.get(inst) === bound) this.coldStorage.delete(inst);
            },
            { once: true },
          );
          return true;
        },
        timeout,
        // abort-any(rare): one per local storage verification
        AbortSignal.any([
          this.abort.signal,
          this.stopStorageProbes.signal,
          ...(this.profile ? [this.profile.signal] : []),
          ...(startup ? [startup] : []),
        ]),
      );
      this.assertProfile();
      if (!gate.ready() || !controlLive() || this.closed || this.stopping)
        throw new Error("Object storage generation is unavailable");
    } catch (error) {
      this.log.error("Object storage readiness failed", {
        plugin: inst.name,
        revision: inst.sha256,
        replica: this.status.replicaId,
        roles: this.config.get().roles,
        phase: recover ? "revalidate" : "prepare",
        elapsedMs: Math.round(performance.now() - start),
        reason: errMsg(error),
      });
      if (!recover) await this.disposeQuietly(inst, 0);
      throw error;
    }
  }

  /** Both bootstrap passes share one budget. No lifecycle lock is held while waiting for lanes. */
  async warmBeforeServing(stop: AbortSignal): Promise<void> {
    const started = performance.now();
    // abort-any(rare): once per bootstrap pass
    const signal = AbortSignal.any([
      stop,
      this.startupWarmMs > 0
        ? AbortSignal.timeout(Math.ceil(this.startupWarmMs))
        : AbortSignal.abort(),
    ]);
    while (this.startupPending.size && !signal.aborted) {
      const pending = [...this.startupPending];
      this.startupPending.clear();
      await this.prewarmAtStartup(pending, signal);
    }
    if (signal.aborted && !stop.aborted && this.startupPending.size) {
      this.log.warn("Isolated startup collection timed out", { pending: this.startupPending.size });
      this.startupPending.clear();
    }
    this.startupWarmMs = Math.max(0, this.startupWarmMs - (performance.now() - started));
    // Lifecycle reconciliation is best effort. Re-read committed intent before opening service.
    if (this.installLoader && (this.personalSlots || this.hostIsolation() !== "not_configured"))
      this.refreshStorageRequirement(await untilAborted(this.installLoader.desired(), stop));
    if (
      this.initialStorage &&
      (await untilAborted(this.installs.hasStoredDeploymentConfig(this.initialStorage.name), stop))
    )
      this.initialStorage = undefined;
    const store = this.requiredStorage && this.registry.current(this.requiredStorage.name);
    if (store) await this.prepareStorage(store, true, stop);
    this.assertStorageReady();
  }

  private async prewarmAtStartup(
    instances: ExtensionInstance[],
    budget: AbortSignal,
  ): Promise<void> {
    const store = this.laneDemand;
    if (!store) return;
    const started = performance.now();
    // abort-any(rare): one advisory deadline across revisions, including admission checks
    const read = AbortSignal.any([
      budget,
      this.abort.signal,
      AbortSignal.timeout(STARTUP_LANE_WARMUP_MS),
    ]);
    const plans: WarmPlan[] = [];
    for (const inst of instances) {
      const lanes = this.isolatedLanes.get(inst);
      if (lanes && this.registry.current(inst.name) === inst)
        plans.push({
          inst,
          lanes,
          policy: inst.hooks?.some((h) => h.mode === "policy") ?? false,
          requested: 0,
          skipped: 0,
          failed: false,
          candidates: [],
          allocated: [],
        });
    }
    plans.sort(
      (a, b) => Number(b.policy) - Number(a.policy) || a.inst.name.localeCompare(b.inst.name),
    );
    const limit = this.capacity().servingLanes;
    const current = (p: WarmPlan) =>
      !this.closed &&
      !this.stopping &&
      !p.inst.signal.aborted &&
      this.registry.current(p.inst.name) === p.inst;
    // This replica's serving status commit advances the epoch (0244). A cached
    // read can predate it and let the next poll invalidate our own launch check.
    const refresh = Promise.all([
      this.refreshDemandReplicaCount(),
      this.grantEpoch.refreshAfterCommit(),
    ]);
    const epoch = await untilAborted(refresh, read).then(
      ([, value]) => value,
      () => undefined,
    );
    await warmBatch(plans, read, async (p) => {
      if (epoch === undefined) {
        p.failed = true;
        return;
      }
      const { inst, lanes } = p;
      const check = this.isolatedWarmChecks.get(inst);
      if (!check || !current(p)) return;
      const seen = new Set<string | undefined>();
      const collect = async (samples: LaneDemandSample[]) => {
        const loads = new Map(
          samples.map((s) => [s.orgId, Math.max(s.demand.unary, s.demand.stream)]),
        );
        const targets = lanes
          .startupWarmTargets(samples, this.demandReplicaCount)
          .filter((t) => t.count > 0 && !seen.has(t.orgId));
        const eligible = new Set<WarmLaneTarget>();
        await warmBatch(targets, read, async (t) => {
          if (!current(p)) return;
          seen.add(t.orgId);
          try {
            if (p.policy && t.orgId) {
              const org = t.orgId;
              const config = await untilAborted(
                withOrgScope(org, () => this.effective.get(org, inst.name)),
                read,
              );
              if (!config.ok) {
                p.skipped++;
                return;
              }
            }
            if (read.aborted || !current(p)) return;
            if (await untilAborted(check(t.orgId), read)) eligible.add(t);
            else p.skipped++;
          } catch {
            p.failed = true;
          }
        });
        for (const t of targets)
          if (eligible.has(t)) {
            const load = loads.get(t.orgId) ?? 0;
            const tier = p.policy && t.mode === "org" ? (load > 0 ? "recent" : "seed") : "ordinary";
            p.candidates.push({ target: t, tier, load });
            p.requested += t.count;
          }
      };
      try {
        const samples = await untilAborted(
          store.read(inst.name, inst.sha256 ?? inst.entryUrl, limit, p.policy),
          read,
        ).catch(() => {
          p.failed = true;
          return [];
        });
        await collect(samples);
        let after: string | undefined;
        while (p.policy && current(p) && !read.aborted && p.candidates.length <= limit) {
          const page = await untilAborted(store.policyOrgs(inst.name, limit + 1, after), read);
          await collect(
            page.map((orgId) => ({ mode: "org", orgId, demand: { unary: 0, stream: 0 } })),
          );
          if (page.length <= limit || page.at(-1) === after) break;
          after = page.at(-1);
        }
      } catch {
        p.failed = true;
      }
    });
    const readExpired = read.aborted;
    // Freeze the pass before the first launch. One lane per group per round, policy first.
    let spare = limit;
    for (const [inst, prior] of this.startupReports ?? []) {
      if (this.registry.current(inst.name) === inst) spare -= prior.ready();
    }
    // Stable revision order breaks ties. Each revision gets one group per turn in
    // each policy tier. Deployment demand competes by load with all ordinary groups.
    const ordered = (["recent", "seed", "ordinary"] as const).flatMap((tier) =>
      plans
        .flatMap((p) =>
          p.candidates
            .filter((c) => c.tier === tier)
            .map(({ target: t, load }, turn) => ({ p, t, slot: { ...t, count: 0 }, turn, load })),
        )
        .sort((a, b) => (tier === "ordinary" ? b.load - a.load : a.turn - b.turn)),
    );
    for (let round = 0; spare > 0 && round < limit; round++) {
      for (const { p, t, slot } of ordered) {
        if (!spare || budget.aborted) break;
        if (!current(p) || round >= t.count) continue;
        if (!slot.count) p.allocated.push(slot);
        slot.count++;
        spare--;
      }
    }
    await warmBatch(ordered, budget, async ({ p, slot }) => {
      if (!slot.count || !current(p)) return;
      // abort-any(rare): one lifetime per allocated startup group
      const signal = AbortSignal.any([budget, p.inst.signal, this.abort.signal]);
      await p.lanes.prewarm([slot], signal, "prewarm").catch(() => false);
    });
    for (const p of plans) {
      if (!current(p)) continue;
      const { inst, lanes, requested, skipped, allocated } = p;
      const timeout = budget.aborted;
      const failed = p.failed || readExpired;
      const count = () => lanes.warmStatus(allocated);
      const report = () => {
        if (!current(p)) return;
        const ready = count();
        const reason = timeout
          ? "timeout"
          : failed
            ? "read_failed"
            : ready < requested
              ? "shortfall"
              : "ready";
        new IsolationObserver(inst.name, inst.revisionKey, this.orgLabels.label).startupWarmup(
          reason,
        );
        if (reason !== "ready" || skipped)
          this.log.warn(
            reason === "ready"
              ? "Isolated startup groups skipped"
              : "Isolated startup prewarm degraded",
            {
              plugin: inst.name,
              reason,
              requested,
              ready,
              skipped,
              groups: allocated.length,
              omittedGroups: p.candidates.length - allocated.length,
              elapsedMs: Math.round(performance.now() - started),
            },
          );
      };
      if (this.startupReports) this.startupReports.set(inst, { ready: count, report });
      else report();
    }
  }

  private withdrawCutoverInstance(previous: ExtensionInstance): void {
    if (this.registry.current(previous.name) !== previous) return;
    this.isolatedAuthority.get(previous)?.abort();
    this.registry.deactivate(previous.name);
    this.retire(previous);
  }

  private stopUnsafeCutover(plugin: string): void {
    const cutover = this.isolatedCutovers.get(plugin);
    if (!cutover) return;
    cutover.stop.abort();
    if (cutover.candidate) this.isolatedLanes.get(cutover.candidate)?.revokeOrg();
    this.withdrawCutoverInstance(cutover.previous);
  }

  /** Withdraw before queuing the existing lifecycle bookkeeping and dependency cascade. */
  withdrawDisabledCutover(plugin: string): void {
    const pending = this.isolatedCutovers.get(plugin);
    if (!pending) return;
    this.cancelWarmCutover(plugin);
    this.stopUnsafeCutover(plugin);
    this.withdrawnCutovers.set(plugin, pending.previous);
  }

  private fenceUnconfirmedCutovers(): void {
    for (const [plugin, { previous }] of this.isolatedCutovers)
      if (!previous.confirmedForCutover()) this.stopUnsafeCutover(plugin);
  }

  private async setupReplacement(
    spec: InstanceSpec,
    timeoutMs?: number,
    admission?: AdmissionLeaseState,
    drainMs?: number,
  ): Promise<ExtensionInstance> {
    const previous = this.registry.current(spec.manifest.name);
    if (spec.isolated?.personalStorage) {
      // The pair has exactly one serving slot. Withdraw before draining and never
      // publish a fallback if disposal, re-registration or the new probe fails.
      if (!this.personalSlots) throw new Error("Missing personal storage slots");
      if (previous) {
        const lanes = this.isolatedLanes.get(previous);
        const graceful = previous.sha256 === spec.sha256 && previous.confirmedForCutover();
        this.registry.deactivate(previous.name);
        this.storageGates.get(previous)?.lost();
        try {
          if (graceful && lanes)
            await this.drainIsolated(
              previous,
              lanes,
              performance.now() + (drainMs ?? this.drainMs()),
            );
        } finally {
          this.isolatedAuthority.get(previous)?.abort();
          await this.disposeQuietly(previous, 0);
        }
      }
      this.personalSlots.assertRetired();
      this.assertProfile();
      if (this.closed || this.stopping) throw new Error("plugin host is closed");
      return this.setup(spec, timeoutMs, admission);
    }
    // The install pointer has already moved. The old SHA has no warm-up grace.
    if (
      previous?.isolated &&
      ((previous.source === "install" && previous.sha256 !== spec.sha256) ||
        !previous.confirmedForCutover())
    )
      this.withdrawCutoverInstance(previous);
    return this.setup(spec, timeoutMs, admission);
  }

  private async beginWarmCutover(spec: InstanceSpec): Promise<IsolatedCutover | undefined> {
    const name = spec.manifest.name;
    const previous = this.registry.current(name);
    if (!spec.isolated || !previous?.isolated || !previous.confirmedForCutover()) return;
    if (previous.source === "install" && previous.sha256 !== spec.sha256) return;
    const old = this.isolatedLanes.get(previous);
    const checkOld = this.isolatedWarmChecks.get(previous);
    const targets = old?.warmTargets();
    if (!checkOld || !targets?.length) return;
    const cutover: IsolatedCutover = {
      previous,
      targets,
      withdrawnOrgs: new Set(),
      stop: new AbortController(),
      cancelled: false,
    };
    this.isolatedCutovers.set(name, cutover);
    // abort-any(rare): once per revision cutover
    const signal = AbortSignal.any([
      this.abort.signal,
      cutover.stop.signal,
      AbortSignal.timeout(STARTUP_LANE_WARMUP_MS),
    ]);
    if (!(await untilAborted(checkOld(), signal).catch(() => false)) && !cutover.cancelled)
      this.stopUnsafeCutover(name);
    return cutover;
  }

  /** Wait for serving capacity after setup releases the lifecycle queue. */
  private async prewarmCutover(reload: PreparedReload, cutover: IsolatedCutover): Promise<boolean> {
    const next = reload.instance;
    const lanes = this.isolatedLanes.get(next);
    if (!lanes || cutover.stop.signal.aborted) return false;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), CUTOVER_LANE_WARMUP_MS);
    timer.unref();
    // abort-any(rare): once per revision cutover
    const signal = AbortSignal.any([
      this.abort.signal,
      cutover.previous.signal,
      next.signal,
      cutover.stop.signal,
      timeout.signal,
    ]);
    try {
      const eligible = await this.eligibleWarmTargets(next, cutover.targets, signal);
      await lanes.prewarm(
        eligible.filter(({ orgId }) => orgId === undefined || !cutover.withdrawnOrgs.has(orgId)),
        signal,
        "cutover",
      );
      if (!cutover.previous.confirmedForCutover() && !cutover.cancelled)
        this.stopUnsafeCutover(next.name);
      return timeout.signal.aborted && !cutover.stop.signal.aborted;
    } finally {
      clearTimeout(timer);
    }
  }

  private cancelWarmCutover(plugin: string): void {
    const pending = this.isolatedCutovers.get(plugin);
    if (!pending) return;
    pending.cancelled = true;
    pending.stop.abort();
    if (pending.candidate) this.isolatedLanes.get(pending.candidate)?.revokeOrg();
  }

  private async finishWarmReload(
    reload: PreparedReload,
    cutover: IsolatedCutover,
    drainMs: number,
  ): Promise<ExtensionInstance> {
    const next = reload.instance;
    try {
      const cold = await this.prewarmCutover(reload, cutover);
      return await this.serial(async () => {
        if (cutover.cancelled)
          throw new StagedReloadInterrupted("The staged extension reload was cancelled");
        const checkNext = this.isolatedWarmChecks.get(next);
        // abort-any(rare): once per revision cutover
        const signal = AbortSignal.any([
          this.abort.signal,
          next.signal,
          AbortSignal.timeout(STARTUP_LANE_WARMUP_MS),
        ]);
        const granted = !checkNext || (await untilAborted(checkNext(), signal).catch(() => false));
        const current = this.registry.current(next.name);
        if (
          cutover.cancelled ||
          this.specs.get(next.name) !== reload.original ||
          (current && current !== cutover.previous)
        )
          throw new StagedReloadInterrupted("The staged extension reload was superseded");
        if (!granted) throw new Error("The isolated replacement grant could not be confirmed");
        this.assertReloadDependencies(reload.spec);
        if (cold && current === cutover.previous) {
          new IsolationObserver(
            next.name,
            next.revisionKey,
            this.orgLabels.label,
          ).cutoverColdFallback();
          this.log.warn("Isolated cutover reached its prewarm deadline", {
            plugin: next.name,
            waitMs: CUTOVER_LANE_WARMUP_MS,
          });
        }
        this.isolatedCutovers.delete(next.name);
        const inst = await this.publishReload(reload, drainMs);
        await this.cascade(inst.manifest.provides, drainMs);
        return inst;
      });
    } catch (err) {
      if (this.registry.current(next.name) !== next) await this.disposeQuietly(next, 0);
      throw err;
    } finally {
      if (this.isolatedCutovers.get(next.name) === cutover) this.isolatedCutovers.delete(next.name);
    }
  }

  /**
   * Retires a replaced instance in the background (draining in-flight calls, at most
   * `extensionHost.drainSeconds`) without blocking this replica's later lifecycle operations.
   * close() waits for them (at most lifecycleWaitMs).
   */
  private retire(old: ExtensionInstance): void {
    const p = this.disposeQuietly(old, this.drainMs()).finally(() => {
      this.retiring.delete(old);
      this.log.info("previous plugin instance retired", {
        plugin: old.name,
        generation: old.generation,
      });
    });
    this.retiring.set(old, p);
  }

  /** Records the config-declared plugins' manifests and permission sets (not the installs). */
  private noteDeclared(manifests: ExtensionManifest[], sets: Map<string, PermissionSet>): void {
    for (const m of manifests) {
      const source = this.sourceOf(m.name);
      if (source !== "config") continue;
      const set = sets.get(m.name) as PermissionSet;
      this.declaredInfo.set(m.name, {
        source,
        manifest: m,
        set,
        facts: declaredRevisionFacts(m, set, this.declaredIsolation.get(m.name)),
      });
    }
  }

  /**
   * 配置声明的插件（含待批准、待配置而未加载的）：权限集合（{@link computePermissionSet}）、
   * 部署配置此刻是否合法（按清单的 deployment schema 校验启动配置）。按导入顺序。
   */
  declaredPlugins(): DeclaredExtensionInfo[] {
    return [...this.declaredInfo].map(([name, d]) => {
      const schema = d.manifest.config?.deployment;
      return {
        name,
        source: d.source,
        version: d.manifest.version,
        permissions: d.set,
        configurable: schema !== undefined,
        configValid:
          this.configValidity.get(name) ??
          (extensionFileIssues(this.config.extensionFiles, name, schemaFields(schema)).length ===
            0 &&
            (!schema || parseLoadGate(schema, this.extensionConfig[name] ?? {}).success)),
        displayName: this.declaredDisplayNames.get(name) ?? null,
        provides: extensionPointRefs(d.manifest.provides),
        facts: d.facts,
      };
    });
  }

  /**
   * 在本副本加载此刻能加载的待定配置声明插件（批准之后，或运行中加载失败后的重试），见 {@link converge}。
   * 与 unload / reload 串行。返回本次加载的插件名。
   */
  activatePending(): Promise<string[]> {
    return this.serial(() => this.activatePendingNow());
  }

  revokeIsolatedInvocations(scope: IsolatedRevocation): void {
    this.isolatedGrants.revoke(scope);
    for (const [name, stage] of this.installStages)
      if (!scope.plugin || name === scope.plugin) stage.lanes.revokeOrg(scope.orgId);
    for (const [plugin, cutover] of this.isolatedCutovers) {
      if (scope.plugin !== undefined && scope.plugin !== plugin) continue;
      if (scope.orgId === undefined) this.stopUnsafeCutover(plugin);
      else this.withdrawCutoverOrg(cutover, scope.orgId);
    }
    for (const instance of new Set([...this.registry.all(), ...this.drainingInstances])) {
      if (scope.plugin !== undefined && scope.plugin !== instance.name) continue;
      if (scope.orgId === undefined) this.storageGates.get(instance)?.lost();
      instance.fenceNetwork(scope.orgId);
      this.isolatedLanes.get(instance)?.revokeOrg(scope.orgId);
    }
  }

  /**
   * A committed grant revocation (the local fence after the commit, or a sibling's hint): this
   * replica's leases of the plugin revalidate now (plan task 1.3e).
   */
  fenceRevocation(plugin: string): Promise<void> {
    this.stopUnsafeCutover(plugin);
    return this.revisionLeases.fence(plugin);
  }

  private withdrawCutoverOrg(cutover: IsolatedCutover, orgId: string): void {
    if (
      !cutover.targets.some((target) => target.orgId === orgId) ||
      cutover.withdrawnOrgs.has(orgId)
    )
      return;
    cutover.withdrawnOrgs.add(orgId);
    if (cutover.candidate) this.isolatedLanes.get(cutover.candidate)?.revokeOrg(orgId);
  }

  /** Staged lanes have no invocation lease yet, so check their org targets on epoch changes too. */
  private async recheckCutoverOrgs(onlyOrg?: string): Promise<void> {
    const epoch = this.grantEpoch.fresh();
    if (epoch === undefined) return;
    for (const [plugin, cutover] of this.isolatedCutovers) {
      const checked = cutover.candidate ?? cutover.previous;
      const check = this.isolatedWarmChecks.get(checked);
      if (!check) continue;
      for (const { orgId } of cutover.targets) {
        if (
          orgId === undefined ||
          (onlyOrg !== undefined && onlyOrg !== orgId) ||
          cutover.withdrawnOrgs.has(orgId) ||
          cutover.stop.signal.aborted
        )
          continue;
        // abort-any(rare): once per epoch recheck during a cutover
        const signal = AbortSignal.any([
          cutover.stop.signal,
          AbortSignal.timeout(STARTUP_LANE_WARMUP_MS),
        ]);
        const allowed = await untilAborted(check(orgId), signal).catch(() => undefined);
        if (this.grantEpoch.fresh() !== epoch) return;
        if (
          allowed === false &&
          !cutover.stop.signal.aborted &&
          (this.isolatedCutovers.get(plugin) === cutover ||
            (cutover.candidate === checked && this.registry.current(plugin) === checked))
        )
          this.revokeIsolatedInvocations({ plugin, orgId });
      }
    }
  }

  /** The revocation decisions this replica's leases computed for a plugin's instances. */
  revocationDecisions(plugin: string): LeaseState[] {
    // the computed decisions of every instance of the plugin on this replica
    return this.revisionLeases.statesOf(plugin);
  }

  /**
   * Whether every instance of the plugin on this replica (only the one with package `sha256` when
   * given) may still use `key`, on its permission lease (`RevisionLeases.check`: true with no
   * instance, since nothing of it can then be dispatched here; fails closed). The kernel bridge's
   * browser kill check (plan task 1.5b).
   */
  checkRevisionKey(plugin: string, key: string, sha256?: string): boolean | Promise<boolean> {
    return this.revisionLeases.check(plugin, key, sha256);
  }

  refreshIsolatedOrgIntent(orgId?: string): Promise<void> {
    return Promise.all([
      this.isolatedGrants.refreshOrgIntent(orgId),
      this.recheckCutoverOrgs(orgId),
    ]).then(() => {});
  }

  revalidateIsolatedInvocations(): Promise<void> {
    return this.isolatedGrants.revalidate();
  }

  /**
   * Publish approved policy expectations before doing work that might leave a handler temporarily
   * unavailable. Re-read after activation, which may have persisted new permission approvals.
   */
  converge(periodic = false): Promise<void> {
    return this.serial(async () => {
      this.assertProfile();
      const retryStatus = [...this.failedStatusWrites.values()];
      const loader = this.installLoader;
      const desired = (await loader?.desired()) ?? [];
      this.assertProfile();
      await this.refreshPolicyExpectations(desired);
      await this.activatePendingNow();
      if (loader) {
        this.refreshStorageRequirement(desired);
        await this.applyInstalls(loader, desired, false);
        if (this.pendingActivations.size > 0) await this.activatePendingNow();
      }
      for (const inst of this.registry.all()) {
        const gate = this.storageGates.get(inst);
        if (gate && (periodic || !gate.ready()))
          await this.prepareStorage(inst, true).catch(() => {});
      }
      for (const status of retryStatus) {
        if (this.failedStatusWrites.get(status.plugin) === status) await this.persistStatus(status);
      }
      await this.refreshPolicyExpectations(desired);
    });
  }

  /**
   * Policy expectations follow the grants and deployment state for every execution tier: the
   * mounts the live grant of each desired install's and config-declared extension's revision serves
   * (`permissions.hooks.policy:<mount>`).
   */
  private async refreshPolicyExpectations(desired: readonly DesiredExtension[]) {
    const db = kernelDb(this.deps.db);
    // the desired revisions, and the ones live replicas still serve (an upgrade waiting for
    // review keeps serving the old one, whose policy hooks stay expected)
    // (only for a plugin the deployment still wants: a disabled one stops being expected at once)
    const wanted = new Set([...this.declaredInfo.keys(), ...desired.map((d) => d.name)]);
    const revisions = [
      ...[...this.declaredInfo.values()].map((d) => d.facts.revision),
      ...desired.map((d) => ({ plugin: d.name, version: d.version, sha512: d.sha512 })),
      ...(await revisionsLiveReplicasServe(db)).filter((r) => wanted.has(r.plugin)),
    ].flatMap((r) => (r.sha512 === null ? [] : [{ ...r, sha512: r.sha512 }]));
    const keys = await servingKeysOf(db, revisions);
    const next = new Map<string, Set<string>>();
    for (const r of revisions) {
      for (const key of keys.get(revisionKey(r)) ?? []) {
        if (!key.startsWith(POLICY_HOOK_KEY_PREFIX)) continue;
        const mounts = next.get(r.plugin) ?? new Set<string>();
        mounts.add(key.slice(POLICY_HOOK_KEY_PREFIX.length));
        next.set(r.plugin, mounts);
      }
    }
    this.policyExpected = new Map([...next].map(([name, mounts]) => [name, [...mounts].sort()]));
  }

  /**
   * Plugins that deployment state expects to run `policy` hooks on the mount point (M-1): enabled and
   * approved, with the mount in `permissions.policyHooks`. In-process, no I/O (see
   * {@link refreshPolicyExpectations}); the hook registry fails calls closed for those not loaded here.
   */
  expectedPolicy(mount: string): string[] {
    return [...this.policyExpected].flatMap(([name, mounts]) =>
      mounts.includes(mount) ? [name] : [],
    );
  }

  /**
   * The pending config-declared plugins ({@link pendingActivations}): reads their grants again and
   * decides each by the start's rules ({@link planAdmission}, plus "a required capability has a
   * live provider now"). One that can load goes through the start's load (deployment config,
   * migrations, setup within `extensionHost.reloadSetupTimeoutSeconds`); a failure is only
   * recorded as failed and retried later (T13 → T14 handoff); one still blocked by a dependency is
   * recorded as pending / dependency. Repeats until nothing changes (loading one may admit its
   * dependents), then cascades to the dependents of the newly provided capabilities (as
   * {@link reload} does).
   */
  private async activatePendingNow(): Promise<string[]> {
    if (this.pendingActivations.size === 0) return [];
    // each pending declaration's grant, read again (a bootstrap approval may have granted it)
    for (const [name, a] of this.pendingActivations) {
      const facts = this.declaredInfo.get(name)?.facts;
      if (facts) a.grant = await this.admissionOf(facts);
    }
    const activated: string[] = [];
    /** 本次已经试过且失败的：同一次不再重试（下一次 converge 再试）。 */
    const failedNow = new Set<string>();
    for (let progress = true; progress; ) {
      progress = false;
      for (const [name, a] of [...this.pendingActivations]) {
        if (this.closed) throw new Error("plugin host is closed");
        if (failedNow.has(name)) continue;
        const decision = this.decidePending(name, a);
        if (decision.action === "pending") {
          await this.stillPending(a, decision.pending);
          continue;
        }
        this.pendingActivations.delete(name);
        this.dropPending(name);
        try {
          await this.activate({ ...a, decision, fatal: false }, this.reloadSetupTimeoutMs());
        } catch (e) {
          if (this.closed) throw e;
          // 配置声明的插件迁移 / setup 出错时 activate 抛错（启动时内核失败）；运行中只记 failed
          this.log.error("approved plugin not loaded", { plugin: name, err: e });
          await this.writeStatus({
            plugin: name,
            version: a.manifest.version,
            sha256: a.sha256,
            source: a.source,
            state: "failed",
            reason: "setup_failed",
            detail: errMsg(e),
          });
        }
        if (this.registry.current(name)) {
          activated.push(name);
          progress = true;
          this.log.info("approved plugin loaded", { plugin: name });
        } else {
          // a failed load (migration, setup) or one waiting for config: kept, retried by the next
          // converge (not again in this one)
          if (!this.pendingActivations.has(name)) this.pendingActivations.set(name, a);
          failedNow.add(name);
        }
      }
    }
    if (activated.length > 0) {
      await this.cascade(
        activated.flatMap((n) => this.registry.current(n)?.manifest.provides ?? []),
        this.drainMs(),
        new Set(activated),
      );
    }
    return activated;
  }

  /**
   * The admission of a pending extension now: its own grant ({@link Activation.grant}), the running
   * extensions (other instances of the same name aside: an upgrade is decided by its own grant)
   * keeping theirs; a required extension point without a running provider leaves it pending
   * (dependency). `providers` maps an extension point to the install records that declare it but
   * did not take effect (for `blockedBy`).
   */
  private decidePending(
    name: string,
    a: Activation,
    providers: Map<ExtensionPointRef, string[]> = this.installProvides,
  ): ApprovalDecision {
    const loaded = this.registry.all().filter((i) => i.name !== name);
    const grants = new Map<string, AdmissionGrant>([
      ...loaded.map((i) => [i.name, SERVING] as const),
      [name, a.grant] as const,
    ]);
    const decision = planAdmission([...loaded.map((i) => i.manifest), a.manifest], grants).find(
      (d) => d.plugin === name,
    ) as ApprovalDecision;
    if (decision.action === "pending") return decision;
    const provided = new Set(loaded.flatMap((i) => [...i.provided.keys()]));
    const missing = (a.manifest.requires ?? []).filter((c) => !provided.has(c));
    if (missing.length === 0) return decision;
    return {
      plugin: name,
      action: "pending",
      pending: {
        plugin: name,
        version: a.manifest.version,
        reason: "dependency",
        blockedBy: missing.map((extensionPoint) => ({
          extensionPoint,
          providers: [
            ...new Set([
              ...[...this.pendingActivations.values()]
                .filter((p) => p.manifest.provides.includes(extensionPoint))
                .map((p) => p.manifest.name),
              ...(providers.get(extensionPoint) ?? []).filter((n) => n !== name),
            ]),
          ],
        })),
      },
    };
  }

  /**
   * A pending plugin that still cannot load: when its reason changed (approved, now only blocked
   * by a dependency) its pending entry and replica status are updated.
   */
  private async stillPending(a: Activation, p: PendingExtension): Promise<void> {
    const at = this.pendingPlugins.findIndex((x) => x.plugin === p.plugin);
    const before = at >= 0 ? this.pendingPlugins[at] : undefined;
    if (at >= 0) this.pendingPlugins[at] = p;
    else this.pendingPlugins.push(p);
    if (before?.reason === p.reason && before.status === p.status) return;
    const reason = pendingReasonOf(p);
    await this.writeStatus({
      plugin: p.plugin,
      version: a.manifest.version,
      sha256: a.sha256,
      source: a.source,
      state: "pending",
      reason,
      detail: p.detail ?? null,
    });
  }

  /** 插件的来源（导入过的；未知返回 undefined）。 */
  sourceOf(plugin: string): ExtensionSource | undefined {
    return this.sources.get(plugin)?.source;
  }

  /** 配置声明的插件名 → 来源（安装包不能与它们重名）。 */
  declared(): Map<string, ExtensionSource> {
    return this.registry.declared();
  }

  /**
   * Extensions enabled in the org: the org intent projection
   * (required bootstrap plugins, builtin plugins' extensions; see `enabled.ts`); queried every
   * time, not cached.
   * Cost (M-4): hooks call this on every run, so one PG query per model attempt and per tool call.
   * Acceptable for now; if a cache is ever added, give it a short TTL so an org disabling a plugin
   * takes effect quickly.
   */
  async enabledPlugins(orgId: string): Promise<Set<string>> {
    return queryEnabledPlugins(this.deps.db, orgId);
  }

  private get loadDeps(): LoadDeps {
    return {
      kernel: this.deps,
      routeCeilings: () => this.config.get().extensionHost.routes,
      objectStore: () =>
        this.registry
          .list("object-store")
          .find((entry) => entry.capability === OBJECT_STORE_EXTENSION_POINT)?.impl as
          | ObjectStore
          | undefined,
      nextGeneration: (name) => {
        const g = (this.generations.get(name) ?? 0) + 1;
        this.generations.set(name, g);
        return g;
      },
      imports: this.imports,
    };
  }

  /**
   * The `extension-db-login-changed` hint: this replica's pools of the extension open new
   * connections with the promoted password; the old pools drain as their sessions finish.
   */
  refreshExtensionDbLogin(name: string, revision: number): void {
    for (const pool of this.dbPools.get(name) ?? []) {
      pool.refresh(revision).catch((err: unknown) => {
        this.log.warn("cannot refresh the extension database login", { plugin: name, err });
      });
    }
  }

  /** A `ctx.db` pool that follows the extension's login rotations (hint and `28P01`). */
  private openExtensionDb(identity: ExtensionDbConnection, name: string) {
    return extensionDbPool(
      identity,
      name,
      this.config.get().db,
      (err) => this.log.warn("extension database pool error", { plugin: name, err }),
      this.dbCredentials(name),
    );
  }

  /** The rotation source of one extension's pool, tracked for the hint once used. */
  private dbCredentials(name: string): ExtensionDbCredentials {
    return {
      candidates: () => this.dbIdentity.candidates(name),
      recovery: this.credentialRecovery(name),
      track: (pool) => {
        let pools = this.dbPools.get(name);
        if (!pools) {
          pools = new Set();
          this.dbPools.set(name, pools);
        }
        pools.add(pool);
        return () => {
          pools.delete(pool);
          if (pools.size === 0 && this.dbPools.get(name) === pools) this.dbPools.delete(name);
        };
      },
    };
  }

  /**
   * The bounds of the `28P01` path for `name` on this replica: one recovery per 30 s with jitter
   * (past it the extension is noted degraded in this replica's status), and when neither password
   * works one owed reconcile that re-asserts the verifier (deduplicated by generation).
   */
  credentialRecovery(name: string): ExtensionCredentialRecovery {
    return {
      admit: () => this.credentialRecoveries.admit(name),
      degraded: () => {
        if (this.degradedLogins.has(name)) return;
        this.degradedLogins.add(name);
        this.log.warn("extension database login refused again within the recovery bound", {
          plugin: name,
        });
        this.status.note(name, DB_LOGIN_DEGRADED).catch(() => {});
      },
      exhausted: async () => {
        try {
          if (await this.dbLogins?.oweVerifierReassert(name)) {
            this.log.warn("extension database login refused both passwords; reconcile owed", {
              plugin: name,
            });
          }
        } catch (err) {
          this.log.warn("cannot owe the extension database login reconcile", { plugin: name, err });
        }
      },
      recovered: () => {
        if (!this.degradedLogins.delete(name)) return;
        this.status.clearNote(name, DB_LOGIN_DEGRADED).catch(() => {});
      },
    };
  }

  // Recheck the exact bytes at every start, including reloads and staged upgrades.
  // A full-access grant, pin-only exception or ordinary npm source is insufficient.
  private async devicePublisherFor(spec: InstanceSpec, staging: boolean) {
    const { name, version } = spec.manifest;
    if (!deviceBrokerName(name)) return;
    if (
      spec.source === "config" &&
      spec.isolated &&
      this.options[KERNEL_ISOLATION_TEST_SEAMS]?.admission?.[name]?.deviceProviderFixture === true
    )
      return { plugin: name, version, revision: spec.sha256 ?? spec.entryUrl };
    const loader = this.installLoader;
    const sha256 = spec.sha256;
    if (spec.source !== "install" || !loader?.tier || !sha256)
      throw new Error("A device broker requires a verified official archive.");
    let target = (await loader.desired()).find(
      (d) => d.name === name && d.version === version && d.sha256 === sha256,
    );
    if (!target && staging && spec.isolated) {
      // A staged successor is not yet the desired installation. Verify the
      // catalog revision by its immutable archive identity before warming it.
      const row = await kernelDb(this.deps.db)
        .selectFrom("catalog_item_versions as v")
        .innerJoin("catalog_items as i", "i.id", "v.item_id")
        .innerJoin("extension_packages as p", "p.sha256", "v.extension_sha256")
        .select([
          "i.id",
          "i.marketplace_id",
          "i.package_name",
          "v.source",
          "v.integrity",
          "v.source_detail",
          "p.sha512",
        ])
        .where("v.extension_sha256", "=", sha256)
        .where("i.marketplace_id", "=", OFFICIAL_MARKETPLACE_ID)
        .where("v.version", "=", version)
        .where("i.package_name", "=", `@capybara-hq/plugin-${name}`)
        .where("v.source", "=", "marketplace")
        .executeTakeFirst();
      if (row)
        target = {
          name,
          version,
          source: "catalog",
          sha256,
          sha512: row.sha512,
          required: false,
          migratedSha: null,
          catalogItemId: row.id,
          section: spec.isolated.section,
          catalogEvidence: {
            marketplaceId: row.marketplace_id,
            npmName: row.package_name,
            version,
            source: row.source,
            integrity: row.integrity,
            proof: row.source_detail?.publisherProof,
          },
        };
    }
    if (!target || (await loader.tier(target, true)) !== "trusted")
      throw new Error("The device broker archive did not pass publisher verification.");
    return { plugin: name, version, revision: sha256 };
  }

  /** Tests only: how many live pools of `name` this replica tracks for the hint. */
  trackedDbPools(name: string): number {
    return this.dbPools.get(name)?.size ?? 0;
  }

  /**
   * Build a new generation. Track its context during setup so shutdown can close it immediately.
   * A reload deadline closes incomplete setup and any late instance that reaches registration.
   */
  private async setup(
    spec: InstanceSpec,
    timeoutMs?: number,
    admission?: AdmissionLeaseState,
    stage?: {
      permit: InstallWarmPermit;
      beforeBind: (lanes: IsolatedLanes, policy: boolean) => Promise<void>;
    },
  ): Promise<ExtensionInstance> {
    this.assertProfile();
    const devicePublisher = await this.devicePublisherFor(spec, !!stage);
    if (this.imports.record(spec.manifest.name, spec.entryUrl)) {
      warnUpgrades(this.log, this.imports);
    }
    let ctx: KernelExtensionContext | undefined;
    let active: ExtensionInstance | undefined;
    let startLease: (() => Promise<void>) | undefined;
    let lanes: IsolatedLanes | undefined;
    let warmCheck: ((orgId?: string, startup?: StorageStartup) => Promise<boolean>) | undefined;
    const authority = spec.isolated ? new AbortController() : undefined;
    const storageGate =
      authority && spec.manifest.provides.includes(OBJECT_STORE_EXTENSION_POINT)
        ? new StorageReadiness(authority.signal, {
            probe: async () =>
              this.storageContext(async () => {
                if (
                  active &&
                  !this.closed &&
                  !this.stopping &&
                  this.registry.current(name) === active
                )
                  await this.prepareStorage(active, true);
              }),
            reconcile: () =>
              this.storageContext(() => {
                if (
                  active &&
                  this.workersOpen &&
                  !this.closed &&
                  !this.stopping &&
                  this.registry.current(name) === active
                )
                  void this.converge().catch(() =>
                    this.log.warn("Storage recovery reconciliation failed", { plugin: name }),
                  );
              }),
          })
        : undefined;
    const name = spec.manifest.name;
    let extensionDb: ReturnType<typeof extensionDbPool> | undefined;
    const p = (async () => {
      const identity = await this.dbIdentity.resolve(name);
      extensionDb = this.openExtensionDb(identity, name);
      let manifest = spec.manifest;
      if (spec.isolated && authority) {
        const isolation = this.config.get().extensionHost.isolation;
        const pin = spec.isolated.personalStorage;
        const generation = admission?.state.generation;
        const personalStorage =
          pin && generation !== undefined ? { generation, treeDigest: pin.treeDigest } : undefined;
        if (
          pin &&
          (!personalStorage ||
            !this.personalSlots ||
            isolation ||
            stage ||
            spec.source !== "install" ||
            name !== STORAGE_PLUGIN ||
            pin.sha256 !== spec.sha256 ||
            pin.version !== manifest.version ||
            pin.entry !== spec.isolated.section.entry)
        )
          throw new Error("Personal storage placement does not match its admission");
        let quota = this.quota.get(name);
        if (!quota) {
          quota = new IsolatedExtensionQuota(() => this.capacity());
          this.quota.set(name, quota);
        }
        this.usageFlusher.start();

        const revision = spec.sha256 ?? spec.entryUrl;
        const observer = new IsolationObserver(
          name,
          revision,
          this.orgLabels.label,
          this.usageCounters,
        );
        const modules = this.modules;
        const db = kernelDb(this.deps.db);
        const current = () =>
          active !== undefined &&
          !authority.signal.aborted &&
          !this.closed &&
          this.registry.current(name) === active;
        // a config-declared extension's exact revision, its grant's identity
        const { version: declaredVersion, sha512: declaredSha512 } = declaredRevisionFacts(
          spec.manifest,
          spec.permissions,
          spec.isolated,
        ).revision;
        // no digest: nothing is admitted (fail closed)
        const declaredRevision =
          declaredSha512 === null
            ? undefined
            : { version: declaredVersion, sha512: declaredSha512 };
        const checkGrant = (
          orgId?: string,
          sameGrant?: StorageStartup["sameGrant"],
        ): Promise<boolean> => {
          const read = () =>
            readIsolatedGrant(db, {
              personalStorage,
              sameGrant,
              plugin: name,
              installedSha: spec.source === "install" ? spec.sha256 : undefined,
              ...(spec.source !== "install" && { revision: declaredRevision }),
              permissions: spec.permissions,
              orgId,
            });
          return orgId === undefined ? read() : withOrgScope(orgId, read);
        };
        const backend =
          pin && personalStorage && this.personalSlots
            ? this.personalSlots.bind(pin, async () => {
                const epoch = await this.grantEpoch.ensureFresh();
                let digest: string | undefined;
                if (
                  epoch === undefined ||
                  !(await checkGrant(undefined, (id) => {
                    digest = id;
                    return true;
                  })) ||
                  !digest ||
                  this.grantEpoch.fresh() !== epoch ||
                  authority.signal.aborted ||
                  this.closed ||
                  this.stopping
                )
                  throw new Error("Personal storage grant is not current");
                return digest;
              })
            : isolation
              ? this.sandboxBackend(isolation)
              : undefined;
        if (!backend) throw new Error("The isolated extension supervisor is not configured");
        const nodeBudget = backend.capacity();
        const checkWarmGrant = async (
          orgId?: string,
          startup?: StorageStartup,
          cutover?: StorageWarmFence,
        ): Promise<boolean> => {
          const epoch = this.grantEpoch.fresh();
          if (authority.signal.aborted || this.closed || epoch === undefined) return false;
          if (startup && storageGate && orgId === undefined) {
            // Before publication only the candidate with an empty registry slot can
            // recheck. After publication the same instance must still own the slot.
            const live = () =>
              active !== undefined &&
              !authority.signal.aborted &&
              !this.closed &&
              !this.stopping &&
              !startup.signal.aborted &&
              (!cutover || cutover.live()) &&
              (startup.preparing
                ? (!this.workersOpen || !!pin) && !this.registry.current(name)
                : current());
            const verify = () => checkGrant(undefined, startup.sameGrant);
            if (!live() || !(await verify()) || !live()) return false;
            const observed = this.grantEpoch.fresh();
            if (observed === undefined) return false;
            if (observed !== epoch) {
              // Allow one sibling publication within the original readiness deadline.
              if (cutover && !cutover.claimRecheck()) return false;
              if (!(await verify()) || !live()) return false;
              if (this.grantEpoch.fresh() !== observed) throw new StorageGrantEpochMoved();
            }
            if (cutover) cutover.epoch = observed;
            return true;
          }
          return (
            (await (stage && !active
              ? orgId === undefined
                ? mayPrewarmInstall(db, stage.permit)
                : withOrgScope(orgId, () => mayPrewarmInstall(db, stage.permit, orgId))
              : checkGrant(orgId))) &&
            !authority.signal.aborted &&
            !this.closed &&
            this.grantEpoch.fresh() === epoch
          );
        };
        warmCheck = checkWarmGrant;
        const canConfirm = () =>
          current() ||
          (active !== undefined &&
            this.drainingInstances.has(active) &&
            !authority.signal.aborted &&
            !this.closed);
        const authorize = (orgId?: string, storage?: { signal: AbortSignal | undefined }) => {
          const preparing = () =>
            orgId === undefined &&
            active !== undefined &&
            storageGate?.isProbe(storage?.signal) === true &&
            !authority.signal.aborted &&
            !this.closed &&
            !this.stopping;
          if (this.stopping || (active && this.drainingInstances.has(active)))
            return Promise.reject(new ExtensionDrainingError(name));
          if (active && this.predecessors.has(active))
            return Promise.reject(new ExtensionDrainingError(name));
          if (
            (!current() || (!this.workersOpen && !(storage && storageGate?.ready()))) &&
            !preparing()
          )
            return Promise.resolve(undefined);
          const scope = orgId === undefined ? { plugin: name } : { plugin: name, orgId };
          let firstProbeRead = preparing() && !current();
          return this.isolatedGrants.issue(
            scope,
            async () => {
              if (preparing()) {
                const first = firstProbeRead;
                firstProbeRead = false;
                const previous = first ? this.registry.current(name) : undefined;
                const epoch = this.grantEpoch.fresh();
                if (epoch === undefined || !(await checkGrant()) || this.stopping) return false;
                const observed = this.grantEpoch.fresh();
                if (observed === undefined) return false;
                // A periodic recheck can span publication only for this exact instance
                // at the same epoch. Never carry an old result across both changes.
                if (observed === epoch) return preparing() || current();
                // A sibling publishing its status can advance the epoch during the first
                // private admission. issue() tags this read with its original epoch, so
                // it must read PostgreSQL again before it can issue the probe grant.
                return first && preparing() && this.registry.current(name) === previous;
              }
              if (!canConfirm()) return false;
              const old = active && this.predecessors.get(active);
              if (!old?.publishedSha && (await checkGrant(orgId))) return canConfirm();
              // Only a retained grant can get here after the local freeze. Admission is
              // fenced at the lanes as well, including previously reserved calls.
              const epoch = this.grantEpoch.fresh();
              if (!old || !spec.sha256 || epoch === undefined) return false;
              const read = () =>
                confirmInstallPredecessor(db, {
                  plugin: name,
                  attemptId: old.attemptId,
                  generation: old.generation,
                  sha256: spec.sha256 as string,
                  permissions: spec.permissions,
                  ...(orgId !== undefined && { orgId }),
                });
              return (
                (await (orgId === undefined ? read() : withOrgScope(orgId, read))) &&
                canConfirm() &&
                this.grantEpoch.fresh() === epoch
              );
            },
            () => {
              if (orgId === undefined) storageGate?.lost();
              lanes?.revokeOrg(orgId);
              const cutover = this.isolatedCutovers.get(name);
              if (orgId !== undefined && cutover !== undefined && cutover.previous === active)
                this.withdrawCutoverOrg(cutover, orgId);
            },
            authority.signal,
          );
        };
        let configuredFloor: number | undefined;
        let pendingFloor = false;
        const refreshFloor = () => {
          if (!this.capacityOverrides || pendingFloor || authority.signal.aborted) return;
          pendingFloor = true;
          void this.capacityOverrides
            .readFor(name)
            .then(
              ({ extension }) => {
                configuredFloor = extension?.minWarmLanes;
              },
              () => {},
            )
            .finally(() => {
              pendingFloor = false;
            });
        };
        refreshFloor();
        const declared = spec.manifest.permissions?.network ?? [];
        this.warnConnectionBudget();
        const slots = this.personalSlots;
        const storageAdmission =
          pin && personalStorage && slots && this.profile
            ? this.profile.bindStorage(
                pin,
                personalStorage.generation,
                this.config.get().roles[0] ?? "",
                {
                  checkGrant: () => checkWarmGrant(),
                  serving: () =>
                    current() &&
                    this.personalSlots === slots &&
                    active !== undefined &&
                    !this.drainingInstances.has(active) &&
                    !this.predecessors.has(active) &&
                    active.personalStorage === pin &&
                    active.personalStorageGeneration === personalStorage.generation &&
                    !!active.storageReady?.(),
                },
              )
            : undefined;
        if (pin && !storageAdmission) throw new Error("Missing personal storage admission");
        // abort-any(cached): created once per isolated instance and retained for its lifetime.
        manifest = await isolatedRevision({
          storageAdmission,
          storageGate,
          staged: true,
          beforeBind: stage
            ? async (lanes, policy) => {
                await stage.beforeBind(lanes, policy);
                if (!startLease) throw new Error("Missing staged permission lease");
                await startLease();
              }
            : undefined,
          manifest,
          revision,
          observer,
          section: spec.isolated.section,
          // a model provider's lanes and binding are keyed by the reviewed archive digest
          ...(await isolatedModelStart(
            { ...spec, isolated: spec.isolated },
            revision,
            (plugin, sha256) => instanceRevision(kernelDb(this.deps.db), plugin, { sha256 }),
            this.options,
          )),
          // a staged start reuses the convergence's admission, except the device realm of host
          // services, read again from the live grant (#2278 L5; the lease refuses per call too)
          grant:
            stage && !hasHostServices(spec.isolated)
              ? spec.isolated.grant
              : await this.isolatedGrantFor(spec),
          // the kernel's permission set (tables parsed from the migration SQL), never the author's
          // annotation: what the grant was reviewed for
          declaresTables: spec.permissions.tables.length > 0,
          identity,
          // the revision's gate follows rotations: the hint and the 28P01 path re-read the row
          credentials: this.dbCredentials(name),
          backend,
          profile: this.profile,
          deploymentOnly: !!pin,
          session: this.sandboxSession,
          postgresSocket: pin ? "/var/run/postgresql/.s.PGSQL.5432" : isolation?.postgresSocket,
          package: {
            root: spec.isolated.root,
            files: await this.reviewedPackageFilesOf(spec),
          },
          // a TCP upstream without TLS only for a loopback PostgreSQL in dev and tests
          allowInsecureLoopback: this.config.get().net.allowInsecureLoopback,
          socketDir: isolation?.socketDir ?? "/run/capybara/personal-store",
          nodeBudget,
          runtimeUrl: this.config.get().db.url,
          signal: AbortSignal.any([
            this.abort.signal,
            authority.signal,
            ...(this.profile ? [this.profile.signal] : []),
          ]),
          quota,
          demand: {
            configuredFloor: () => configuredFloor,
            authorize: async (group, staging) => {
              const { orgId } = group;
              const candidate = active;
              const pass =
                candidate && staging && group.mode === "deployment" && orgId === undefined
                  ? this.coldStorage.get(candidate)
                  : undefined;
              if (pass && candidate) {
                const seed = lanes?.storageCutover(group, pass.signal);
                if (!seed || !storageGate || stage || pin) return false;
                const end = Math.min(pass.deadline, performance.now() + STARTUP_LANE_WARMUP_MS);
                const limit = AbortSignal.timeout(STARTUP_LANE_WARMUP_MS);
                const cutover: StorageWarmFence = {
                  epoch: undefined,
                  live: () =>
                    seed.current() &&
                    active === candidate &&
                    !limit.aborted &&
                    performance.now() < end &&
                    !this.closed &&
                    !this.stopping &&
                    !this.workersOpen &&
                    !authority.signal.aborted &&
                    !candidate.signal.aborted &&
                    !this.registry.current(name) &&
                    this.requiredStorage?.name === name &&
                    this.requiredStorage.sha256 === candidate.sha256 &&
                    this.coldStorage.get(candidate) === pass &&
                    this.storageGates.get(candidate) === storageGate &&
                    this.isolatedLanes.get(candidate) === lanes,
                  claimRecheck: () => {
                    if (pass.rechecked) return false;
                    pass.rechecked = true;
                    return true;
                  },
                };
                const confirmed = () =>
                  cutover.live() &&
                  cutover.epoch !== undefined &&
                  this.grantEpoch.fresh() === cutover.epoch;
                seed.fence(confirmed);
                const allowed = await untilAborted(checkWarmGrant(undefined, pass, cutover), limit);
                return allowed && confirmed();
              }
              return (
                (staging || current()) &&
                (await untilAborted(
                  checkWarmGrant(orgId),
                  AbortSignal.timeout(STARTUP_LANE_WARMUP_MS),
                )) &&
                (staging || current())
              );
            },
            report: (samples) => {
              if (!current()) return;
              this.laneDemand?.report({
                plugin: name,
                revision,
                replicas: this.demandReplicaCount,
                samples,
              });
              void this.refreshDemandReplicaCount();
              refreshFloor();
            },
            forget: (orgId) => this.laneDemand?.forget(name, revision, orgId),
          },
          readOrgAdmissionPolicy: async (orgId) => {
            const result = await this.capacityOverrides?.readFor(name, orgId);
            if (result?.org) {
              const { weight, maxShare } = result.org;
              return { weight, maxShare };
            }
          },
          onLanes: (value) => {
            lanes = value;
          },
          onCrash: (retryAfterMs, cause) => {
            storageGate?.lost();
            const exited = cause === "exited";
            this.log.warn(
              exited
                ? "Isolated extension sandbox exited unexpectedly"
                : "Isolated extension sandbox failed to start",
              { plugin: name, retryAfterMs },
            );
            void this.status
              .note(
                name,
                exited
                  ? `Isolated sandbox crashed. Retry is delayed by ${retryAfterMs} ms.`
                  : `Isolated sandbox failed to start. Retry is delayed by ${retryAfterMs} ms.`,
              )
              .catch(() => {});
          },
          onStartFailure: ({ mode, orgId, failure, category, reason, isolationCheck }) => {
            this.laneStartWarnings(name, (suppressed) =>
              this.log.warn("Isolated extension lane failed to start", {
                plugin: name,
                mode,
                ...(orgId !== undefined && { orgId }),
                failure,
                ...(category !== undefined && { category }),
                ...(reason !== undefined && { reason }),
                ...(isolationCheck !== undefined && { isolationCheck }),
                suppressed,
              }),
            );
          },
          onPgUpstreamRefusal: (reason, suppressed) => {
            this.log.warn("Isolated PostgreSQL multiplexer refused an upstream login", {
              plugin: name,
              reason,
              suppressed,
            });
          },
          cleanupFault: () => {
            this.log.error("Isolated extension sandbox removal could not be confirmed", {
              plugin: name,
            });
            void this.status
              .note(name, "Isolated sandbox cleanup could not be confirmed")
              .catch(() => {});
          },
          rls: this.config.get().db.rls,
          databaseTimeouts: {
            statementMs: this.config.get().db.extensionStatementTimeoutMs,
            idleInTransactionMs: this.config.get().db.extensionIdleTransactionTimeoutMs,
          },
          roles: this.config.get().roles,
          effective: (orgId) => this.effective.get(orgId, name),
          webFetchMaxChars: () => this.config.get().web.fetch.maxPageChars,
          codecSinkBudget: this.codecSinkBudget,
          devicePublisher,
          deviceEngines: {
            ...(devicePublisher?.plugin === "device-docker" && { docker: takeDockerRow }),
            ...(devicePublisher?.plugin === "device-e2b" && {
              e2b: () => ({
                db: this.kernelDbHandle,
                endpoint: this.e2bEndpoint(),
                idleMinutes: () => this.config.get().sandbox.limits.suspendAfterIdleMinutes,
                deploymentId: () => this.config.get().deployment.id,
                create: this.e2bCreate(),
              }),
            }),
          },
          policyInputBudget: this.policyInputBudget,
          authorize,
          broker: {
            plugin: name,
            current,
            ...(this.connectorReferences !== undefined && {
              connectorReferences: this.connectorReferences,
            }),
            effects: () => {
              if (!modules) throw new Error("Extension effects are unavailable");
              return modules.get(ExtensionEffects, { strict: false });
            },
            keys: () => {
              if (!modules) throw new Error("Extension effect keys are unavailable");
              return modules.get(ExtensionEffectKeys, { strict: false });
            },
            network: (url, orgId) =>
              isolatedDestinationAllowed(declared, url, orgId, (org) =>
                this.networkPolicies.get(org),
              ),
          },
        });
      }
      const declaredSha512 =
        spec.source === "install"
          ? null
          : declaredRevisionFacts(spec.manifest, spec.permissions, spec.isolated).revision.sha512;
      if (inProcessE2bRefused(manifest.name, Boolean(spec.isolated)))
        throw new Error(
          "plugin device-e2b: the in-process provider is refused; device-e2b runs isolated with the kernel-brokered E2B transport",
        );
      active = await setupInstance(this.loadDeps, manifest, {
        channelFixture:
          spec.source === "config" && !spec.isolated
            ? channelFixtureFor(this.options, manifest, spec.entryUrl)
            : undefined,
        deferLease: stage
          ? (start) => {
              startLease = start;
            }
          : undefined,
        entryUrl: spec.entryUrl,
        source: spec.source,
        sha256: spec.sha256,
        ...(declaredSha512 !== null && {
          revision: { version: spec.manifest.version, sha512: declaredSha512 },
        }),
        admission,
        config: spec.config,
        configHash: spec.configHash,
        permissions: spec.permissions,
        extensionDb,
        inProcess: !spec.isolated,
        onCtx: (c) => {
          if (c) ctx = c;
          if (c || this.settingUp === ctx) this.settingUp = c;
        },
      });
      if (authority) this.isolatedAuthority.set(active, authority);
      if (storageGate) {
        this.storageGates.set(active, storageGate);
        if (spec.isolated?.personalStorage && admission?.state.generation !== undefined) {
          active.personalStorage = spec.isolated.personalStorage;
          active.personalStorageGeneration = admission.state.generation;
          active.verifyStorageGrant = () => warmCheck?.() ?? Promise.resolve(false);
        }
        active.storageReady = () => {
          try {
            this.assertProfile();
          } catch {
            return false;
          }
          return (
            !this.closed &&
            !this.stopping &&
            (!this.personalSlots || this.personalSlots.confirmed()) &&
            storageGate.ready() &&
            this.grantEpoch.fresh() !== undefined
          );
        };
      }
      if (lanes) this.isolatedLanes.set(active, lanes);
      if (warmCheck) this.isolatedWarmChecks.set(active, warmCheck);
      return active;
    })().catch(async (error: unknown) => {
      authority?.abort();
      if (!ctx) await extensionDb?.destroy();
      throw error;
    });
    if (timeoutMs === undefined) return p.then((inst) => this.logUiResolution(inst));
    let timer: NodeJS.Timeout | undefined;
    let onClose: () => void = () => {};
    const stop = new Promise<"timeout" | "closed">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      onClose = () => resolve("closed");
      if (this.abort.signal.aborted) onClose();
      else this.abort.signal.addEventListener("abort", onClose, { once: true });
    });
    try {
      const r = await Promise.race([p.then((inst) => ({ inst })), stop]);
      // a late instance that is disposed right away never logs its UI resolution
      if (typeof r === "object") return this.logUiResolution(r.inst);
      // setup 迟迟不返回：关闭它的 ctx（此后它的登记立即撤销），迟到完成的实例直接撤销
      p.then(
        (inst) => this.disposeQuietly(inst, 0),
        () => {},
      );
      if (this.settingUp === ctx) this.settingUp = undefined;
      await ctx?.close().catch((err: unknown) => {
        this.log.warn("plugin context close failed", { plugin: spec.manifest.name, err });
      });
      if (r === "closed") throw new Error(CLOSED_DURING_LOAD);
      throw new Error(
        `plugin ${spec.manifest.name}: setup did not finish within ${timeoutMs} ms during reload; the previous instance is kept`,
      );
    } finally {
      clearTimeout(timer);
      this.abort.signal.removeEventListener("abort", onClose);
    }
  }

  /** Logs once per load what slot resolution left out or flagged (UI slots spec §3.2). */
  private logUiResolution(inst: ExtensionInstance): ExtensionInstance {
    const at = { plugin: inst.name, version: inst.version };
    if (inst.uiDropped.length > 0) {
      this.log.warn("plugin ui contributions dropped", { ...at, dropped: inst.uiDropped });
    }
    if (inst.uiUnknownAnchors.length > 0) {
      this.log.warn("plugin ui anchors unknown", { ...at, anchors: inst.uiUnknownAnchors });
    }
    return inst;
  }

  /** 取能力实现：单选能力无需 providerName，多选能力必须指定。 */
  get<T>(capability: ExtensionPointRef, providerName?: string): T {
    const providers = this.registry.all().filter((i) => i.provided.has(capability));
    if (providers.length === 0) throw new Error(`extension point ${capability} has no provider`);
    const single = EXTENSION_POINT_CARDINALITY[parseExtensionPoint(capability).name] === "single";
    let chosen: ExtensionInstance | undefined;
    if (providerName !== undefined) {
      chosen = providers.find((p) => p.name === providerName);
      if (!chosen) {
        throw new Error(`extension point ${capability} is not provided by plugin ${providerName}`);
      }
    } else if (single) {
      chosen = providers[0];
    } else {
      // 多选能力即使只有一个提供者也要显式指定，避免新增提供者后行为悄悄变化
      throw new Error(
        `extension point ${capability} is multi-provider; specify a provider name (available: ${providers.map((p) => p.name).join(", ")})`,
      );
    }
    return (chosen as ExtensionInstance).provided.get(capability) as T;
  }

  /**
   * 列出提供某能力（任意主版本）的所有插件及实现；`capability` 为完整引用（含主版本），
   * 同一插件提供多个主版本时各占一项，由调用方按主版本选择。
   * 每项带插件版本与部署配置摘要（{@link deploymentConfigHash}），供调用方做「插件升级 / 改配置即失效」的缓存键。
   * 实时取自注册表：调用方不要缓存实现对象（插件撤销 / 升级后旧实现不再有效）。
   */
  list(extensionPointName: string): ExtensionPointEntry[] {
    return this.registry.list(extensionPointName);
  }

  /**
   * 已加载插件的部署配置（已按清单 schema 校验，含密钥），供内核调用该插件的能力时作为 `config` 传回
   * （如 `identity-source@1` 的登录配置）；未加载返回 undefined。不得回显到响应或日志。
   */
  deploymentConfig(plugin: string): unknown {
    return this.registry.deploymentConfig(plugin);
  }

  /**
   * The raw (unparsed) deployment config of a running extension: the startup config merged with
   * the PG values, as the host reads it before parsing (secrets included; never echo it). An org
   * copy is applied to this and parsed once (layering spec A §6), so schema transforms are not
   * run twice. Without a running instance, the stored values without a schema.
   */
  rawDeploymentConfig(plugin: string): Promise<unknown> {
    return this.rawConfigOf(plugin, this.registry.current(plugin)?.manifest.config?.deployment);
  }

  /**
   * 本副本拿得到的插件清单里的部署级 schema（生效实例 → 配置声明 → 安装记录准备好的候选）；
   * 都没有返回 undefined（如未加载的安装记录：调用方改用包内静态清单）。
   */
  deploymentSchema(
    plugin: string,
  ):
    | { version: string; schema: core.$ZodType | undefined; provides: readonly string[] }
    | undefined {
    const m =
      this.registry.current(plugin)?.manifest ??
      this.declaredInfo.get(plugin)?.manifest ??
      this.importedManifests.get(plugin)?.manifest;
    return m && { version: m.version, schema: m.config?.deployment, provides: m.provides };
  }

  /** 在本副本生效、声明了部署级配置的插件。 */
  configurablePlugins(): string[] {
    return this.registry
      .all()
      .filter((i) => i.manifest.config?.deployment !== undefined)
      .map((i) => i.name);
  }

  /**
   * 部署配置保存后（`kernel.plugin-deployment-config`）本副本重读并校验（C10；与 unload / reload 串行）：
   * - 插件没在本副本生效 → `not_loaded`（配置声明的刷新后台的合法性判定；待配置的由 reconcile 加载）；
   * - 不合法 → `invalid`：保持当前值，告警；但 PG 里已没有保存的配置（超级管理员清空了，`DELETE
   *   /api/v1/admin/extensions/:name/config`）、剩下的来源（启动配置、默认值）又不够时 → `unloaded`：卸下实例、
   *   记为待配置（pending / config），依赖方连锁；重新配好后由 reconcile 加载；
   * - 没变 → `unchanged`；只改了 hot 字段 → `hot`：就地替换，插件经 `ctx.config` 读到新值，不重新 setup；
   * - Cold fields reload the instance and its dependants. Personal storage retires first.
   *   A newer lifecycle operation can interrupt a staged reload (`reload_interrupted`). A setup
   *   failure keeps the old instance except for single-slot personal storage, which stays unavailable.
   */
  async applyDeploymentConfig(
    plugin: string,
  ): Promise<
    | "not_loaded"
    | "invalid"
    | "unloaded"
    | "unchanged"
    | "hot"
    | "reload"
    | "reload_interrupted"
    | "reload_failed"
  > {
    const result = await this.serial(async () => {
      const inst = this.registry.current(plugin);
      const spec = this.specs.get(plugin);
      if (!inst || !spec) {
        const declared = this.declaredInfo.get(plugin);
        const schema = declared?.manifest.config?.deployment;
        if (extensionFileIssues(this.config.extensionFiles, plugin, schemaFields(schema)).length) {
          this.configValidity.set(plugin, false);
          return "not_loaded";
        }
        if (schema) {
          try {
            const raw = await this.rawConfigOf(plugin, schema);
            this.configValidity.set(plugin, parseLoadGate(schema, raw).success);
          } catch (err) {
            this.log.warn("cannot read the stored deployment config of plugin", {
              plugin,
              err,
            });
          }
        }
        return "not_loaded";
      }
      const schema = inst.manifest.config?.deployment;
      if (!schema) return "unchanged";
      let raw: unknown;
      try {
        raw = await this.rawConfigOf(plugin, schema);
      } catch (err) {
        this.log.error(
          "cannot read the stored deployment config of plugin; keeping its current config",
          { plugin, err },
        );
        return "invalid";
      }
      const r = parseLoadGate(schema, raw);
      if (!r.success) {
        if (await this.clearedInPg(plugin)) {
          await this.unloadForMissingConfig(inst, toIssues(r.error));
          return "unloaded";
        }
        this.log.warn(
          "plugin deployment config changed but is invalid on this replica; keeping the current config",
          {
            plugin,
            detail: toIssues(r.error)
              .map((i) => `${i.path || "<root>"}: ${i.message}`)
              .join("; "),
          },
        );
        return "invalid";
      }
      const next = r.data;
      if (inst.source !== "install") this.configValidity.set(plugin, true);
      const changed = changedPaths(schema, inst.config, next);
      if (changed.length === 0) return "unchanged";
      this.reportSecrets(schema, next);
      const hot = new Set(
        configFields(schema)
          .filter((f) => f.meta?.hot)
          .map((f) => f.path),
      );
      const configHash = deploymentConfigHash(schema, next);
      const replacement = { ...spec, config: next, configHash };
      // The personal signing snapshot belongs to one instance. Close its gate and
      // retire that generation even when the package describes a field as hot.
      if (!inst.personalStorage && changed.every((p) => hot.has(p))) {
        this.cancelWarmCutover(plugin);
        this.specs.set(plugin, replacement);
        inst.updateConfig(next, configHash);
        this.log.info("plugin deployment config updated in place (hot fields)", {
          plugin,
          changed,
        });
        return "hot" as const;
      }
      const drainMs = this.drainMs();
      const success = () => {
        this.log.info("plugin reloaded after a deployment config change", { plugin, changed });
        return "reload" as const;
      };
      const failure = (err: unknown) => {
        if (this.closed) throw err;
        if (err instanceof StagedReloadInterrupted) {
          this.log.info("Staged plugin reload interrupted after a deployment config change", {
            plugin,
            changed,
          });
          return "reload_interrupted" as const;
        }
        this.log.error("plugin reload after a deployment config change failed", {
          plugin,
          changed,
          err,
        });
        return "reload_failed" as const;
      };
      try {
        const reload = await this.prepareReload(plugin, replacement, true, drainMs);
        if (reload.cutover) {
          const cutover = reload.cutover;
          return () => this.finishWarmReload(reload, cutover, drainMs).then(success, failure);
        }
        const fresh = await this.publishReload(reload, drainMs);
        await this.cascade(fresh.manifest.provides, drainMs);
        return success();
      } catch (err) {
        return failure(err);
      }
    });
    return typeof result === "function" ? result() : result;
  }

  /** PG holds no deployment config for the plugin (it was cleared); a read error counts as no. */
  private async clearedInPg(plugin: string): Promise<boolean> {
    try {
      return !(await this.installs.hasStoredDeploymentConfig(plugin));
    } catch (err) {
      this.log.warn("cannot read whether the plugin has a stored deployment config", {
        plugin,
        err,
      });
      return false;
    }
  }

  /**
   * Unloads an extension whose deployment config was cleared and is now missing or invalid (in
   * the host's serial queue): drains it, records pending / config (a config-declared one goes back
   * to {@link pendingActivations}; an install record is decided again on every converge) and
   * cascades to its dependents. It loads again without a restart once it is configured.
   */
  private async unloadForMissingConfig(
    inst: ExtensionInstance,
    issues: ConfigIssue[],
  ): Promise<void> {
    const plugin = inst.name;
    const drainMs = this.drainMs();
    const gone = await this.doUnload(plugin, drainMs, null);
    if (!gone) return;
    await this.markPendingConfig(
      { plugin, version: gone.version, sha256: gone.sha256, source: gone.source },
      issues,
      "extension unloaded: its deployment config was cleared and what remains is missing or invalid (set it in the admin console or the startup config; it loads without a restart)",
    );
    await this.cascade(gone.manifest.provides, drainMs);
  }

  /**
   * Records an extension that is not loaded as pending configuration: a config-declared one goes
   * back to {@link pendingActivations} (a later save loads it); an install record is decided again
   * on every converge.
   */
  private async markPendingConfig(
    p: { plugin: string; version: string; sha256: string | null; source: ExtensionSource },
    issues: ConfigIssue[],
    message: string,
  ): Promise<void> {
    const detail = issues.map((i) => `${i.path || "<root>"}: ${i.message}`).join("; ");
    const declared = this.declaredActivations.get(p.plugin);
    if (p.source !== "install") {
      this.configValidity.set(p.plugin, false);
      if (declared) this.pendingActivations.set(p.plugin, { ...declared, fatal: false });
    }
    this.configReported.set(p.plugin, `warn:${detail}`);
    this.log.warn(message, { plugin: p.plugin, source: p.source, detail });
    await this.writeStatus({ ...p, state: "pending", reason: "config", detail });
  }

  /**
   * Before an extension unloaded for a dependency comes back ({@link cascade}): re-reads its
   * deployment config, which may have been saved or cleared while it was down (applyDeploymentConfig
   * only records validity then), and refreshes its load parameters, so it never returns on a stale
   * config or revoked secrets. Returns false when the config is now missing or invalid and PG holds
   * none: the extension is left pending configuration instead. A read error, or an invalid config
   * that is still stored, keeps the previous config (as for a loaded extension).
   */
  private async refreshConfigForRestore(name: string, spec: InstanceSpec): Promise<boolean> {
    const schema = spec.manifest.config?.deployment;
    if (!schema) return true;
    let raw: unknown;
    try {
      raw = await this.rawConfigOf(name, schema);
    } catch (err) {
      this.log.error(
        "cannot read the stored deployment config of plugin; restoring it on its previous config",
        { plugin: name, err },
      );
      return true;
    }
    const r = parseLoadGate(schema, raw);
    if (!r.success) {
      if (!(await this.clearedInPg(name))) return true;
      await this.markPendingConfig(
        {
          plugin: name,
          version: spec.manifest.version,
          sha256: spec.sha256,
          source: spec.source,
        },
        toIssues(r.error),
        "extension not restored after its dependency came back: its deployment config was cleared and what remains is missing or invalid (set it in the admin console or the startup config; it loads without a restart)",
      );
      return false;
    }
    if (spec.source !== "install") this.configValidity.set(name, true);
    if (changedPaths(schema, spec.config, r.data).length > 0) {
      this.reportSecrets(schema, r.data);
      this.specs.set(name, {
        ...spec,
        config: r.data,
        configHash: deploymentConfigHash(schema, r.data),
      });
    }
    return true;
  }

  /** 本次未加载、等待批准权限的插件（含因 `requires` 只能由它们满足而未加载的插件），按依赖拓扑序。 */
  pending(): PendingExtension[] {
    return structuredClone(this.pendingPlugins);
  }

  /** 已加载插件的清单（按加载顺序，即依赖拓扑序）。 */
  manifests(): ExtensionManifest[] {
    return this.registry.manifests();
  }

  /** 已加载插件的权限集合（加载时计算，清单不可变）；未加载返回 undefined。 */
  permissionSet(plugin: string): PermissionSet | undefined {
    return this.registry.current(plugin)?.permissions;
  }

  /** 生效的插件实例；未加载 / 已撤销返回 undefined。 */
  current(plugin: string): ExtensionInstance | undefined {
    return this.registry.current(plugin);
  }

  /** 生效的插件实例（按加载顺序）。 */
  instances(): ExtensionInstance[] {
    return this.registry.all();
  }

  /**
   * Route gate: the extension belongs to this deployment (config-declared, or an install
   * record in PG) but is not active on this replica right now -> true, and its `/plugins/<name>/*` and
   * `/plugin-ui/<name>/*` answer 503 `extension.unavailable` (the routes stay mounted and only gate);
   * active, or a completely unknown name -> false (unknown is a plain 404). Looks only at what the
   * deployment knows, not at this process's load history. Install record names are cached for
   * {@link KNOWN_NAMES_TTL_MS} and invalidated on registry changes; when they cannot be read the name
   * counts as unknown (404).
   */
  async unavailable(plugin: string): Promise<boolean> {
    if (this.registry.current(plugin)) return false;
    // 配置声明（含待批准、配置不合法的）；安装记录以 PG 为准（卸载后的名字回到 404）
    const source = this.sources.get(plugin)?.source;
    if (source === "config") return true;
    return (await this.installed()).has(plugin);
  }

  /**
   * 作废路由闸门的安装记录名字缓存（收到 `kernel.plugins.changed` 时各副本调用：卸载 / 新装后不等 TTL）。
   */
  invalidateKnownNames(): void {
    this.installedCache = undefined;
  }

  /** 安装记录里的插件名（缓存，见 {@link unavailable}）。 */
  private installed(): Promise<Set<string>> {
    const now = Date.now();
    if (!this.installedCache || now - this.installedCache.at > KNOWN_NAMES_TTL_MS) {
      const names = this.installs
        .installedNames()
        .then((xs) => new Set(xs))
        .catch((err: unknown) => {
          this.log.warn("cannot read plugin install records for the route gate", { err });
          this.installedCache = undefined;
          return new Set<string>();
        });
      this.installedCache = { at: now, names };
    }
    return this.installedCache.names;
  }

  /** Subscribes to registry changes (activated / replaced / removed, the argument is the extension name): this process only, see {@link ExtensionRegistry.onChange}. */
  onChange(listener: (name: string) => void): () => void {
    return this.registry.onChange(listener);
  }

  /** 插件路由表（给 HTTP 的插件转发用）：实时路由、注册表版本、闸门与变化通知（中止该插件进行中的请求）。 */
  routeTable(): PluginRouteTable {
    return {
      routes: () => this.routes(),
      draining: (route) => this.drainingRoutes.has(route),
      revision: () => this.registry.revision(),
      // Wait before route matching, authentication or consuming any request body.
      unavailable: async (plugin) => {
        const prior = this.registry.current(plugin)?.inflight;
        if (prior?.installGate) {
          try {
            await prior.installGate.wait();
          } catch (error) {
            if (!prior.canRebind(error, this.registry.current(plugin)?.inflight)) return true;
          }
        }
        return this.unavailable(plugin);
      },
      isolationBlock: (plugin) => this.routeIsolationBlock(plugin),
      onChange: (listener) => this.registry.onChange(listener),
    };
  }

  private routeIsolationTargets = new Map<string, Pick<DesiredExtension, "sha256" | "version">>();
  private readonly routeIsolationChecks = new Map<
    string,
    { expiresAt: number; authorized: Promise<boolean> }
  >();

  /**
   * Only a locally refused revision can reach the grant read. A short single-flight cache keeps
   * repeated unauthenticated requests off the database. The answer controls error text only.
   */
  private async routeIsolationBlock(plugin: string): Promise<boolean> {
    const target = this.routeIsolationTargets.get(plugin);
    if (!target || this.registry.current(plugin) || this.hostIsolation() !== "failing") {
      return false;
    }
    const now = performance.now();
    let check = this.routeIsolationChecks.get(plugin);
    if (!check || check.expiresAt <= now) {
      check = {
        expiresAt: now + ISOLATION_DIAGNOSTIC_TTL_MS,
        authorized: approvedInstallForDiagnostic(kernelDb(this.deps.db), {
          plugin,
          sha256: target.sha256,
          version: target.version,
        }).catch(() => false),
      };
      this.routeIsolationChecks.set(plugin, check);
    }
    return (
      (await check.authorized) &&
      check.expiresAt > performance.now() &&
      this.routeIsolationTargets.get(plugin) === target &&
      this.hostIsolation() === "failing" &&
      !this.registry.current(plugin)
    );
  }

  /** 所有插件注册的 HTTP 路由（路径已带 `/plugins/<name>` 前缀）。 */
  routes(): Route[] {
    return this.registry.all().flatMap((i) => [...i.routes]);
  }

  /**
   * 所有插件经 `ctx.tools.register` 注册的工具（按加载顺序、注册顺序），附带实例的在途计数：
   * 执行时经 `inflight.run` 调用 handler，实例撤销时排空 / 中止。
   */
  tools(): {
    plugin: string;
    spec: ToolSpec;
    handler: RegisteredTool["handler"];
    /** The tool's watcher for watched waits (`ctx.tools.register(…, { watch })`), if any. */
    watch?: ToolWatcher;
    inflight: InflightTracker;
    generation: number;
    silent(name: string): boolean;
    confirmSilent(): Promise<boolean>;
    /** Why a silent call of this tool cannot run now (its instance changed, or its lease). */
    silentRefusal(): "reloaded" | "revoked" | "unconfirmed";
    isCurrent(generation: number): boolean;
    /** Registered by an isolated instance: its input schema came from an untrusted child. */
    isolated?: true;
  }[] {
    return this.registry.all().flatMap((i) =>
      i.tools.map((t) => ({
        plugin: i.name,
        ...(i.isolated && { isolated: true as const }),
        spec: t.spec,
        handler: t.handler,
        ...(t.watch !== undefined && { watch: t.watch }),
        inflight: i.inflight,
        generation: i.generation,
        silent: (name: string) => name === t.spec.name && this.silentTool(i, name),
        confirmSilent: async () =>
          this.isCurrentToolGeneration(i, i.generation) &&
          (await i.confirmSilentTool(t.spec.name)) &&
          this.isCurrentToolGeneration(i, i.generation),
        isCurrent: (generation: number) => this.isCurrentToolGeneration(i, generation),
        silentRefusal: () =>
          this.isCurrentToolGeneration(i, i.generation)
            ? i.silentToolRefusal(t.spec.name)
            : "reloaded",
      })),
    );
  }

  /** Reviewed defaults for the tools registered by this extension's active revision. */
  toolDefaultPolicies(plugin: string, sha256?: string): Record<string, "allow" | "ask"> {
    const instance = this.registry.current(plugin);
    if (!instance || (sha256 !== undefined && instance.sha256 !== sha256)) return {};
    return Object.fromEntries(
      instance.tools.map(({ spec }) => [
        spec.name,
        extensionToolPolicies(spec, (name) => this.silentTool(instance, name)).effective,
      ]),
    );
  }

  /**
   * 已加载插件清单里的界面贡献（按加载顺序、清单顺序），附带 setup 期间注册的视图 render / 动作处理函数。
   * 是否在某组织启用由调用方另查（每次查询，不缓存）。
   */
  uiContributions(): LoadedUiContribution[] {
    return this.registry.all().flatMap((i) =>
      i.ui.map(({ contribution: c, slot, after }) => {
        // a view's, or a component's server view (client extensions spec §5.2); embeds have none
        const served = c.kind === "view" || c.kind === "component";
        const render = served ? i.uiViews.get(c.id) : undefined;
        const action = served ? i.uiActions.get(c.id) : undefined;
        const query = c.kind === "component" ? i.uiQueries.get(c.id) : undefined;
        return {
          plugin: i.name,
          contribution: c,
          slot,
          ...(after !== undefined && { after }),
          ...(render !== undefined && { render }),
          ...(action !== undefined && { action }),
          ...(query !== undefined && { query }),
        };
      }),
    );
  }

  /** The UI contributions the loaded extension left out at load (UI slots spec §3.2); `[]` when not loaded. */
  uiDropped(name: string): DroppedUiContribution[] {
    return [...(this.registry.current(name)?.uiDropped ?? [])];
  }

  /** 串行执行生命周期操作（unload / reload 互不交错）；宿主关闭后拒绝。 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const guarded = () => {
      if (this.closed) return Promise.reject(new Error("plugin host is closed"));
      return fn();
    };
    const run = this.lifecycle.then(guarded, guarded);
    this.lifecycle = run.catch(() => {});
    return run;
  }

  /**
   * 撤销一个插件（本副本，C17）：从注册表摘下（此后新请求取不到它）、排空在途调用（最多 `drainMs`，
   * 默认 `extensionHost.drainSeconds`）、逐项撤销登记、调插件 `dispose`（最多 `extensionHost.disposeTimeoutSeconds`）。连锁：
   * - `requires` 它提供的能力、且该能力已没有其他提供方的插件随之卸下（状态 `unloaded`、原因 `dependency`），
   *   提供方回来后（{@link reload}）自动重新加载；
   * - 其余 `requires` / `optional` 它提供的能力的插件（含间接依赖）在本副本按拓扑序各重新加载一次。
   * 返回卸下的插件名（含连锁卸下的）；插件不在注册表时返回空数组。宿主关闭后拒绝。
   */
  unload(plugin: string, opts: { drainMs?: number } = {}): Promise<string[]> {
    this.withdrawDisabledCutover(plugin);
    return this.serial(async () => {
      const drainMs = opts.drainMs ?? this.drainMs();
      const inst = await this.doUnload(plugin, drainMs, null);
      if (!inst) return [];
      return [plugin, ...(await this.cascade(inst.manifest.provides, drainMs))];
    });
  }

  /**
   * 用同一份加载参数（同一模块入口、部署配置与权限）新建一个实例并原子替换（同进程重新加载 / 撤销后重新启用）：
   * Publish only after setup succeeds within extensionHost.reloadSetupTimeoutSeconds. Normally the
   * old instance survives failure. Single-slot personal storage must drain and retire first and
   * stays withdrawn on failure. Reload dependants in topological order after publication.
   * 同一入口的重新加载不新增模块代码；升级到新入口（T14）的模块代码留在内存直到进程重启，不同入口数超过阈值时告警。
   * 宿主关闭后拒绝。
   */
  async reload(plugin: string, opts: { drainMs?: number } = {}): Promise<ExtensionInstance> {
    const drainMs = opts.drainMs ?? this.drainMs();
    const result = await this.serial(async () => {
      const reload = await this.prepareReload(plugin, undefined, true, drainMs);
      if (reload.cutover) return { kind: "staged" as const, reload, cutover: reload.cutover };
      const instance = await this.publishReload(reload, drainMs);
      await this.cascade(instance.manifest.provides, drainMs);
      return { kind: "live" as const, instance };
    });
    if (result.kind === "staged")
      return this.finishWarmReload(result.reload, result.cutover, drainMs);
    return result.instance;
  }

  /** 摘下并撤销一个实例（不做连锁）；不在注册表时返回 undefined。 */
  private async doUnload(
    plugin: string,
    drainMs: number,
    reason: "dependency" | null,
  ): Promise<ExtensionInstance | undefined> {
    if (this.closed) throw new Error("plugin host is closed");
    this.cancelWarmCutover(plugin);
    const withdrawn = this.withdrawnCutovers.get(plugin);
    this.withdrawnCutovers.delete(plugin);
    const inst = this.registry.deactivate(plugin) ?? withdrawn;
    if (!inst) return undefined;
    this.isolatedAuthority.get(inst)?.abort();
    if (reason === "dependency") this.unloadedForDependency.add(plugin);
    else this.unloadedForDependency.delete(plugin);
    await this.disposeQuietly(inst, drainMs);
    await this.writeStatus({
      plugin,
      version: inst.version,
      sha256: inst.sha256,
      source: inst.source,
      state: "unloaded",
      reason,
      detail: null,
    });
    this.log.info("plugin unloaded", { plugin, generation: inst.generation, reason });
    return inst;
  }

  private async assertCurrentInstall(spec: InstanceSpec): Promise<AdmissionLeaseState | undefined> {
    this.assertProfile();
    const name = spec.manifest.name;
    const loader = this.installLoader;
    const revision = loader && (await loader.desired()).find((d) => d.name === name);
    if (!loader || !revision || revision.sha256 !== spec.sha256) {
      throw new Error("The cached extension revision is no longer desired");
    }
    const tier = await this.tierOf(loader, revision, true);
    if (tier === "refused") {
      throw new Error("The cached extension revision no longer passes trust admission");
    }
    // the execution decision still places it where the cached instance ran (plan task 1.5a): a
    // change of placement goes through the convergence, never a reload
    const surface = await readGrantSurfaceBySha256(kernelDb(this.deps.db), revision.sha256).catch(
      (err: unknown) => {
        throw new GrantReadError(err);
      },
    );
    const placement = revisionPlacementOf(
      revision,
      this.hostIsolation(),
      surface,
      this.testPoints(revision.name),
    );
    this.assertProfile();
    if (placement.personalStorage?.treeDigest !== spec.isolated?.personalStorage?.treeDigest)
      throw new Error("Personal storage placement changed");
    const where = placement.decision.server.mode;
    const placed = where === "full-access" ? "trusted" : where === "isolated" ? "isolated" : tier;
    if (
      placement.placement === "unavailable" ||
      placement.placement === "pending_review" ||
      placed !== (spec.isolated ? "isolated" : "trusted")
    ) {
      throw new Error("The cached extension revision is no longer placed where it ran");
    }
    const grant = await this.admissionOf(
      {
        revision: { plugin: name, version: revision.version, sha512: revision.sha512 },
        set: spec.permissions,
        section: revision.section,
        required: revision.required,
      },
      { catalogItemId: revision.catalogItemId },
      revision.sha256,
    );
    if (!grant.wouldServe) {
      throw new Error(
        `The cached extension revision is no longer admitted by its grant: ${grant.detail ?? grant.status}`,
      );
    }
    return grant.lease;
  }

  /**
   * After a whole-grant or server full-access revocation, a config-declared extension is admitted
   * again by its grant (plan task 1.5a): no longer served, its generation is unloaded and waits
   * for a review (a restore reloads it). A grant that cannot be read keeps it serving: a read
   * error is no refusal, and the lease already refuses its revocable keys.
   */
  private unloadDeclaredUnlessAdmitted(plugin: string): Promise<void> {
    return this.serial(async () => {
      const spec = this.specs.get(plugin);
      const inst = this.registry.current(plugin);
      if (spec?.source !== "config" || !inst) return;
      const facts =
        this.declaredInfo.get(plugin)?.facts ??
        declaredRevisionFacts(spec.manifest, spec.permissions, spec.isolated);
      let grant: AdmissionGrant & { unavailable?: true };
      try {
        grant = await this.admissionOf(facts);
      } catch (err) {
        this.log.warn("reading a config-declared extension's grant failed; it keeps serving", {
          plugin,
          err,
        });
        return;
      }
      if (grant.wouldServe || grant.unavailable) return;
      await this.doUnload(plugin, this.drainMs(), null);
      // pending activation again: a new review lets the next convergence load it
      const declared = this.declaredActivations.get(plugin);
      if (declared) this.pendingActivations.set(plugin, { ...declared, fatal: false });
      await this.writeStatus({
        plugin,
        version: inst.version,
        sha256: inst.sha256,
        source: "config",
        state: "pending",
        reason: "approval",
        detail: `Its grant no longer serves it: ${grant.detail ?? grant.status}; review it again`,
      });
    });
  }

  /**
   * A config-declared extension's reload is admitted by its grant like its first load: a
   * cascade or a config change never reloads a revision whose grant no longer serves it.
   */
  private async assertDeclaredAdmitted(
    spec: InstanceSpec,
  ): Promise<AdmissionLeaseState | undefined> {
    const name = spec.manifest.name;
    const facts =
      this.declaredInfo.get(name)?.facts ??
      declaredRevisionFacts(spec.manifest, spec.permissions, spec.isolated);
    const grant = await this.admissionOf(facts);
    if (!grant.wouldServe) {
      throw new Error(
        `The config-declared extension is no longer admitted by its grant: ${grant.detail ?? grant.status}`,
      );
    }
    return grant.lease;
  }

  /**
   * Extension queue workers run at once, unless the kernel start held them ({@link holdWorkers})
   * until its start gate opened ({@link openWorkers}).
   */
  private workersOpen = true;
  private pendingWorkers: (() => void)[] = [];

  /** The kernel start, before the load: extension queue workers wait for {@link openWorkers}. */
  holdWorkers(): void {
    this.startupReports = new Map();
    this.workersOpen = false;
  }

  /**
   * The start gate opened (the kernel start, after the bootstrap review's enforcing gate, before
   * the role parts): the extension queue workers defined so far start, and later ones at once.
   */
  openWorkers(): void {
    if (this.closed || this.stopping) return;
    for (const { report } of this.startupReports?.values() ?? []) report();
    delete this.startupReports;
    this.workersOpen = true;
    for (const run of this.pendingWorkers.splice(0)) run();
  }

  /** 新建实例并原子替换、撤销旧实例（不做连锁）。 */
  private async doReload(plugin: string, drainMs: number): Promise<ExtensionInstance> {
    return this.publishReload(await this.prepareReload(plugin, undefined, false, drainMs), drainMs);
  }

  private async prepareReload(
    plugin: string,
    replacement?: InstanceSpec,
    prewarm = false,
    drainMs?: number,
  ): Promise<PreparedReload> {
    if (this.closed) throw new Error("plugin host is closed");
    const original = this.specs.get(plugin);
    if (!original) throw new Error(`plugin ${plugin} has never been loaded in this process`);
    const spec = replacement ?? original;
    this.cancelWarmCutover(plugin);
    const admission =
      spec.source === "install"
        ? await this.assertCurrentInstall(spec)
        : await this.assertDeclaredAdmitted(spec);
    this.assertReloadDependencies(spec);
    const cutover =
      prewarm && !spec.isolated?.personalStorage ? await this.beginWarmCutover(spec) : undefined;
    try {
      const instance = await this.setupReplacement(
        spec,
        this.reloadSetupTimeoutMs(),
        admission,
        drainMs,
      );
      if (cutover) cutover.candidate = instance;
      return { instance, spec, original, cutover };
    } catch (err) {
      if (cutover && this.isolatedCutovers.get(plugin) === cutover)
        this.isolatedCutovers.delete(plugin);
      throw err;
    }
  }

  private assertReloadDependencies(spec: InstanceSpec): void {
    const plugin = spec.manifest.name;
    const available = new Set(
      this.registry
        .all()
        .filter((i) => i.name !== plugin)
        .flatMap((i) => [...i.provided.keys()]),
    );
    const missing = (spec.manifest.requires ?? []).filter((cap) => !available.has(cap));
    if (missing.length > 0) {
      throw new ExtensionResolveError(
        `plugin ${plugin}: required extension point ${missing.join(", ")} has no provider`,
      );
    }
  }

  private async publishReload(reload: PreparedReload, drainMs: number): Promise<ExtensionInstance> {
    const { instance: inst, spec } = reload;
    const plugin = inst.name;
    if (this.closed || this.stopping) {
      await this.disposeQuietly(inst, 0);
      throw new Error("plugin host is closed");
    }
    if (this.storageGates.has(inst)) await this.prepareStorage(inst);
    this.specs.set(plugin, spec);
    this.withdrawnCutovers.delete(plugin);
    this.unloadedForDependency.delete(plugin);
    const old = this.switchGeneration(inst, drainMs);
    await this.writeStatus({
      plugin,
      version: inst.version,
      sha256: inst.sha256,
      source: inst.source,
      state: "loaded",
      reason: null,
      detail: this.checkConfigUi(spec.manifest),
    });
    if (old) await this.disposeQuietly(old, drainMs);
    this.log.info("plugin reloaded", { plugin, generation: inst.generation });
    return inst;
  }

  /** 生效实例按依赖拓扑排序（解析不了时退回注册表顺序）。 */
  private topoOrder(): ExtensionInstance[] {
    const all = this.registry.all();
    try {
      const order = resolveExtensions(
        all.map((i) => i.manifest),
        SDK_VERSION,
      ).map((m) => m.name);
      return order.flatMap((n) => {
        const i = this.registry.current(n);
        return i ? [i] : [];
      });
    } catch {
      return all;
    }
  }

  /**
   * 提供方实例变了（撤销 / 替换）之后的连锁：先一次性收集受影响的插件（`requires` / `optional` 这些能力的，
   * 以及间接依赖它们的——菱形依赖只收一次），再按拓扑序逐个处理：必需能力已无提供方的卸下（dependency），
   * 其余重新加载一次。最后把此前因依赖卸下、现在能满足的插件加回来。返回连锁卸下的插件名。
   * `skip`：本轮刚加载的插件（已按新的提供方 setup，不再重新加载）。
   */
  private async cascade(
    caps: ExtensionPointRef[],
    drainMs: number,
    skip: ReadonlySet<string> = new Set(),
  ): Promise<string[]> {
    const removed: string[] = [];
    const order = this.topoOrder();
    const changing = new Set(caps);
    const affected: string[] = [];
    for (const i of order) {
      const deps = [...(i.manifest.requires ?? []), ...(i.manifest.optional ?? [])];
      if (!deps.some((c) => changing.has(c))) continue;
      if (skip.has(i.name)) continue;
      affected.push(i.name);
      for (const c of i.manifest.provides) changing.add(c);
    }
    const providedNow = () => new Set(this.registry.all().flatMap((i) => [...i.provided.keys()]));
    for (const name of affected) {
      const i = this.registry.current(name);
      if (!i) continue;
      if ((i.manifest.requires ?? []).some((c) => !providedNow().has(c))) {
        if (await this.doUnload(name, drainMs, "dependency")) removed.push(name);
        continue;
      }
      try {
        await this.doReload(name, drainMs);
      } catch (err) {
        if (this.closed) throw err;
        this.log.error("dependent plugin reload failed; it keeps its previous instance", {
          plugin: name,
          err,
        });
      }
    }
    // 此前因依赖卸下的：必需能力都有提供方了就加回来（加回来的可能又满足别的，反复直到不动点）
    for (let progress = true; progress; ) {
      progress = false;
      for (const name of [...this.unloadedForDependency]) {
        const spec = this.specs.get(name);
        if (!spec || this.registry.current(name)) {
          this.unloadedForDependency.delete(name);
          continue;
        }
        const available = providedNow();
        if (!(spec.manifest.requires ?? []).every((c) => available.has(c))) continue;
        if (!(await this.refreshConfigForRestore(name, spec))) {
          this.unloadedForDependency.delete(name);
          continue;
        }
        try {
          await this.doReload(name, drainMs);
          progress = true;
        } catch (err) {
          if (this.closed) throw err;
          this.log.error("plugin reload after its dependency came back failed", {
            plugin: name,
            err,
          });
          this.unloadedForDependency.delete(name);
        }
      }
    }
    return removed;
  }

  /** 撤销实例；失败只记 error（已从注册表摘下，不影响其余）。 */
  private async disposeQuietly(inst: ExtensionInstance, drainMs: number): Promise<void> {
    if (!this.registry.current(inst.name)) this.silentToolWarnings.delete(inst.name);
    try {
      await inst.dispose({ drainMs, disposeTimeoutMs: this.disposeTimeoutMs() });
    } catch (err) {
      this.log.error("plugin dispose failed", { plugin: inst.name, err });
    }
  }

  /**
   * Close plugins in reverse load order so dependants stop first. Runs have already stopped.
   * Queue workers finish their active jobs. Closing is idempotent and rejects unload and reload.
   * A running load stops its migrations and closes its setup context immediately. The load
   * abandons setup at its next checkpoint.
   * Wait at most `lifecycleWaitMs` (2 s by default) for an ongoing unload or reload, then close
   * setup contexts and remaining instances. Log a plugin's close failure and continue.
   */
  async close(opts: { lifecycleWaitMs?: number } = {}): Promise<void> {
    this.closed = true;
    this.kernelOwned.abort();
    this.silentToolWarnings.clear();
    this.grantEpoch.stop();
    const demandStopped = this.laneDemand?.stop();
    this.unobserveEpochLag();
    const backend = this.backend;
    backend?.stop();
    await this.epochReader
      .close()
      .catch((err: unknown) => this.log.warn("closing the grant epoch connection failed", { err }));
    this.abort.abort();
    this.revokeIsolatedInvocations({});
    await this.migrating?.catch(() => {});
    const lifecycleWaitMs = opts.lifecycleWaitMs ?? CLOSE_LIFECYCLE_WAIT_MS;
    const preparing = [...this.installStages.keys()].map((name) => this.discardStage(name));
    const staged = [...this.isolatedCutovers.values()].flatMap(({ candidate }) =>
      candidate ? [this.disposeQuietly(candidate, 0)] : [],
    );
    this.withdrawnCutovers.clear();
    await waitWithin(
      Promise.allSettled([this.lifecycle, demandStopped, ...preparing, ...staged]),
      lifecycleWaitMs,
    );
    // 升级时被替换、后台排空中的旧实例：同样最多等 lifecycleWaitMs，之后强制撤销（中止在途调用、不再排空），
    // 赶在共用资源（Redis / PG）关闭之前
    if (this.retiring.size > 0) {
      await waitWithin(Promise.allSettled([...this.retiring.values()]), lifecycleWaitMs);
      await Promise.allSettled(
        [...this.retiring.keys()].map((old) =>
          old.hurry().catch((err: unknown) => {
            this.log.warn("plugin close failed", { plugin: old.name, err });
          }),
        ),
      );
    }
    const settingUp = this.settingUp;
    this.settingUp = undefined;
    await settingUp?.close().catch((e: unknown) => {
      this.log.error("plugin close failed", { err: e });
    });
    for (const inst of this.registry.all().reverse()) {
      this.registry.deactivate(inst.name);
      try {
        await inst.dispose({
          drainMs: 0,
          waitQueueJobs: true,
          disposeTimeoutMs: this.disposeTimeoutMs(),
        });
        this.log.info("plugin closed", { plugin: inst.name });
      } catch (e) {
        this.log.error("plugin close failed", { plugin: inst.name, err: e });
      }
    }
    await backend?.endSession().catch(() => {
      this.log.warn("Could not confirm the end of the extension sandbox session");
    });
    // Every isolated call has ended: book and flush this replica's last usage increments.
    await this.usageFlusher.stop();
    await this.personalSlots?.endSession();
  }

  /** The replica's sandbox backend for `isolation`, built once (the guard of this node). */
  private sandboxBackend(isolation: IsolationConfig): SandboxBackend {
    if (!this.backend) {
      const config = this.config.get();
      this.backend = new EngineBackend({
        isolation,
        session: this.sandboxSession,
        databaseUrl: config.db.url,
        allowInsecureLoopback: config.net.allowInsecureLoopback,
        onCapacityError: (err) =>
          this.log.warn("reading the node's sandbox budget failed", { err }),
      });
    }
    return this.backend;
  }

  /**
   * The resolved `extensionHost.capacity` (preset plus explicit fields), read at every isolated
   * admission and lane start so hot fields apply at once. Invalid fields fell back to the preset
   * when the config was parsed; the config service logs them.
   */
  private capacity(): IsolatedCapacity {
    const from = this.config.get().extensionHost?.capacity;
    if (this.capacityCache?.from !== from || this.capacityCache === undefined) {
      this.capacityCache = { from, limits: resolveCapacity(from) };
    }
    return this.capacityCache.limits;
  }
}
