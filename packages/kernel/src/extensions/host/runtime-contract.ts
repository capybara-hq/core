import type { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionManifest, ExtensionPointRef, LocalizedName } from "@capybara-hq/plugin-sdk";
import type { core } from "zod";
import type { KernelAppOptions } from "../../app.js";
import type { TRIGGER_EVENTS_BACKEND } from "../../automations/events/token.js";
import type { IsolatedCapacity } from "../../config/capacity-presets.js";
import type { ExternalConversationsBackend } from "../../conversations/external/external-conversations.service.js";
import type { EXTERNAL_CONVERSATIONS_BACKEND } from "../../conversations/external/token.js";
import type {
  DeviceAccessBackend,
  InboxBackend,
  KernelDeps,
  KernelExtensionContext,
  ListingHistorySource,
  PluginReadsBackend,
  Route,
  TriggersBackend,
} from "../../ctx/create-ctx.js";
import type { ExtensionEffects } from "../../ctx/durable-effects.service.js";
import type { ExtensionEffectKeys } from "../../ctx/durable-keys.js";
import type {
  ExtensionDbConnection,
  ExtensionDbIdentity,
  extensionDbPool,
} from "../../db/extension-db.js";
import type {
  CredentialRecoveryBound,
  ExtensionCredentialRecovery,
  ExtensionDbPoolControl,
} from "../../db/extension-db-pool.js";
import type { ServiceEventsBackend } from "../../device-access/service-events.js";
import type {
  DEVICE_ACCESS_BACKEND,
  LISTING_HISTORY_BACKEND,
  SERVICE_EVENTS_BACKEND,
} from "../../device-access/token.js";
import type { INBOX_ITEMS_BACKEND } from "../../inbox/token.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type {
  KERNEL_CHANNEL_FIXTURE,
  KERNEL_FIXTURE_TRUST,
  KERNEL_ISOLATION_TEST_SEAMS,
  KERNEL_KV_WRITE_FIXTURE,
  KERNEL_SOURCE_FIXTURE_GRANT,
} from "../../lifecycle/tokens.js";
import type { KernelLogger } from "../../log.js";
import type { PLUGIN_READS_BACKEND } from "../../plugin-reads/token.js";
import type { E2bCreateBackend } from "../../sandbox/e2b-create.js";
import type { E2B_CREATE_BACKEND } from "../../sandbox/e2b-create-token.js";
import type { E2bEndpoint } from "../../sandbox/provider-transports/e2b-endpoint.js";
import type { ConnectorReferences } from "../../tools/connector-references.js";
import type { PendingExtension } from "../admission.js";
import type { InstallWarmPermit } from "../approved-permissions.js";
import type { ExtensionDbLogins } from "../db-logins.js";
import type { DeploymentProfileLease } from "../deployment-profile.js";
import type { EffectiveConfigs } from "../effective-config.js";
import type { HostIsolation } from "../execution-realm.js";
import type { GrantEpoch, grantEpochReader } from "../grant-epoch.js";
import type { HookRegistry } from "../hooks.js";
import type { DesiredExtension, ExtensionInstalls } from "../installs.js";
import type { ExtensionInstance, ImportTracker, LoadDeps } from "../instance.js";
import type { IsolatedSectionGrant } from "../isolated/admission.js";
import type { IsolatedInvocationGrants, IsolatedRevocation } from "../isolated/authorization.js";
import type { SandboxBackend, SandboxProbe } from "../isolated/backend.js";
import type { PersonalStoreSlots } from "../isolated/backends/personal-store.js";
import type { CapacityOverrides } from "../isolated/capacity-overrides.js";
import type { CodecSinkBudget } from "../isolated/codecs/index.js";
import type { LaneDemandStore } from "../isolated/demand.js";
import type { IsolatedExtensionQuota, IsolatedLanes } from "../isolated/lanes.js";
import type { OrgLabels } from "../isolated/metrics.js";
import type { NetworkPolicyCache } from "../isolated/network-policy-cache.js";
import type { StorageReadiness } from "../isolated/storage-readiness.js";
import type { ExtensionTier, RevisionPlacement } from "../isolated/tier.js";
import type { ExtensionUsageCounters, ExtensionUsageFlusher } from "../isolated/usage.js";
import type { PermissionSet } from "../permission-set.js";
import type { ExtensionRegistry } from "../registry.js";
import type { ExtensionRevisionApprovals, RevisionFacts } from "../revision-approvals.js";
import type { ExtensionRevisionGrants } from "../revision-grants.js";
import type { RevisionReviews } from "../revision-review.js";
import type { AdmissionLeaseState, GrantSurface, RevisionLeases } from "../revocation-leases.js";
import type { ExtensionLoadStatus, ExtensionSource, ReplicaStatusStore } from "../sources.js";
import type {
  Activation,
  HostAdmission,
  ImportedEntry,
  InstallCandidate,
  InstalledExtensionLoader,
  InstallFailureReason,
  InstallStage,
  InstanceSpec,
  IsolatedCutover,
  IsolatedSource,
  PlacementDraft,
  PredecessorState,
  PreparedReload,
  StorageStartup,
} from "./types.js";

