import type { DeviceProvider, SandboxHandle, SandboxRoots } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import type { Selectable, UpdateObject } from "kysely";
import type { DeviceInstancesTable, KernelDatabase } from "../../db/kernel-schema.js";
import type { DeviceProviderSelection } from "../../devices/device-provider-selection.js";
import type { DialInRelay } from "../../dial-in/relay.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import type { KernelLogger } from "../../log.js";
import type { DeviceCallAuthority } from "../device-call-authority.js";
import type { DeviceReports } from "../device-reports.js";
import type { HeldProvider, PreparationPurpose, SandboxPreparation } from "../held-operations.js";
import type { KernelReadInvocation } from "../kernel-read.js";
import type { SandboxLease, SandboxLeases } from "../leases.js";
import type {
  AppliedLimits,
  DeviceLimits,
  DeviceNetwork,
  EffectiveDevicePolicy,
} from "../modes.js";
import type { SandboxOperationAuthority } from "../operation-authority.js";
import type { OperationInvocation, SandboxOperationIntents } from "../operation-intents.js";
import type {
  AuthorityEpochVector,
  PermissionAuthorityEpochStore,
} from "../permission-authority-epochs.js";
import type { PermissionAuthorityLock } from "../permission-authority-lock.js";
import type { PermissionConfigPublication } from "../permission-config-publication.js";
import type { HeldDeviceContextEvidence } from "../permission-context-types.js";
import type { PermissionFacts } from "../permission-facts.js";
import type { PermissionInstanceWrites } from "../permission-instance-writes.js";
import type { DeviceProviderEntry, DeviceProviders } from "../providers.js";
import type { NetworkApplyJob } from "../service-network-jobs.js";
import type { StreamBinding } from "../stream-binding.js";
import type { SandboxUseContext } from "../use-context.js";

/** Margin (ms) of a holder record's TTL beyond the longest command: by then the in-sandbox limit has ended its commands. */
export const HOLDER_TTL_MARGIN_MS = 10 * 60_000;
/** How long the kernel's own read-modify-write of one file waits for another holder's (ms, spec §10.4). */
export const PATH_LEASE_WAIT_MS = 30_000;
/** Time limit of one provider call in maintenance (suspend, destroy). */
export const SWEEP_OP_TIMEOUT_MS = 120_000;
/** How long the suspension sweep holds the intent on a sandbox past `maxRunningMinutes` (ms). */
export const SWEEP_INTENT_WAIT_MS = 1000;
/** Rows one sweep handles at most, and the provider calls it runs at once. */
export const SWEEP_BATCH = 200;
/**
 * The age (database time, from the `creating` write's `last_used_at`) past which a `creating` row
 * without a handle is an interrupted create whose instance the every-minute pass destroys by
 * name: twice an isolated provider's create deadline (its codec limit, 60 s). A create still
 * running holds the device's exclusive lease, so the pass never reaches it whatever its age.
 */
export const INTERRUPTED_CREATE_AFTER_MS = 2 * 60_000;
export const SWEEP_CONCURRENCY = 4;
/** How long `destroyDevice` / `resetFileSystem` wait for the exclusive lease (running commands). */
export const EXCLUSIVE_WAIT_MS = 10 * 60_000;
/** The time limit of one best-effort maintenance call and of one inline exact revoke (ms). */
export const MAINTENANCE_CALL_TIMEOUT_MS = 30_000;
/** How many owed operation revokes a lifecycle holder delivers inline (the revoke jobs do the rest). */
export const INLINE_REVOKE_LIMIT = 100;
/** The holder name of `SandboxService.ensureRunningForOwner`: no conversation holds it. */
export const OWNER_START_HOLDER = "device-owner";

/** What a silent use caused, kept for the holder's next ordinary use (`deferNotice`). */
export interface DeferredNotice {
  /** `<created_at>:<fs_resets>` of the instance it entered. */
  seen: string;
  fresh: boolean;
  restarted: boolean;
  filesReset: boolean;
}

