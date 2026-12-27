import type { HostServiceStop, SandboxHandle, SandboxLimits } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Redis } from "ioredis";
import { DeviceProviderSelection } from "../devices/device-provider-selection.js";
import { DialInRelay } from "../dial-in/relay.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import type { ExecutionClaim } from "../runtime/run-execution.js";
import { accountAuthority, type DeviceCallAuthority } from "./device-call-authority.js";
import { DeviceReports } from "./device-reports.js";
import type { DeviceSandbox, HostGrantCeiling } from "./device-sandbox.js";
import type {
  HeldProvider,
  PreparationPurpose,
  SandboxBrowse,
  SandboxPreparation,
} from "./held-operations.js";
import type { KernelReadInvocation } from "./kernel-read.js";
import { type SandboxLease, SandboxLeases, type SandboxPathLease } from "./leases.js";
import type { DeviceLimits, DeviceNetwork, EffectiveDevicePolicy } from "./modes.js";
import { SandboxOperationAuthority } from "./operation-authority.js";
import { SandboxOperationIntents } from "./operation-intents.js";
import {
  type AuthorityEpochVector,
  PermissionAuthorityEpochStore,
} from "./permission-authority-epochs.js";
import { PermissionAuthorityLock } from "./permission-authority-lock.js";
import { PermissionConfigPublication } from "./permission-config-publication.js";
import { PermissionFacts } from "./permission-facts.js";
import { PermissionInstanceWrites } from "./permission-instance-writes.js";
import { type DeviceProviderEntry, DeviceProviders } from "./providers.js";
import {
  applyGenerationTx,
  claimSharedGenerationTx,
  markFilesLostTx,
  markSweepFailureTx,
  raiseGenerationTx,
  recordServiceStartedTx,
  reserveInstanceTx,
  touchInstanceTx,
  touchStreamTx,
} from "./service/db-ops.js";
import { serviceMethodsOf } from "./service/helpers.js";
import { asShared, killTags, revokeDeadHolder } from "./service/lease-entry.js";
import { destroyForReplacement, quarantine } from "./service/lifecycle-create.js";
import { ensure, mustRetire } from "./service/lifecycle-ensure.js";
import {
  destroyDevice,
  destroyInactive,
  destroyInterruptedCreates,
  resetFileSystem,
  suspendIdle,
} from "./service/maintenance.js";
import { applyLimitsIfRunning, reconcileNetwork } from "./service/network-apply.js";
import {
  assertNetworkProvider,
  fenced,
  lifecycleFence,
  networkWrite,
  recordDestruction,
  withNetworkAuthority,
} from "./service/network-fencing.js";
import {
  availableFor,
  ceilingLimits,
  currentInstance,
  deviceLimits,
  hostGrantCeiling,
  hostRefusal,
  limitsState,
  providerLoaded,
  providerOf,
  readRow,
  requireProvider,
  status,
  usable,
  verifiedNetwork,
  wantedLimits,
} from "./service/policy-status.js";
import {
  holdForStream,
  ifRunningAs,
  nearestGitRoots,
  stopSuspendedLocalHost,
  withBrowse,
  withKernelRead,
  withTargetStop,
} from "./service/running-access.js";
import { prepareFor } from "./service/session-support.js";
import { ensureRunning, ensureRunningForOwner, withSandboxUse } from "./service/session-use.js";
import {
  type DeviceLimitsState,
  type DeviceServiceMethods,
  type EnsuredInstance,
  type Entered,
  type Fence,
  type IfRunningResult,
  type Instance,
  type NetworkTarget,
  type OperationSessionInvocation,
  PATH_LEASE_WAIT_MS,
  type Patch,
  type Row,
  type RunningInstance,
  type SandboxHost,
  type SandboxUseInfo,
  type ServiceStart,
  type ServiceUse,
  type StreamBinder,
  type StreamHold,
  type TaggedProvider,
} from "./service/types.js";
import type { NetworkApplyJob } from "./service-network-jobs.js";
import type { StreamBinding } from "./stream-binding.js";
import type { SandboxUseContext } from "./use-context.js";

