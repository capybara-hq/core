import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type {
  DroppedUiContribution,
  ExtensionManifest,
  ExtensionPointRef,
  LocalizedName,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import type { Redis } from "ioredis";
import type { core } from "zod";
import type { IsolatedCapacity } from "../config/capacity-presets.js";
import type { BusSubscriber } from "../ctx/bus.js";
import {
  type KernelDeps,
  type KernelExtensionContext,
  queryEnabledPlugins,
  type Route,
} from "../ctx/create-ctx.js";
import { EXTENSION_NET_SEAMS, type ExtensionNetSeams } from "../ctx/net.js";
import type { Keyring } from "../ctx/secrets.js";
import {
  ConfiguredExtensionDbIdentity,
  type ExtensionDbConnection,
  type ExtensionDbIdentity,
} from "../db/extension-db.js";
import {
  CredentialRecoveryBound,
  type ExtensionCredentialRecovery,
  type ExtensionDbPoolControl,
} from "../db/extension-db-pool.js";
import { DialInAccess } from "../dial-in/access.js";
import type { PluginRouteTable } from "../http/plugin-dispatch.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_LOGGER, KEYRING, REDIS, REDIS_SUBSCRIBER } from "../infra/tokens.js";
import { KERNEL_APP_OPTIONS, type KernelFixtureTrust } from "../lifecycle/tokens.js";
import type { KernelLogger } from "../log.js";
import { ModelEmbeddings } from "../models/embeddings.js";
import { ModelImages } from "../models/images.js";
import { OrgNetworkAllowances } from "../orgs/network-allowances.service.js";
import { DeviceReports } from "../sandbox/device-reports.js";
import type { E2bEndpoint } from "../sandbox/provider-transports/e2b-endpoint.js";
import { ShareLiveness } from "../shares/liveness.js";
import { ConnectorReferences } from "../tools/connector-references.js";
import { EmbedTickets } from "../ui/embed-tickets.js";
import type { PendingExtension } from "./admission.js";
import type { InstallWarmPermit } from "./approved-permissions.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { DeploymentProfileLease } from "./deployment-profile.js";
import { EffectiveConfigs } from "./effective-config.js";
import type { HostIsolation } from "./execution-realm.js";
import type { GrantEpoch, grantEpochReader } from "./grant-epoch.js";
import type { HookRegistry } from "./hooks.js";
import * as hostActivation from "./host/activation.js";
import * as hostAdmission from "./host/admission.js";
import * as hostConfig from "./host/config.js";
import * as hostCutover from "./host/cutover.js";
import * as hostInstalls from "./host/installs.js";
import * as hostLifecycle from "./host/lifecycle.js";
import * as hostLoad from "./host/load.js";
import * as hostPrewarm from "./host/prewarm.js";
import * as hostQueries from "./host/queries.js";
import type * as hostContract from "./host/runtime-contract.js";
import * as hostRuntimeInit from "./host/runtime-init.js";
import { type SetupStageHandle, setupHostInstance } from "./host/setup.js";
import * as hostStaging from "./host/staging.js";
import * as hostStatic from "./host/static.js";
import * as hostStatus from "./host/status.js";
import * as hostStorage from "./host/storage.js";
import type * as hostTypes from "./host/types.js";
import {
  CUTOVER_LANE_WARMUP_MS,
  type DeclaredExtensionInfo,
  type ExtensionLoadPlan,
  type InspectedExtension,
  type InstalledExtensionLoader,
  type InstallFailureReason,
  type LoadedUiContribution,
  missingIdentity,
} from "./host/types.js";
import { type DesiredExtension, ExtensionInstalls } from "./installs.js";
import { type ExtensionInstance, ImportTracker, type LoadDeps } from "./instance.js";
import type { IsolatedInvocationGrants, IsolatedRevocation } from "./isolated/authorization.js";
import type { SandboxBackend, SandboxProbe } from "./isolated/backend.js";
import type { PersonalStoreSlots } from "./isolated/backends/personal-store.js";
import { CapacityOverrides } from "./isolated/capacity-overrides.js";
import { CodecSinkBudget } from "./isolated/codecs/index.js";
import { LaneDemandStore } from "./isolated/demand.js";
import {
  type IsolatedExtensionQuota,
  type IsolatedLanes,
  warningWindow,
} from "./isolated/lanes.js";
import type { OrgLabels } from "./isolated/metrics.js";
import type { NetworkPolicyCache } from "./isolated/network-policy-cache.js";
import type { ReplicaIsolationRecord } from "./isolated/status.js";
import type { StorageReadiness } from "./isolated/storage-readiness.js";
import type { ExtensionTier, RevisionPlacement } from "./isolated/tier.js";
import { ExtensionUsageCounters, type ExtensionUsageFlusher } from "./isolated/usage.js";
import type { PermissionSet } from "./permission-set.js";
import { type ExtensionPointEntry, ExtensionRegistry } from "./registry.js";
import { ExtensionRevisionApprovals } from "./revision-approvals.js";
import { ExtensionRevisionGrants } from "./revision-grants.js";
import { RevisionReviews } from "./revision-review.js";
import type { AdmissionLeaseState, LeaseState, RevisionLeases } from "./revocation-leases.js";
import { type ExtensionLoadStatus, type ExtensionSource, ReplicaStatusStore } from "./sources.js";

export { deploymentConfigHash } from "./config-hash.js";
export {
  assertSecretsReachable,
  declaredRevisionFacts,
  isolatedModelStart,
  reviewedIsolatedRevisionOf,
  storageCandidates,
  storagePrerequisites,
} from "./host/manifests.js";
export { CutoverAuthorityError, CutoverCapacityError, GRANT_UNAVAILABLE } from "./host/types.js";
export type {
  DeclaredExtensionInfo,
  ExtensionLoadPlan,
  ExtensionPointEntry,
  InspectedExtension,
  InstalledExtensionLoader,
  InstallFailureReason,
  LoadedUiContribution,
};

/** Resolves extensions and their configuration, runs migrations and registers capabilities. */
@Injectable()
export class ExtensionHost {
  static migrateOnly(specifiers: string[], opts: hostStatic.MigrateOnlyOptions) {
    return hostStatic.migrateOnlyExtensions(specifiers, opts);
  }
  static declaredNames(
    specifiers: string[],
    opts: KernelFixtureTrust & { resolveFrom?: string; maxPackageBytes?: number } = {},
  ): Promise<Set<string>> {
    return hostStatic.declaredExtensionNames(specifiers, opts);
  }
  static inspect(
    specifiers: string[],
    opts: KernelFixtureTrust & { resolveFrom?: string; maxPackageBytes?: number } = {},
  ): Promise<InspectedExtension[]> {
    return hostStatic.inspectExtensions(specifiers, opts);
  }

  protected readonly declaredIsolation = new Map<string, hostTypes.IsolatedSource>();
  protected readonly quota = new Map<string, IsolatedExtensionQuota>();
  protected readonly codecSinkBudget = new CodecSinkBudget();
  protected readonly policyInputBudget = new CodecSinkBudget();
  protected readonly isolatedAuthority = new WeakMap<ExtensionInstance, AbortController>();
  protected requiredStorage: hostTypes.RequiredStorageState | undefined;
  protected storageReason = "not registered";
  protected readonly storageContext = AsyncLocalStorage.snapshot();
  protected readonly stopStorageProbes = new AbortController();
  protected initialStorage: hostTypes.InitialStorageState | undefined;
  protected readonly storageGates = new WeakMap<ExtensionInstance, StorageReadiness>();
  protected readonly coldStorage = new WeakMap<ExtensionInstance, hostTypes.ColdStorageState>();
  protected readonly isolatedLanes = new WeakMap<ExtensionInstance, IsolatedLanes>();
  protected readonly isolatedWarmChecks = new WeakMap<
    ExtensionInstance,
    hostTypes.IsolatedWarmCheck
  >();
  protected readonly isolatedCutovers = new Map<string, hostTypes.IsolatedCutover>();
  protected readonly withdrawnCutovers = new Map<string, ExtensionInstance>();
  protected demandReplicaCount = 1;
  protected nextReplicaCountRead = 0;
  protected replicaCountReading: Promise<void> | undefined;
  protected readonly laneStartWarnings = warningWindow(60_000);
  protected readonly dbPools = new Map<string, Set<ExtensionDbPoolControl>>();
  protected readonly credentialRecoveries = new CredentialRecoveryBound();
  protected readonly degradedLogins = new Set<string>();
  protected readonly isolatedGrants: IsolatedInvocationGrants;
  protected readonly revisionLeases: RevisionLeases;
  protected e2b: E2bEndpoint | undefined;
  protected readonly kernelOwned = new AbortController();
  protected readonly kernelDbHandle: KernelDb;
  protected readonly grantEpoch: GrantEpoch;
  protected readonly networkPolicies: NetworkPolicyCache;
  protected readonly epochReader: ReturnType<typeof grantEpochReader>;
  protected readonly orgLabels: OrgLabels;
  protected readonly usageCounters = new ExtensionUsageCounters();
  protected readonly usageFlusher: ExtensionUsageFlusher;
  protected readonly unobserveEpochLag: () => void;
  protected readonly sandboxSession = randomUUID();
  protected backend: SandboxBackend | undefined;
  protected personalSlots?: PersonalStoreSlots;
  protected capacityCache: { from: unknown; limits: IsolatedCapacity } | undefined;
  protected readonly executionTier = new Map<string, ExtensionTier>();
  protected policyExpected = new Map<string, readonly string[]>();
  /** Runs the hooks of this process's active plugin instances. */
  readonly hooks: HookRegistry;
  protected readonly specs = new Map<string, hostTypes.InstanceSpec>();
  protected readonly unloadedForDependency = new Set<string>();
  protected readonly generations = new Map<string, number>();
  protected readonly imports = new ImportTracker();
  protected lifecycle: Promise<unknown> = Promise.resolve();
  protected installedCache: hostTypes.InstalledCacheEntry | undefined;
  protected readonly pendingPlugins: PendingExtension[] = [];
  protected readonly pendingActivations = new Map<string, hostTypes.Activation>();
  protected readonly declaredActivations = new Map<string, hostTypes.Activation>();
  protected readonly prepared = new Map<string, hostTypes.InstallCandidate>();
  protected readonly importedManifests = new Map<string, hostTypes.ImportedManifestEntry>();
  protected readonly installRows = new Map<string, hostTypes.InstallRowEntry>();
  protected readonly failedStatusWrites = new Map<string, ExtensionLoadStatus>();
  protected installProvides = new Map<ExtensionPointRef, string[]>();
  protected readonly loggedFailures = new Map<string, string>();
  protected readonly warnedConflicts = new Set<string>();
  protected readonly retiring = new Map<ExtensionInstance, Promise<void>>();
  protected readonly declaredInfo = new Map<string, hostTypes.DeclaredInfoEntry>();
  protected readonly declaredDisplayNames = new Map<string, LocalizedName>();
  protected readonly sources = new Map<string, hostTypes.SourceEntry>();
  protected didLoad = false;
  protected installLoader: InstalledExtensionLoader | undefined;
  protected closed = false;
  protected readonly abort = new AbortController();
  protected migrating: Promise<unknown> | undefined;
  protected settingUp: KernelExtensionContext | undefined;
  protected readonly resolveFrom: string;
  protected readonly deps: KernelDeps;
  protected readonly configValidity = new Map<string, boolean>();
  protected readonly configReported = new Map<string, string>();
  protected readonly configUiWarned = new Set<string>();
  protected readonly silentToolWarnings = new Map<string, hostTypes.SilentToolWarningEntry>();
  protected readonly autoGrantSkipsLogged = new Set<string>();
  protected isolationState: HostIsolation | undefined;
  protected lastProbe: { result: SandboxProbe; at: Date } | undefined;
  protected unavailableLogged = new Set<string>();
  protected placements: RevisionPlacement[] = [];
  protected placementDraft: hostTypes.PlacementDraft | undefined;
  protected connectionBudgetWarned = false;
  protected readonly installStages = new Map<string, hostTypes.InstallStage>();
  protected readonly predecessors = new WeakMap<ExtensionInstance, hostTypes.PredecessorState>();
  protected stopping = false;
  protected readonly drainingRoutes = new WeakSet<Route>();
  protected readonly drainingInstances = new Set<ExtensionInstance>();
  protected startupReports?: Map<ExtensionInstance, hostTypes.StartupReportEntry>;
  protected readonly startupPending = new Set<ExtensionInstance>();
  protected startupWarmMs = CUTOVER_LANE_WARMUP_MS;
  protected routeIsolationTargets = new Map<string, hostTypes.RouteIsolationTarget>();
  protected readonly routeIsolationChecks = new Map<string, hostTypes.RouteIsolationCheck>();
  protected workersOpen = true;
  protected pendingWorkers: (() => void)[] = [];

  constructor(
    @Inject(ExtensionRegistry) protected readonly registry: ExtensionRegistry,
    @Inject(ExtensionInstalls) protected readonly installs: ExtensionInstalls,
    @Inject(ReplicaStatusStore) protected readonly status: ReplicaStatusStore,
    @Inject(KernelConfigService) protected readonly config: KernelConfigService,
    @Inject(KernelDb) kdb: KernelDb,
    @Inject(REDIS) redis: Redis,
    @Inject(REDIS_SUBSCRIBER) busSubscriber: BusSubscriber,
    @Inject(KEYRING) keyring: Keyring,
    @Inject(EmbedTickets) embedTokens: EmbedTickets,
    @Inject(ShareLiveness) shares: ShareLiveness,
    @Inject(LockService) locks: LockService,
    @Inject(KERNEL_LOGGER) protected readonly log: KernelLogger,
    @Inject(KERNEL_APP_OPTIONS) protected readonly options: hostContract.HostAppOptions,
    @Inject(EffectiveConfigs) protected readonly effective: hostContract.HostEffectiveConfigs,
    @Inject(ModelEmbeddings) embeddings: Pick<ModelEmbeddings, "embed" | "describe">,
    @Inject(ModelImages) images: Pick<ModelImages, "generateForExtension" | "describeForExtension">,
    @Inject(OrgNetworkAllowances) protected readonly allowances: OrgNetworkAllowances,
    @Inject(DialInAccess) dialIn: DialInAccess,
    @Inject(DeviceReports) devices: DeviceReports,
    @Optional() @Inject(ModuleRef) protected readonly modules?: hostContract.HostModules,
    @Optional() @Inject(EXTENSION_NET_SEAMS) netSeams?: ExtensionNetSeams,
    @Inject(ConfiguredExtensionDbIdentity)
    protected readonly dbIdentity: ExtensionDbIdentity = missingIdentity,
    @Optional()
    @Inject(ExtensionRevisionApprovals)
    protected readonly revisionApprovals?: hostContract.HostRevisionApprovals,
    @Optional() @Inject(ExtensionDbLogins) protected readonly dbLogins?: hostContract.HostDbLogins,
    @Optional()
    @Inject(RevisionReviews)
    protected readonly revisionReviews?: hostContract.HostRevisionReviews,
    @Optional()
    @Inject(CapacityOverrides)
    protected readonly capacityOverrides?: hostContract.HostCapacityOverrides,
    @Optional() @Inject(LaneDemandStore) protected readonly laneDemand?: LaneDemandStore,
    @Optional()
    @Inject(ConnectorReferences)
    protected readonly connectorReferences?: hostContract.HostConnectorReferences,
    @Optional()
    @Inject(ExtensionRevisionGrants)
    protected readonly pendingGrants?: hostContract.HostPendingGrants,
    @Optional() @Inject(DeploymentProfileLease) protected readonly profile?: DeploymentProfileLease,
  ) {
    this.kernelDbHandle = kdb;
    const rt = this.runtime();
    const built = hostRuntimeInit.buildHostRuntimeServices(
      rt,
      {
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
      },
      {
        recheckCutoverOrgs: () => hostCutover.recheckCutoverOrgs(rt),
        fenceUnconfirmedCutovers: () => hostCutover.fenceUnconfirmedCutovers(rt),
        unloadDeclaredUnlessAdmitted: (p) => hostLifecycle.unloadDeclaredUnlessAdmitted(rt, p),
      },
    );
    this.hooks = built.hooks;
    this.epochReader = built.epochReader;
    this.grantEpoch = built.grantEpoch;
    this.networkPolicies = built.networkPolicies;
    this.isolatedGrants = built.isolatedGrants;
    this.revisionLeases = built.revisionLeases;
    this.unobserveEpochLag = built.unobserveEpochLag;
    this.orgLabels = built.orgLabels;
    this.usageFlusher = built.usageFlusher;
    this.deps = built.deps;
    this.resolveFrom = built.resolveFrom;
  }

  private runtime(): hostContract.HostRuntime {
    return this as unknown as hostContract.HostRuntime;
  }

  protected get extensionConfig() {
    return this.config.get().extensionConfig;
  }
  protected get autoApprove() {
    return this.config.get().extensionPermissions.autoApprove;
  }
  protected get loadDeps(): LoadDeps {
    return hostRuntimeInit.buildHostLoadDeps(this.runtime());
  }
  protected createPersonalSlots(deployment: string, role: string, profile: DeploymentProfileLease) {
    return hostRuntimeInit.createHostPersonalSlots(this.runtime(), deployment, role, profile);
  }
  protected assertProfile() {
    this.profile?.assertFresh();
  }
  protected drainMs() {
    return this.config.get().extensionHost.drainSeconds * 1000;
  }
  protected disposeTimeoutMs() {
    return this.config.get().extensionHost.disposeTimeoutSeconds * 1000;
  }
  protected reloadSetupTimeoutMs() {
    return this.config.get().extensionHost.reloadSetupTimeoutSeconds * 1000;
  }
  protected capacity() {
    return hostRuntimeInit.resolveHostCapacity(this.runtime());
  }
  protected autoGrantInstall(name: string) {
    return hostAdmission.autoGrantInstall(this.runtime(), name);
  }
  protected declaredAdmission(
    manifests: readonly ExtensionManifest[],
    sets: ReadonlyMap<string, PermissionSet>,
  ) {
    return hostAdmission.declaredAdmission(this.runtime(), manifests, sets);
  }
  protected grantSurfaces(desired: DesiredExtension[]) {
    return hostStatus.readGrantSurfaces(this.runtime(), desired);
  }
  protected noteDisplayNames(entries: hostTypes.ImportedEntry[]) {
    return hostLoad.noteDisplayNames(this.runtime(), entries);
  }
  protected claimNames(entries: hostTypes.ImportedEntry[]) {
    return hostLoad.claimNames(this.runtime(), entries);
  }
  protected noteDeclared(manifests: ExtensionManifest[], sets: Map<string, PermissionSet>) {
    hostLoad.noteDeclared(this.runtime(), manifests, sets);
  }
  protected rawConfigOf(name: string, schema: core.$ZodType | undefined) {
    return hostConfig.rawConfigOf(this.runtime(), name, schema);
  }
  protected reportSecrets(schema: core.$ZodType | undefined, config: unknown) {
    hostConfig.reportSecrets(this.runtime(), schema, config);
  }
  protected isolatedGrantFor(spec: Parameters<typeof hostAdmission.isolatedGrantFor>[1]) {
    return hostAdmission.isolatedGrantFor(this.runtime(), spec);
  }
  protected applyInstalls(
    loader: InstalledExtensionLoader,
    desired: DesiredExtension[],
    startup: boolean,
    electAmong: DesiredExtension[] = desired,
  ) {
    return hostInstalls.applyInstalls(this.runtime(), loader, desired, startup, electAmong);
  }
  protected reportAdmissionRefusal(plugin: string, sha256: string, detail: string, action: string) {
    return hostStatus.reportAdmissionRefusal(this.runtime(), plugin, sha256, detail, action);
  }
  protected logFailure(
    plugin: string,
    sha256: string | null,
    reason: InstallFailureReason,
    err: unknown,
    fields: Record<string, unknown>,
  ) {
    hostStatus.logFailure(this.runtime(), plugin, sha256, reason, err, fields);
  }
  protected checkConfigUi(manifest: ExtensionManifest) {
    return hostStatus.checkConfigUi(this.runtime(), manifest);
  }
  protected writeStatus(s: ExtensionLoadStatus) {
    return hostStatus.writeStatus(this.runtime(), s);
  }
  protected activate(a: hostTypes.Activation, setupTimeoutMs?: number, startup = false) {
    return hostActivation.activateHostExtension(this.runtime(), a, setupTimeoutMs, startup);
  }
  protected refreshDemandReplicaCount() {
    return hostRuntimeInit.refreshDemandReplicaCount(this.runtime());
  }
  protected switchGeneration(inst: ExtensionInstance, drainMs = this.drainMs()) {
    return hostCutover.switchGeneration(this.runtime(), inst, drainMs);
  }
  protected prepareStorage(
    inst: ExtensionInstance,
    recover = false,
    startup?: AbortSignal,
    cold = false,
  ) {
    return hostStorage.prepareStorage(this.runtime(), inst, recover, startup, cold);
  }
  protected setupReplacement(
    spec: hostTypes.InstanceSpec,
    timeoutMs?: number,
    admission?: AdmissionLeaseState,
    drainMs?: number,
  ) {
    return hostCutover.setupReplacement(this.runtime(), spec, timeoutMs, admission, drainMs);
  }
  protected prewarmCutover(reload: hostTypes.PreparedReload, cutover: hostTypes.IsolatedCutover) {
    return hostCutover.prewarmCutover(this.runtime(), reload, cutover);
  }
  protected cancelWarmCutover(plugin: string) {
    hostCutover.cancelWarmCutover(this.runtime(), plugin);
  }
  protected finishWarmReload(
    reload: hostTypes.PreparedReload,
    cutover: hostTypes.IsolatedCutover,
    drainMs: number,
  ) {
    return hostCutover.finishWarmReload(this.runtime(), reload, cutover, drainMs);
  }
  protected retire(old: ExtensionInstance) {
    hostCutover.retireInstance(this.runtime(), old);
  }
  protected refreshPolicyExpectations(desired: readonly DesiredExtension[]) {
    return hostStatus.refreshPolicyExpectations(this.runtime(), desired);
  }
  protected openExtensionDb(identity: ExtensionDbConnection, name: string) {
    return hostRuntimeInit.openExtensionDb(this.runtime(), identity, name);
  }
  protected setup(
    spec: hostTypes.InstanceSpec,
    timeoutMs?: number,
    admission?: AdmissionLeaseState,
    stage?: SetupStageHandle,
  ) {
    return setupHostInstance(this.runtime(), spec, timeoutMs, admission, stage);
  }
  protected serial<T>(fn: () => Promise<T>) {
    return hostLifecycle.serialHost(this.runtime(), fn);
  }
  protected doUnload(plugin: string, drainMs: number, reason: "dependency" | null) {
    return hostLifecycle.doUnload(this.runtime(), plugin, drainMs, reason);
  }
  protected assertCurrentInstall(spec: hostTypes.InstanceSpec) {
    return hostAdmission.assertCurrentInstall(this.runtime(), spec);
  }
  protected assertDeclaredAdmitted(spec: hostTypes.InstanceSpec) {
    return hostAdmission.assertDeclaredAdmitted(this.runtime(), spec);
  }
  protected prepareReload(
    plugin: string,
    replacement?: hostTypes.InstanceSpec,
    prewarm = false,
    drainMs?: number,
  ) {
    return hostLifecycle.prepareReload(this.runtime(), plugin, replacement, prewarm, drainMs);
  }
  protected publishReload(reload: hostTypes.PreparedReload, drainMs: number) {
    return hostLifecycle.publishReload(this.runtime(), reload, drainMs);
  }
  protected cascade(
    caps: ExtensionPointRef[],
    drainMs: number,
    skip: ReadonlySet<string> = new Set(),
  ) {
    return hostLifecycle.cascadeHost(this.runtime(), caps, drainMs, skip);
  }
  protected disposeQuietly(inst: ExtensionInstance, drainMs: number) {
    return hostLifecycle.disposeQuietly(this.runtime(), inst, drainMs);
  }

  noteInspected(inspected: InspectedExtension[], configValid: ReadonlyMap<string, boolean>): void {
    hostQueries.noteInspected(this.runtime(), inspected, configValid);
  }
  load(plan: string[] | ExtensionLoadPlan): Promise<void> {
    return hostLoad.loadHost(this.runtime(), plan);
  }
  hostIsolation(): HostIsolation {
    return hostStatus.hostIsolation(this.runtime());
  }
  probeIsolation(): Promise<HostIsolation> {
    return hostStatus.probeIsolation(this.runtime());
  }
  isolationRecord(): ReplicaIsolationRecord {
    return hostStatus.isolationRecord(this.runtime());
  }
  replicaPlacements(): RevisionPlacement[] {
    return this.placements;
  }
  e2bEndpoint(): E2bEndpoint {
    return hostRuntimeInit.buildE2bEndpoint(this.runtime());
  }
  stageInstall(input: hostTypes.StageInstallInput, freeze: boolean) {
    return hostStaging.stageInstall(this.runtime(), input, freeze);
  }
  stagedAttempts(): InstallWarmPermit[] {
    return hostStaging.stagedAttempts(this.runtime());
  }
  discardInstall(permit: InstallWarmPermit): Promise<void> {
    return hostStaging.discardInstall(this.runtime(), permit);
  }
  drainReplica(remainingMs: number): Promise<void> {
    return hostCutover.drainReplica(this.runtime(), remainingMs);
  }
  assertStorageReady(): void {
    hostStorage.assertStorageReady(this.runtime());
  }
  warmBeforeServing(stop: AbortSignal): Promise<void> {
    return hostPrewarm.warmBeforeServing(this.runtime(), stop);
  }
  withdrawDisabledCutover(plugin: string): void {
    hostCutover.withdrawDisabledCutover(this.runtime(), plugin);
  }
  declaredPlugins(): DeclaredExtensionInfo[] {
    return hostQueries.declaredPlugins(this.runtime());
  }
  activatePending(): Promise<string[]> {
    return this.serial(() => hostLifecycle.activatePendingNow(this.runtime()));
  }
  revokeIsolatedInvocations(scope: IsolatedRevocation): void {
    hostCutover.revokeIsolatedInvocations(this.runtime(), scope);
  }
  fenceRevocation(plugin: string): Promise<void> {
    return hostCutover.fenceRevocation(this.runtime(), plugin);
  }
  revocationDecisions(plugin: string): LeaseState[] {
    return this.revisionLeases.statesOf(plugin);
  }
  checkRevisionKey(plugin: string, key: string, sha256?: string): boolean | Promise<boolean> {
    return this.revisionLeases.check(plugin, key, sha256);
  }
  refreshIsolatedOrgIntent(orgId?: string): Promise<void> {
    return hostCutover.refreshIsolatedOrgIntent(this.runtime(), orgId);
  }
  revalidateIsolatedInvocations(): Promise<void> {
    return hostCutover.revalidateIsolatedInvocations(this.runtime());
  }
  converge(periodic = false): Promise<void> {
    return hostLifecycle.convergeHost(this.runtime(), periodic);
  }
  expectedPolicy(mount: string): string[] {
    return hostStatus.expectedPolicy(this.runtime(), mount);
  }
  sourceOf(plugin: string): ExtensionSource | undefined {
    return this.sources.get(plugin)?.source;
  }
  declared(): Map<string, ExtensionSource> {
    return this.registry.declared();
  }
  async enabledPlugins(orgId: string): Promise<Set<string>> {
    return queryEnabledPlugins(this.deps.db, orgId);
  }
  refreshExtensionDbLogin(name: string, revision: number): void {
    hostRuntimeInit.refreshExtensionDbLogin(this.runtime(), name, revision);
  }
  credentialRecovery(name: string): ExtensionCredentialRecovery {
    return hostRuntimeInit.buildCredentialRecovery(this.runtime(), name);
  }
  trackedDbPools(name: string): number {
    return this.dbPools.get(name)?.size ?? 0;
  }
  get<T>(capability: ExtensionPointRef, providerName?: string): T {
    return hostQueries.getExtensionPoint<T>(this.runtime(), capability, providerName);
  }
  list(extensionPointName: string): ExtensionPointEntry[] {
    return this.registry.list(extensionPointName);
  }
  deploymentConfig(plugin: string): unknown {
    return this.registry.deploymentConfig(plugin);
  }
  rawDeploymentConfig(plugin: string): Promise<unknown> {
    return this.rawConfigOf(plugin, this.registry.current(plugin)?.manifest.config?.deployment);
  }
  deploymentSchema(plugin: string) {
    return hostConfig.deploymentSchema(this.runtime(), plugin);
  }
  configurablePlugins(): string[] {
    return hostConfig.configurablePlugins(this.runtime());
  }
  applyDeploymentConfig(plugin: string): Promise<hostConfig.DeploymentConfigApplyResult> {
    return hostConfig.applyDeploymentConfig(this.runtime(), plugin);
  }
  pending(): PendingExtension[] {
    return structuredClone(this.pendingPlugins);
  }
  manifests(): ExtensionManifest[] {
    return this.registry.manifests();
  }
  permissionSet(plugin: string): PermissionSet | undefined {
    return this.registry.current(plugin)?.permissions;
  }
  current(plugin: string): ExtensionInstance | undefined {
    return this.registry.current(plugin);
  }
  instances(): ExtensionInstance[] {
    return this.registry.all();
  }
  unavailable(plugin: string): Promise<boolean> {
    return hostQueries.unavailablePlugin(this.runtime(), plugin);
  }
  invalidateKnownNames(): void {
    this.installedCache = undefined;
  }
  onChange(listener: (name: string) => void): () => void {
    return this.registry.onChange(listener);
  }
  routeTable(): PluginRouteTable {
    return hostQueries.buildRouteTable(this.runtime());
  }
  routes(): Route[] {
    return this.registry.all().flatMap((i) => [...i.routes]);
  }
  tools(): hostQueries.HostRegisteredTool[] {
    return hostQueries.listHostTools(this.runtime());
  }
  toolDefaultPolicies(plugin: string, sha256?: string): Record<string, "allow" | "ask"> {
    return hostQueries.toolDefaultPolicies(this.runtime(), plugin, sha256);
  }
  uiContributions(): LoadedUiContribution[] {
    return hostQueries.listUiContributions(this.runtime());
  }
  uiDropped(name: string): DroppedUiContribution[] {
    return [...(this.registry.current(name)?.uiDropped ?? [])];
  }
  unload(plugin: string, opts: { drainMs?: number } = {}): Promise<string[]> {
    return hostLifecycle.unloadHost(this.runtime(), plugin, opts);
  }
  reload(plugin: string, opts: { drainMs?: number } = {}): Promise<ExtensionInstance> {
    return hostLifecycle.reloadHost(this.runtime(), plugin, opts);
  }
  holdWorkers(): void {
    this.startupReports = new Map();
    this.workersOpen = false;
  }
  openWorkers(): void {
    hostLifecycle.openHostWorkers(this.runtime());
  }
  close(opts: { lifecycleWaitMs?: number } = {}): Promise<void> {
    return hostLifecycle.closeHost(this.runtime(), opts);
  }
}