/** The third argument of a use's callback (`SandboxService.withOperations` and others). */
export interface SandboxUseInfo {
  /** This call created the instance (first use, or a rebuild). */
  fresh: boolean;
  /**
   * The device had an instance before that is no longer there (destroyed after inactivity,
   * gone at the provider, or rebuilt by another holder since this holder last used it): this is a
   * new instance on the kept files, so earlier processes are gone.
   */
  restarted: boolean;
  /**
   * The device's files were reset since this holder last used it (on request, or after they
   * were lost): earlier files are gone too. Set only when true; `restarted` is then false.
   */
  filesReset?: true;
  /**
   * The instance's roots (`rootsOf` of its handle): every model-visible path is built from
   * them (environments spec §13.1; a connected machine's real paths).
   */
  roots: SandboxRoots;
  /**
   * Kernel-private: what this managed entry holds for the device's model-facing context (the
   * entered provider, the held instance id and generation, its installed binding, its roots and the
   * base working root), present only when the invocation asked for it and the held instance has
   * an installed binding. Never an SDK field, never read from model or tool input.
   */
  contextEvidence?: HeldDeviceContextEvidence;
}

export interface ServiceStart {
  intentId: string;
  serviceId: string;
  startedAt: string;
  filesDigest: string;
}

export type ServiceUse<T> = (
  h: SandboxHandle,
  p: DeviceServiceMethods,
  signal: AbortSignal,
  receipt: (start: ServiceStart) => Promise<void>,
) => Promise<T>;

/** {@link SandboxUseInfo} before the roots are read from the handle. */
export type EnteredInfo = Omit<SandboxUseInfo, "roots" | "contextEvidence">;

/** The callback of an operation use or a kernel read: every provider call admitted first. */
export type SandboxUseCallback<T> = (
  h: SandboxHandle,
  p: HeldProvider,
  info: SandboxUseInfo,
  signal: AbortSignal,
) => Promise<T>;

/** An entry bound to one route (its invocation or kernel read), as a caller hands it on. */
export type SandboxUseEntry = <T>(
  ctx: SandboxUseContext,
  fn: SandboxUseCallback<T>,
  signal: AbortSignal,
) => Promise<T>;