export type { HeldProvider } from "./held-operations.js";
export {
  SANDBOX_LOCK_PREFIX,
  SANDBOX_LOCK_TTL_MS,
  SandboxLockLostError,
  sandboxBusy,
} from "./leases.js";
export {
  deviceEngineUnauthorized,
  deviceFilesLost,
  deviceNotRunning,
  deviceResourceName,
  instanceLimitsState,
  isInstance,
  providerRefusal,
  sandboxConfigWarnings,
  sandboxCreateFailed,
  sandboxOpenNetworkRefused,
  sandboxUnavailable,
} from "./service/helpers.js";
export {
  type DeviceLimitsState,
  type DeviceServiceMethods,
  type IfRunningResult,
  INTERRUPTED_CREATE_AFTER_MS,
  type OperationSessionInvocation,
  type RunningInstance,
  type SandboxStaging,
  type SandboxUseCallback,
  type SandboxUseEntry,
  type SandboxUseInfo,
  type StreamBinder,
  type StreamHold,
  SWEEP_BATCH,
  type TaggedProvider,
} from "./service/types.js";
export type { SandboxUseContext } from "./use-context.js";

/**
 * The acting account of a bound stream: the viewer the kernel minted the binding for (its taken
 * ticket's account, who must own the device; the relay's stream capture checks that).
 */
function streamViewerAuthority(binding: StreamBinding): DeviceCallAuthority {
  return accountAuthority({
    accountId: binding.accountId,
    conversationId: binding.conversationId,
  });
}

/**
 * The kernel's sandbox service over the `device-provider@2` provider, keyed by **device** (spec
 * 2026-11-07-environments-design §4.2, §5.1): one file system kept until the device is deleted,
 * plus one instance attached to it that comes and goes; all conversations bound to the device
 * (and their sub-agents) share both. No in-process state: replicas share it through PG and Redis.
 */