export type HostAppOptions = Pick<
  KernelAppOptions,
  | "resolveFrom"
  | typeof KERNEL_SOURCE_FIXTURE_GRANT
  | typeof KERNEL_KV_WRITE_FIXTURE
  | typeof KERNEL_CHANNEL_FIXTURE
  | typeof KERNEL_FIXTURE_TRUST
  | typeof KERNEL_ISOLATION_TEST_SEAMS
>;

export type HostEffectiveConfigs = Pick<EffectiveConfigs, "get"> &
  Partial<Pick<EffectiveConfigs, "forArkDiscovery">>;

export type HostModules = {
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
};

export type HostRevisionApprovals = Pick<
  ExtensionRevisionApprovals,
  "startGate" | "installedRevision" | "promoteIfCurrent" | "decideRevisionWithGrant"
>;

export type HostDbLogins = Pick<ExtensionDbLogins, "oweVerifierReassert">;
export type HostRevisionReviews = Pick<RevisionReviews, "autoGrant">;
export type HostCapacityOverrides = Pick<CapacityOverrides, "readFor">;
export type HostConnectorReferences = Pick<ConnectorReferences, "claim">;
export type HostPendingGrants = Pick<ExtensionRevisionGrants, "owePendingProviderStops">;

/**
 * Structural internal view of `ExtensionHost` passed to stateless helper modules under `./host/`.
 * Keeping state fields and hookable methods directly on `ExtensionHost` preserves compatibility
 * with `Object.create(ExtensionHost.prototype)` test fixtures, bracket-notation field accesses,
 * and `vi.spyOn(host, ...)` spies while keeping the module import graph strictly acyclic.
 */
export interface HostRuntime {
  readonly registry: ExtensionRegistry;
  readonly installs: ExtensionInstalls;
  readonly status: ReplicaStatusStore;
  readonly config: KernelConfigService;
  readonly allowances: import("../../orgs/network-allowances.service.js").OrgNetworkAllowances;
  readonly log: KernelLogger;
  readonly options: HostAppOptions;
  readonly effective: HostEffectiveConfigs;
  readonly modules?: HostModules;
  readonly dbIdentity: ExtensionDbIdentity;
  readonly revisionApprovals?: HostRevisionApprovals;
  readonly dbLogins?: HostDbLogins;
  readonly revisionReviews?: HostRevisionReviews;
  readonly capacityOverrides?: HostCapacityOverrides;
  readonly laneDemand?: LaneDemandStore;
  readonly connectorReferences?: HostConnectorReferences;
  readonly pendingGrants?: HostPendingGrants;
  readonly profile?: DeploymentProfileLease;