/** Available only to kernel staging callbacks, never to a held user-operation callback. */
export interface SandboxStaging {
  prepare<T>(
    purpose: PreparationPurpose,
    roots: readonly string[],
    fn: (p: SandboxPreparation, signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
}

export type OperationSessionInvocation = Omit<OperationInvocation, "ordinal"> & {
  /** Read the held {@link SandboxUseInfo.contextEvidence} once after entry (managed route). */
  contextEvidence?: true;
  beforeUser?: (
    staging: SandboxStaging,
    info: SandboxUseInfo,
    signal: AbortSignal,
  ) => Promise<void>;
};

/**
 * How a use reaches the provider: an operation invocation (every call admitted and claimed), a
 * trusted preparation (staging only), a kernel read or the device service methods (browser use
 * spec §5). There is no raw route.
 */
export type UseRoute<T> =
  | { kind: "operations"; invocation: OperationSessionInvocation; fn: SandboxUseCallback<T> }
  | {
      kind: "preparation";
      run: (
        h: SandboxHandle,
        p: DeviceProvider,
        info: SandboxUseInfo,
        signal: AbortSignal,
      ) => Promise<T>;
    }
  | { kind: "kernelRead"; read: KernelReadInvocation; fn: SandboxUseCallback<T> }
  | {
      kind: "services";
      fn: ServiceUse<T>;
    };

export type Row = Selectable<DeviceInstancesTable>;
export type NetworkTarget = NetworkApplyJob | Pick<NetworkApplyJob, "orgId" | "deviceId">;
export type Patch = UpdateObject<KernelDatabase, "device_instances">;

/** The fence read under the lease (incremented by every fenced write). */
export interface Fence {
  gen: number;
  verifyNetworkLocked?: () => Promise<void>;
}

/**
 * One instance of a device: its handle and the row's `created_at`, which the fenced write
 * after every `create` sets. The handle alone is not enough: sandbox-docker's handle is the
 * instance name, the same after a rebuild (spec §10.10).
 */
export interface Instance {
  handle: SandboxHandle;
  createdAt: number;
}

/** Existing-instance supervision never launches commands. */
export type TaggedProvider = Omit<DeviceProvider, "exec" | "startBackground">;

/** The device service methods of a provider (`SandboxService.withDeviceServices`), bound. */
export type DeviceServiceMethods = Pick<
  DeviceProvider,
  | "declarations"
  | "ensureService"
  | "stopService"
  | "stopHostService"
  | "serviceRequest"
  | "openStream"
  | "syncServiceNetwork"
>;

/**
 * Mints the stream binding of one viewer for the stream hold it was given (`stream-binding.ts`):
 * the viewer path only. It throws (`DeviceAccessError`) when the ticket was already bound or the
 * device is no longer served on this replica.
 */
export type StreamBinder = (hold: {
  readonly token: string;
  /** Whether the hold is still live; a failed read throws. */
  readonly live: () => Promise<boolean>;
}) => Promise<StreamBinding>;

export interface StreamHold {
  h: SandboxHandle;
  /** The bound stream method and the service's reach check when supported. */
  p: Required<Pick<DeviceProvider, "openStream">> &
    Pick<DeviceProvider, "declarations" | "ensureService">;
  /**
   * Aborts when the caller's signal aborts or the hold ends (a lifecycle change of the device);
   * the hold is then released.
   */
  signal: AbortSignal;
  /** Ends the hold (idempotent): holder record cleared, lease released, `last_used_at` moved. */
  release(): Promise<void>;
}

/** The instance an `ifRunning` call expects, and who its calls act for. */
export interface RunningInstance {
  createdAt: Date;
  /** Cleanup: never wakes a paused device, and uses the bare handle. */
  maintenance?: true;
  /**
   * Who the provider calls act for, passed explicitly by the entry point: `WORKER_AUTHORITY`
   * (status reads, stops, cleanup), the acting account of a use or panel, or a narrow owner
   * entry built from the kernel's rows (`device-call-authority.ts`).
   */
  authority: DeviceCallAuthority | undefined;
}

export type IfRunningResult<T> =
  | { kind: "ran"; value: T }
  /**
   * No instance, or it is not running: `status` is the instance row's (`none`, `suspended`,
   * `creating`, `destroyed`, or `running` recorded with another provider), `gone` without a row.
   */
  | { kind: "not_running"; status: Row["status"] | "gone" }
  /** The device now records another instance (a rebuild). */
  | { kind: "other_instance" };

/** `SandboxService.limitsState`: the limits of a device's instance, for its page. */
export interface DeviceLimitsState {
  /** The mode and network kind the instance (or its file system) runs with; null = unknown. */
  applied: AppliedLimits | null;
  /** The mode and network kind it should run with now (the device's effective policy). */
  effective: AppliedLimits;
  /** A cloud instance differs: its next use updates or recreates it, files kept. */
  pendingNextUse: boolean;
  /** Only a file reset applies the effective limits (`limitsApplyAt: "fileSystem"`). */
  pendingFilesReset: boolean;
}

/** A holder ready to run `fn`: a shared lease, the running instance, the use info. */
export interface Entered {
  generation: number;
  lease: SandboxLease;
  handle: SandboxHandle;
  createdAt: number;
  /** The device's file reset count (`fs_resets`) when the holder entered. */
  fsResets: number;
  info: EnteredInfo;
}

export interface EnsuredInstance {
  handle: SandboxHandle;
  createdAt: number;
  fsResets: number;
  info: EnteredInfo;
  fence: Fence;
  publication?: number;
  resumed?: boolean;
}

/** Live facade host contract passed from `SandboxService` into stateless domain modules. */
export interface SandboxHost {
  readonly db: KernelDb;
  readonly txHost: TransactionHost;
  readonly redis: Pick<Redis, "get" | "set" | "getdel">;
  readonly leases: SandboxLeases;
  readonly providers: Pick<DeviceProviders, "forDevice" | "all"> &
    Partial<Pick<DeviceProviders, "bound" | "isolatedLocal" | "isolatedE2b">>;
  readonly selection: Pick<DeviceProviderSelection, "isOnInOrg">;
  readonly config: Pick<KernelConfigService, "get" | "fieldSource">;
  readonly log: Pick<KernelLogger, "info" | "warn">;
  readonly facts: Pick<
    PermissionFacts,
    | "devicePolicy"
    | "readHeldEnvironment"
    | "readDevice"
    | "deviceSandbox"
    | "deviceSandboxFacts"
    | "orgHostGrantCeiling"
  >;
  readonly operationIntents: SandboxOperationIntents;
  readonly authority: SandboxOperationAuthority;
  readonly instanceWrites: PermissionInstanceWrites;
  readonly reports: Pick<DeviceReports, "refresh">;
  readonly relay: Pick<DialInRelay, "connection"> | undefined;
  readonly publication: PermissionConfigPublication | undefined;
  readonly networkLock: PermissionAuthorityLock | undefined;
  readonly networkEpochs: PermissionAuthorityEpochStore | undefined;

  // Dynamic method seams preserved on SandboxService (supports spies & Object.create fixtures)
  devicePolicy(device: { orgId: string; deviceId?: string }): Promise<EffectiveDevicePolicy>;
  deviceLimits(
    device: { orgId: string; deviceId?: string },
    opts?: { policy?: EffectiveDevicePolicy },
  ): Promise<DeviceLimits>;
  verifiedNetwork(orgId: string, deviceId: string, h: SandboxHandle): Promise<DeviceNetwork>;
  currentInstance(deviceId: string): Promise<{ createdAt: Date; provider: string | null } | null>;
  ifRunning<T>(
    deviceId: string,
    instance: RunningInstance,
    fn: (p: TaggedProvider, h: SandboxHandle, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<IfRunningResult<T>>;
  applyLimitsIfRunning(
    use: Pick<SandboxUseContext, "deviceId" | "orgId">,
    signal: AbortSignal,
    narrowingOnly?: boolean,
    job?: NetworkApplyJob,
  ): Promise<"applied" | "unchanged" | "not_running">;
  withKernelRead<T>(
    ctx: SandboxUseContext,
    read: KernelReadInvocation,
    fn: SandboxUseCallback<T>,
    signal: AbortSignal,
  ): Promise<T>;
  providerOf(deviceId: string, orgId?: string): Promise<DeviceProviderEntry | undefined>;
  require(deviceId: string, orgId: string): Promise<DeviceProviderEntry>;
  assertNetworkProvider(p: DeviceProviderEntry): void;
  lifecycleFence(row: Row, p: DeviceProviderEntry, snapshot?: AuthorityEpochVector): Promise<Fence>;
  withNetworkAuthority<T>(
    target: NetworkTarget,
    read: (vector: AuthorityEpochVector) => Promise<T>,
  ): Promise<T>;
  wantedLimits(ctx: SandboxUseContext): Promise<DeviceLimits>;
  readRow(ctx: { orgId: string; deviceId: string }): Promise<Row | undefined>;
  usable(
    row: Row | undefined,
    p: DeviceProviderEntry,
    gone: Instance | null,
  ): row is Row & { handle: SandboxHandle };
  asShared(
    ctx: { orgId: string; deviceId: string },
    p: DeviceProviderEntry,
    lease: SandboxLease,
    accept: (row: Row | undefined) => row is Row & { handle: SandboxHandle },
    signal: AbortSignal,
  ): Promise<Entered | null>;
  networkWrite(row: Row, lease: SandboxLease, fence: Fence, set: Patch): Promise<Date>;
  fenced(
    lease: SandboxLease,
    id: string,
    fence: Fence,
    set: Patch,
    guard?: string | { confirmedDestroy: () => void },
  ): Promise<Date>;
  ensure(
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    held: SandboxLease,
    signal: AbortSignal,
    gone: Instance | null,
  ): Promise<EnsuredInstance>;
  mustRetire(row: Row, p: DeviceProviderEntry): Promise<boolean>;
  destroyForReplacement(
    id: string,
    p: DeviceProviderEntry,
    held: SandboxLease,
    row: Row,
    handle: SandboxHandle,
    fence: Fence,
    signal: AbortSignal,
    goneResumeGeneration?: number,
  ): Promise<void>;
  quarantine(
    row: Row,
    p: DeviceProviderEntry,
    held: SandboxLease,
    fence: Fence,
    handle: SandboxHandle,
    suspensionRequired?: boolean,
  ): Promise<"destroyed" | { generation: number }>;
  recordDestruction(row: Row, p: DeviceProviderEntry): Promise<void>;

  // @Transactional() methods hosted directly on SandboxService
  recordServiceStarted(ctx: SandboxUseContext, e: Entered, start: ServiceStart): Promise<void>;
  touchStream(deviceId: string, orgId: string): Promise<unknown>;
  markFilesLost(env: string, createdAt: number): Promise<unknown>;
  claimSharedGeneration(
    env: string,
    orgId: string,
    generation: number,
  ): Promise<{ generation: number } | undefined>;
  touchInstance(env: string): Promise<unknown>;
  markSweepFailure(deviceId: string): Promise<unknown>;
  applyGeneration(
    id: string,
    generation: number,
    set: Patch,
  ): Promise<{ created_at: Date } | undefined>;
  reserveInstance(id: string, orgId: string, provider: string): Promise<unknown>;
  raiseGeneration(
    id: string,
    generation: number,
    current: number,
  ): Promise<{ numUpdatedRows?: bigint }>;
}