@Injectable()
export class SandboxService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(REDIS) private readonly redis: Pick<Redis, "get" | "set" | "getdel">,
    @Inject(SandboxLeases) private readonly leases: SandboxLeases,
    @Inject(DeviceProviders)
    private readonly providers: Pick<DeviceProviders, "forDevice" | "all"> &
      Partial<Pick<DeviceProviders, "bound" | "isolatedLocal" | "isolatedE2b">>,
    @Inject(DeviceProviderSelection)
    private readonly selection: Pick<DeviceProviderSelection, "isOnInOrg">,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "fieldSource">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "info" | "warn">,
    @Inject(PermissionFacts)
    private readonly facts: Pick<
      PermissionFacts,
      | "devicePolicy"
      | "readHeldEnvironment"
      | "readDevice"
      | "deviceSandbox"
      | "deviceSandboxFacts"
      | "orgHostGrantCeiling"
    >,
    @Inject(SandboxOperationIntents) private readonly operationIntents: SandboxOperationIntents,
    @Inject(SandboxOperationAuthority) private readonly authority: SandboxOperationAuthority,
    @Inject(PermissionInstanceWrites) private readonly instanceWrites: PermissionInstanceWrites,
    @Inject(DeviceReports) private readonly reports: Pick<DeviceReports, "refresh">,
    @Optional()
    @Inject(DialInRelay)
    private readonly relay?: Pick<DialInRelay, "connection">,
    @Inject(PermissionConfigPublication) private readonly publication?: PermissionConfigPublication,
    @Inject(PermissionAuthorityLock) private readonly networkLock?: PermissionAuthorityLock,
    @Inject(PermissionAuthorityEpochStore)
    private readonly networkEpochs?: PermissionAuthorityEpochStore,
  ) {}

  /** Live facade view backed by `this`, preserving spies and `Object.create` test seams. */
  private host(): SandboxHost {
    return {
      db: this.db,
      txHost: this.txHost,
      redis: this.redis,
      leases: this.leases,
      providers: this.providers,
      selection: this.selection,
      config: this.config,
      log: this.log,
      facts: this.facts,
      operationIntents: this.operationIntents,
      authority: this.authority,
      instanceWrites: this.instanceWrites,
      reports: this.reports,
      relay: this.relay,
      publication: this.publication,
      networkLock: this.networkLock,
      networkEpochs: this.networkEpochs,
      devicePolicy: (d) => this.devicePolicy(d),
      deviceLimits: (d, o) => this.deviceLimits(d, o),
      verifiedNetwork: (o, d, h) => this.verifiedNetwork(o, d, h),
      currentInstance: (d) => this.currentInstance(d),
      ifRunning: (d, i, fn, s) => this.ifRunning(d, i, fn, s),
      applyLimitsIfRunning: (u, s, n, j) => this.applyLimitsIfRunning(u, s, n, j),
      withKernelRead: (c, r, fn, s) => this.withKernelRead(c, r, fn, s),
      providerOf: (d, o) => this.providerOf(d, o),
      require: (d, o) => this.require(d, o),
      assertNetworkProvider: (p) => this.assertNetworkProvider(p),
      lifecycleFence: (r, p, s) => this.lifecycleFence(r, p, s),
      withNetworkAuthority: (t, r) => this.withNetworkAuthority(t, r),
      wantedLimits: (c) => this.wantedLimits(c),
      readRow: (c) => this.readRow(c),
      usable: (r, p, g): r is Row & { handle: SandboxHandle } => this.usable(r, p, g),
      asShared: (c, p, l, a, s) => this.asShared(c, p, l, a, s),
      networkWrite: (r, l, f, set) => this.networkWrite(r, l, f, set),
      fenced: (l, id, f, set, g) => this.fenced(l, id, f, set, g),
      ensure: (c, p, h, s, g) => this.ensure(c, p, h, s, g),
      mustRetire: (r, p) => this.mustRetire(r, p),
      destroyForReplacement: (id, p, h, r, hd, f, s, g) =>
        this.destroyForReplacement(id, p, h, r, hd, f, s, g),
      quarantine: (r, p, h, f, hd, req) => this.quarantine(r, p, h, f, hd, req),
      recordDestruction: (r, p) => this.recordDestruction(r, p),
      recordServiceStarted: (c, e, st) => this.recordServiceStarted(c, e, st),
      touchStream: (d, o) => this.touchStream(d, o),
      markFilesLost: (e, c) => this.markFilesLost(e, c),
      claimSharedGeneration: (e, o, g) => this.claimSharedGeneration(e, o, g),
      touchInstance: (e) => this.touchInstance(e),
      markSweepFailure: (d) => this.markSweepFailure(d),
      applyGeneration: (id, g, set) => this.applyGeneration(id, g, set),
      reserveInstance: (id, o, p) => this.reserveInstance(id, o, p),
      raiseGeneration: (id, g, c) => this.raiseGeneration(id, g, c),
    };
  }

  async availableFor(deviceId: string, orgId: string): Promise<boolean> {
    return availableFor(this.host(), deviceId, orgId);
  }

  async providerLoaded(deviceId: string): Promise<boolean> {
    return providerLoaded(this.host(), deviceId);
  }

  private async providerOf(
    deviceId: string,
    orgId?: string,
  ): Promise<DeviceProviderEntry | undefined> {
    return providerOf(this.host(), deviceId, orgId);
  }

  private async require(deviceId: string, orgId: string): Promise<DeviceProviderEntry> {
    return requireProvider(this.host(), deviceId, orgId);
  }

  async devicePolicy(device: { orgId: string; deviceId?: string }): Promise<EffectiveDevicePolicy> {
    return this.facts.devicePolicy(device);
  }

  async hostGrantCeiling(device: { orgId: string; deviceId: string }): Promise<HostGrantCeiling> {
    return hostGrantCeiling(this.host(), device);
  }

  async deviceLimits(
    device: { orgId: string; deviceId?: string },
    opts: { policy?: EffectiveDevicePolicy } = {},
  ): Promise<DeviceLimits> {
    return deviceLimits(this.host(), device, opts);
  }

  async ceilingLimits(orgId: string): Promise<SandboxLimits & { network: DeviceNetwork }> {
    return ceilingLimits(this.host(), orgId);
  }

  async hostRefusal(device: { orgId: string; deviceId: string }): Promise<{
    refusal: (host: string) => string | null;
    box: DeviceSandbox;
  }> {
    return hostRefusal(this.host(), device);
  }

  async limitsState(
    device: { orgId: string; deviceId: string },
    opts: { policy?: EffectiveDevicePolicy } = {},
  ): Promise<DeviceLimitsState> {
    return limitsState(this.host(), device, opts);
  }

  async verifiedNetwork(orgId: string, deviceId: string, h: SandboxHandle): Promise<DeviceNetwork> {
    return verifiedNetwork(this.host(), orgId, deviceId, h);
  }

  async status(
    orgId: string,
    deviceId: string,
  ): Promise<{ status: "running" | "suspended"; lastUsedAt: Date } | null> {
    return status(this.host(), orgId, deviceId);
  }

  async currentInstance(
    deviceId: string,
  ): Promise<{ createdAt: Date; provider: string | null } | null> {
    return currentInstance(this.host(), deviceId);
  }

  async ifRunning<T>(
    deviceId: string,
    instance: RunningInstance,
    fn: (p: TaggedProvider, h: SandboxHandle, signal: AbortSignal) => Promise<T>,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<IfRunningResult<T>> {
    return ifRunningAs(this.host(), deviceId, instance, fn, signal);
  }

  async holdForStream(
    deviceId: string,
    orgId: string,
    signal: AbortSignal,
    bind?: StreamBinder,
  ): Promise<StreamHold> {
    return holdForStream(this.host(), deviceId, orgId, signal, bind, (binding) =>
      streamViewerAuthority(binding),
    );
  }

  async withTargetStop<T>(
    ctx: Pick<SandboxUseContext, "orgId" | "deviceId" | "authority">,
    conversationId: string,
    timeoutMs: number,
    run: (
      instanceId: string,
      running: () => Promise<boolean>,
      stop: () => Promise<Uint8Array>,
    ) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T | undefined> {
    return withTargetStop(this.host(), ctx, conversationId, timeoutMs, run, signal);
  }

  async stopSuspendedLocalHost(
    ctx: SandboxUseContext,
    expected: HostServiceStop,
    signal: AbortSignal,
  ): Promise<boolean> {
    return stopSuspendedLocalHost(this.host(), ctx, expected, signal);
  }

  async withDeviceServices<T>(
    ctx: SandboxUseContext,
    admit: (p: DeviceServiceMethods) => void,
    fn: ServiceUse<T>,
    signal: AbortSignal,
  ): Promise<T> {
    admit(serviceMethodsOf((await this.require(ctx.deviceId, ctx.orgId)).impl));
    return withSandboxUse(this.host(), ctx, { kind: "services", fn }, signal);
  }

  pathLease(deviceId: string, path: string, signal: AbortSignal): Promise<SandboxPathLease> {
    return this.leases.pathLease(deviceId, path, signal, PATH_LEASE_WAIT_MS);
  }

  async withPreparation<T>(
    ctx: SandboxUseContext,
    purpose: PreparationPurpose,
    roots: readonly string[],
    fn: (p: SandboxPreparation, signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const host = this.host();
    return withSandboxUse(
      host,
      ctx,
      {
        kind: "preparation",
        run: (h, provider, info, sig) =>
          prepareFor(host, ctx, h, provider, info, purpose, roots, fn, sig),
      },
      signal,
    );
  }

  async withBrowse<T>(
    ctx: {
      orgId: string;
      deviceId: string;
      accountId: string;
      authority?: DeviceCallAuthority | undefined;
    },
    fn: (p: SandboxBrowse, signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
    narrow?: { readRoots: readonly string[] },
  ): Promise<T> {
    return withBrowse(this.host(), ctx, fn, signal, narrow);
  }

  recoverCommand(key: Parameters<SandboxOperationIntents["recoverCommand"]>[0]) {
    return this.operationIntents.recoverCommand(key);
  }

  async ensureRunningForOwner(
    ctx: {
      orgId: string;
      deviceId: string;
      accountId: string;
      authority?: DeviceCallAuthority | undefined;
    },
    signal: AbortSignal,
    narrow?: { readRoots: readonly string[] },
  ): Promise<void> {
    return ensureRunningForOwner(this.host(), ctx, signal, narrow);
  }

  async ensureRunning(use: SandboxUseContext, signal: AbortSignal): Promise<void> {
    return ensureRunning(this.host(), use, signal);
  }

  async reconcileNetwork(job: NetworkApplyJob): Promise<void> {
    return reconcileNetwork(this.host(), job);
  }

  async applyLimitsIfRunning(
    use: Pick<SandboxUseContext, "deviceId" | "orgId">,
    signal: AbortSignal,
    narrowingOnly = false,
    job?: NetworkApplyJob,
  ): Promise<"applied" | "unchanged" | "not_running"> {
    return applyLimitsIfRunning(this.host(), use, signal, narrowingOnly, job);
  }

  async withKernelRead<T>(
    ctx: SandboxUseContext,
    read: KernelReadInvocation,
    fn: (
      h: SandboxHandle,
      p: HeldProvider,
      info: SandboxUseInfo,
      signal: AbortSignal,
    ) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return withKernelRead(this.host(), ctx, read, fn, signal);
  }

  async nearestGitRoots(
    ctx: SandboxUseContext,
    claim: Readonly<ExecutionClaim>,
    dirs: readonly string[],
    signal: AbortSignal,
  ): Promise<Map<string, string>> {
    return nearestGitRoots(this.host(), ctx, claim, dirs, signal);
  }

  async withOperations<T>(
    ctx: SandboxUseContext,
    invocation: OperationSessionInvocation,
    fn: (
      h: SandboxHandle,
      p: HeldProvider,
      info: SandboxUseInfo,
      signal: AbortSignal,
    ) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return withSandboxUse(this.host(), ctx, { kind: "operations", invocation, fn }, signal);
  }

  async killTags(
    orgId: string,
    deviceId: string,
    tags: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    return killTags(this.host(), orgId, deviceId, tags, signal);
  }

  async revokeDeadHolder(deviceId: string, token: string, orgId: string): Promise<void> {
    return revokeDeadHolder(this.host(), deviceId, token, orgId);
  }

  async suspendIdle(now: Date): Promise<number> {
    return suspendIdle(this.host(), now);
  }

  async destroyInterruptedCreates(): Promise<number> {
    return destroyInterruptedCreates(this.host());
  }

  async destroyInactive(now: Date): Promise<number> {
    return destroyInactive(this.host(), now);
  }

  async destroyDevice(deviceId: string): Promise<void> {
    return destroyDevice(this.host(), deviceId);
  }

  async resetFileSystem(deviceId: string, expectedResets?: number): Promise<void> {
    return resetFileSystem(this.host(), deviceId, expectedResets);
  }

  private assertNetworkProvider(p: DeviceProviderEntry): void {
    assertNetworkProvider(this.host(), p);
  }

  private async lifecycleFence(
    row: Row,
    p: DeviceProviderEntry,
    snapshot?: AuthorityEpochVector,
  ): Promise<Fence> {
    return lifecycleFence(this.host(), row, p, snapshot);
  }

  private async withNetworkAuthority<T>(
    target: NetworkTarget,
    read: (vector: AuthorityEpochVector) => Promise<T>,
  ) {
    return withNetworkAuthority(this.host(), target, read);
  }

  private async wantedLimits(ctx: SandboxUseContext): Promise<DeviceLimits> {
    return wantedLimits(this.host(), ctx);
  }

  private async readRow(ctx: { orgId: string; deviceId: string }): Promise<Row | undefined> {
    return readRow(this.host(), ctx);
  }

  private usable(
    row: Row | undefined,
    p: DeviceProviderEntry,
    gone: Instance | null,
  ): row is Row & { handle: SandboxHandle } {
    return usable(row, p, gone);
  }

  private async asShared(
    ctx: { orgId: string; deviceId: string },
    p: DeviceProviderEntry,
    lease: SandboxLease,
    accept: (row: Row | undefined) => row is Row & { handle: SandboxHandle },
    signal: AbortSignal,
  ): Promise<Entered | null> {
    return asShared(this.host(), ctx, p, lease, accept, signal);
  }

  private async networkWrite(row: Row, lease: SandboxLease, fence: Fence, set: Patch) {
    return networkWrite(this.host(), row, lease, fence, set);
  }

  private async fenced(
    lease: SandboxLease,
    id: string,
    fence: Fence,
    set: Patch,
    guard?: string | { confirmedDestroy: () => void },
  ): Promise<Date> {
    return fenced(this.host(), lease, id, fence, set, guard);
  }

  private async ensure(
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    held: SandboxLease,
    signal: AbortSignal,
    gone: Instance | null,
  ): Promise<EnsuredInstance> {
    return ensure(this.host(), ctx, p, held, signal, gone);
  }

  private async mustRetire(row: Row, p: DeviceProviderEntry) {
    return mustRetire(this.host(), row, p);
  }

  private async destroyForReplacement(
    id: string,
    p: DeviceProviderEntry,
    held: SandboxLease,
    row: Row,
    handle: SandboxHandle,
    fence: Fence,
    signal: AbortSignal,
    goneResumeGeneration?: number,
  ): Promise<void> {
    return destroyForReplacement(
      this.host(),
      id,
      p,
      held,
      row,
      handle,
      fence,
      signal,
      goneResumeGeneration,
    );
  }

  private async quarantine(
    row: Row,
    p: DeviceProviderEntry,
    held: SandboxLease,
    fence: Fence,
    handle: SandboxHandle,
    suspensionRequired = false,
  ) {
    return quarantine(this.host(), row, p, held, fence, handle, suspensionRequired);
  }

  private async recordDestruction(row: Row, p: DeviceProviderEntry): Promise<void> {
    return recordDestruction(this.host(), row, p);
  }

  @Transactional()
  private async recordServiceStarted(
    ctx: SandboxUseContext,
    e: Entered,
    start: ServiceStart,
  ): Promise<void> {
    return recordServiceStartedTx(this.db, ctx, e, start);
  }

  @Transactional()
  private async touchStream(deviceId: string, orgId: string) {
    return touchStreamTx(this.db, deviceId, orgId);
  }

  @Transactional()
  private async markFilesLost(env: string, createdAt: number) {
    return markFilesLostTx(this.db, env, createdAt);
  }

  @Transactional()
  private async claimSharedGeneration(env: string, orgId: string, generation: number) {
    return claimSharedGenerationTx(this.db, env, orgId, generation);
  }

  @Transactional()
  private async touchInstance(env: string) {
    return touchInstanceTx(this.db, env);
  }

  @Transactional()
  private async markSweepFailure(deviceId: string) {
    return markSweepFailureTx(this.db, deviceId);
  }

  @Transactional()
  private async applyGeneration(id: string, generation: number, set: Patch) {
    return applyGenerationTx(this.db, id, generation, set);
  }

  @Transactional()
  private async reserveInstance(id: string, orgId: string, provider: string) {
    return reserveInstanceTx(this.db, id, orgId, provider);
  }

  @Transactional()
  private async raiseGeneration(id: string, generation: number, current: number) {
    return raiseGenerationTx(this.db, id, generation, current);
  }
}