  readonly hooks: HookRegistry;
  readonly kernelDbHandle: KernelDb;
  readonly deps: KernelDeps;
  readonly resolveFrom: string;
  readonly sandboxSession: string;
  readonly declaredIsolation: Map<string, IsolatedSource>;
  readonly quota: Map<string, IsolatedExtensionQuota>;
  readonly codecSinkBudget: CodecSinkBudget;
  readonly policyInputBudget: CodecSinkBudget;
  readonly isolatedAuthority: WeakMap<ExtensionInstance, AbortController>;
  requiredStorage: { name: string; sha256: string | null; mayBeNew: boolean } | undefined;
  storageReason: string;
  readonly storageContext: ReturnType<typeof AsyncLocalStorage.snapshot>;
  readonly stopStorageProbes: AbortController;
  initialStorage: { name: string; sha256: string | null } | undefined;
  readonly storageGates: WeakMap<ExtensionInstance, StorageReadiness>;
  readonly coldStorage: WeakMap<
    ExtensionInstance,
    StorageStartup & { deadline: number; rechecked: boolean }
  >;
  readonly isolatedLanes: WeakMap<ExtensionInstance, IsolatedLanes>;
  readonly isolatedWarmChecks: WeakMap<
    ExtensionInstance,
    (orgId?: string, startup?: StorageStartup) => Promise<boolean>
  >;
  readonly isolatedCutovers: Map<string, IsolatedCutover>;
  readonly withdrawnCutovers: Map<string, ExtensionInstance>;
  demandReplicaCount: number;
  nextReplicaCountRead: number;
  replicaCountReading: Promise<void> | undefined;
  readonly laneStartWarnings: (key: string, emit: (suppressed: number) => void) => void;
  readonly dbPools: Map<string, Set<ExtensionDbPoolControl>>;
  readonly credentialRecoveries: CredentialRecoveryBound;
  readonly degradedLogins: Set<string>;
  readonly isolatedGrants: IsolatedInvocationGrants;
  readonly revisionLeases: RevisionLeases;
  e2b: E2bEndpoint | undefined;
  readonly kernelOwned: AbortController;
  readonly grantEpoch: GrantEpoch;
  readonly networkPolicies: NetworkPolicyCache;
  readonly epochReader: ReturnType<typeof grantEpochReader>;
  readonly orgLabels: OrgLabels;
  readonly usageCounters: ExtensionUsageCounters;
  readonly usageFlusher: ExtensionUsageFlusher;
  readonly unobserveEpochLag: () => void;
  backend: SandboxBackend | undefined;
  personalSlots?: PersonalStoreSlots;
  capacityCache: { from: unknown; limits: IsolatedCapacity } | undefined;
  readonly executionTier: Map<string, ExtensionTier>;
  policyExpected: Map<string, readonly string[]>;
  readonly specs: Map<string, InstanceSpec>;
  readonly unloadedForDependency: Set<string>;
  readonly generations: Map<string, number>;
  readonly imports: ImportTracker;
  lifecycle: Promise<unknown>;
  installedCache: { at: number; names: Promise<Set<string>> } | undefined;
  readonly pendingPlugins: PendingExtension[];
  readonly pendingActivations: Map<string, Activation>;
  readonly declaredActivations: Map<string, Activation>;
  readonly prepared: Map<string, InstallCandidate>;
  readonly importedManifests: Map<string, { sha256: string; manifest: ExtensionManifest }>;
  readonly installRows: Map<string, { version: string; sha256: string }>;
  readonly failedStatusWrites: Map<string, ExtensionLoadStatus>;
  installProvides: Map<ExtensionPointRef, string[]>;
  readonly loggedFailures: Map<string, string>;
  readonly warnedConflicts: Set<string>;
  readonly retiring: Map<ExtensionInstance, Promise<void>>;
  readonly declaredInfo: Map<
    string,
    { source: "config"; manifest: ExtensionManifest; set: PermissionSet; facts: RevisionFacts }
  >;
  readonly declaredDisplayNames: Map<string, LocalizedName>;
  readonly sources: Map<string, { source: ExtensionSource; sha256: string | null }>;
  didLoad: boolean;
  installLoader: InstalledExtensionLoader | undefined;
  closed: boolean;
  readonly abort: AbortController;
  migrating: Promise<unknown> | undefined;
  settingUp: KernelExtensionContext | undefined;
  readonly configValidity: Map<string, boolean>;
  readonly configReported: Map<string, string>;
  readonly configUiWarned: Set<string>;
  readonly silentToolWarnings: Map<string, { revision: string; names: Set<string> }>;
  readonly autoGrantSkipsLogged: Set<string>;
  isolationState: HostIsolation | undefined;
  lastProbe: { result: SandboxProbe; at: Date } | undefined;
  unavailableLogged: Set<string>;
  placements: RevisionPlacement[];
  placementDraft: PlacementDraft | undefined;
  connectionBudgetWarned: boolean;
  readonly installStages: Map<string, InstallStage>;
  readonly predecessors: WeakMap<ExtensionInstance, PredecessorState>;
  stopping: boolean;
  readonly drainingRoutes: WeakSet<Route>;
  readonly drainingInstances: Set<ExtensionInstance>;
  startupReports?: Map<ExtensionInstance, { ready: () => number; report: () => void }>;
  readonly startupPending: Set<ExtensionInstance>;
  startupWarmMs: number;
  routeIsolationTargets: Map<string, Pick<DesiredExtension, "sha256" | "version">>;
  readonly routeIsolationChecks: Map<string, { expiresAt: number; authorized: Promise<boolean> }>;
  workersOpen: boolean;
  pendingWorkers: (() => void)[];

  // Methods dispatched through ExtensionHost (preserves spies & prototype fixtures).
  readonly extensionConfig: Record<string, unknown>;
  readonly autoApprove: boolean;
  readonly loadDeps: LoadDeps;
  createPersonalSlots(
    deployment: string,
    role: string,
    profile: DeploymentProfileLease,
  ): PersonalStoreSlots;
  assertProfile(): void;
  drainMs(): number;
  disposeTimeoutMs(): number;
  reloadSetupTimeoutMs(): number;
  capacity(): IsolatedCapacity;
  hostIsolation(): HostIsolation;
  probeIsolation(): Promise<HostIsolation>;
  grantSurfaces(desired: DesiredExtension[]): Promise<Map<string, GrantSurface> | undefined>;
  noteDisplayNames(entries: ImportedEntry[]): Promise<void>;
  claimNames(entries: ImportedEntry[]): Promise<void>;
  noteDeclared(manifests: ExtensionManifest[], sets: Map<string, PermissionSet>): void;
  declaredAdmission(
    manifests: readonly ExtensionManifest[],
    sets: ReadonlyMap<string, PermissionSet>,
  ): Promise<Map<string, HostAdmission>>;
  autoGrantInstall(name: string): Promise<void>;
  rawConfigOf(name: string, schema: core.$ZodType | undefined): Promise<unknown>;
  reportSecrets(schema: core.$ZodType | undefined, config: unknown): void;
  isolatedGrantFor(spec: {
    manifest: { name: string; version: string };
    source: ExtensionSource;
    sha256: string | null;
    isolated?: IsolatedSource | undefined;
  }): Promise<IsolatedSectionGrant | undefined>;
  applyInstalls(
    loader: InstalledExtensionLoader,
    desired: DesiredExtension[],
    startup: boolean,
    electAmong?: DesiredExtension[],
  ): Promise<Map<ExtensionPointRef, string[]>>;
  reportAdmissionRefusal(
    plugin: string,
    sha256: string,
    detail: string,
    action: string,
  ): Promise<void>;
  logFailure(
    plugin: string,
    sha256: string | null,
    reason: InstallFailureReason,
    err: unknown,
    fields: Record<string, unknown>,
  ): void;
  checkConfigUi(manifest: ExtensionManifest): string | null;
  writeStatus(s: ExtensionLoadStatus): Promise<void>;
  activate(
    a: Activation,
    setupTimeoutMs?: number,
    startup?: boolean,
  ): Promise<ExtensionInstance | undefined>;
  refreshDemandReplicaCount(): Promise<void>;
  switchGeneration(inst: ExtensionInstance, drainMs?: number): ExtensionInstance | undefined;
  assertStorageReady(): void;
  prepareStorage(
    inst: ExtensionInstance,
    recover?: boolean,
    startup?: AbortSignal,
    cold?: boolean,
  ): Promise<void>;
  setupReplacement(
    spec: InstanceSpec,
    timeoutMs?: number,
    admission?: AdmissionLeaseState,
    drainMs?: number,
  ): Promise<ExtensionInstance>;
  prewarmCutover(reload: PreparedReload, cutover: IsolatedCutover): Promise<boolean>;
  cancelWarmCutover(plugin: string): void;
  retire(old: ExtensionInstance): void;
  withdrawDisabledCutover(plugin: string): void;
  revokeIsolatedInvocations(scope: IsolatedRevocation): void;
  converge(periodic?: boolean): Promise<void>;
  refreshPolicyExpectations(desired: readonly DesiredExtension[]): Promise<void>;
  expectedPolicy(mount: string): string[];
  sourceOf(plugin: string): ExtensionSource | undefined;
  declared(): Map<string, ExtensionSource>;
  enabledPlugins(orgId: string): Promise<Set<string>>;
  openExtensionDb(
    identity: ExtensionDbConnection,
    name: string,
  ): ReturnType<typeof extensionDbPool>;
  credentialRecovery(name: string): ExtensionCredentialRecovery;
  e2bEndpoint(): E2bEndpoint;
  setup(
    spec: InstanceSpec,
    timeoutMs?: number,
    admission?: AdmissionLeaseState,
    stage?: {
      permit: InstallWarmPermit;
      beforeBind: (lanes: IsolatedLanes, policy: boolean) => Promise<void>;
    },
  ): Promise<ExtensionInstance>;
  unavailable(plugin: string): Promise<boolean>;
  routes(): Route[];
  serial<T>(fn: () => Promise<T>): Promise<T>;
  reload(plugin: string, opts?: { drainMs?: number }): Promise<ExtensionInstance>;
  doUnload(
    plugin: string,
    drainMs: number,
    reason: "dependency" | null,
  ): Promise<ExtensionInstance | undefined>;
  assertCurrentInstall(spec: InstanceSpec): Promise<AdmissionLeaseState | undefined>;
  assertDeclaredAdmitted(spec: InstanceSpec): Promise<AdmissionLeaseState | undefined>;
  prepareReload(
    plugin: string,
    replacement?: InstanceSpec,
    prewarm?: boolean,
    drainMs?: number,
  ): Promise<PreparedReload>;
  publishReload(reload: PreparedReload, drainMs: number): Promise<ExtensionInstance>;
  cascade(
    caps: ExtensionPointRef[],
    drainMs: number,
    skip?: ReadonlySet<string>,
  ): Promise<string[]>;
  disposeQuietly(inst: ExtensionInstance, drainMs: number): Promise<void>;
  finishWarmReload(
    reload: PreparedReload,
    cutover: IsolatedCutover,
    drainMs: number,
  ): Promise<ExtensionInstance>;
}
