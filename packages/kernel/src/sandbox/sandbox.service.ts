import { posix } from "node:path";
import {
  DeviceAccessError,
  isDeviceOfflineError,
  isDeviceReplacementRequired,
  isSandboxScopeDeniedError,
  type OperationRules,
  parseOperationRules,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { audit } from "../identity/audit.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import {
  runOutsideTransaction,
  withTransactionFencePrelude,
} from "../infra/database/transaction-host.js";
import { orgDeviceSandboxOf, readDeviceSandboxSettingsView } from "./device-sandbox-settings.js";
import { skillsPreparation } from "./docker-dispatch.js";
import { dockerResources, retainDockerResources } from "./docker-resources.js";
import type { PreparationPurpose, SandboxPreparation } from "./held-operations.js";
import { createHeldOperations, type HeldProvider, type SandboxBrowse } from "./held-operations.js";
import {
  isNetworkRepublishRequired,
  type NetworkNotSentError,
  type NetworkRepublishRequiredError,
  networkConsumed,
  networkNotRestored,
} from "./network-republish.js";
import { SandboxOperationAuthority } from "./operation-authority.js";
import {
  type OperationFailureKind,
  type OperationInvocation,
  type RevokedIncarnation,
  SandboxOperationIntents,
} from "./operation-intents.js";
import { killTag } from "./operation-revoke.js";
import {
  type AuthorityEpochVector,
  PermissionAuthorityEpochStore,
} from "./permission-authority-epochs.js";
import { PermissionAuthorityLock } from "./permission-authority-lock.js";
import { PermissionConfigPublication } from "./permission-config-publication.js";
import { PermissionInstanceWrites } from "./permission-instance-writes.js";
import { resolvePublicNetwork } from "./public-network.js";
import type { NetworkApplyJob } from "./service-network-jobs.js";

export type { HeldProvider } from "./held-operations.js";

/**
 * The recorded kind of a definite pre-effect refusal: `not_sent` for a request refused before it
 * was sent (`isDeviceRequestNotSent`; checked before `denied`, which it subclasses), else
 * `denied` or `unsupported`.
 */
const failureKindOf = (error: Error): OperationFailureKind =>
  isDeviceRequestNotSent(error)
    ? "not_sent"
    : isSandboxScopeDeniedError(error)
      ? "denied"
      : "unsupported";

/**
 * A provider found the instance gone before it sent the request (#643): a
 * `DeviceRequestNotSentError` whose `cause` is a `SandboxGoneError`. Nothing ran, so the operation
 * is a definite `not_sent` failure, and the instance is rebuilt like any gone one.
 */
const goneBeforeSent = (error: unknown): boolean =>
  isDeviceRequestNotSent(error) && isSandboxGoneError((error as { cause?: unknown }).cause);

import { randomUUID } from "node:crypto";
import {
  type DeviceFence,
  type DeviceProvider,
  type ExecResult,
  type FileSystemHandle,
  isDialInAnswerTimeoutError,
  isFileSystemGoneError,
  isSandboxGoneError,
  isSandboxOperationOutcomeUnknownError,
  isStaleFenceError,
  rootsOf,
  type SandboxHandle,
  type SandboxLimits,
  type SandboxRoots,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Redis } from "ioredis";
import {
  type Expression,
  type ExpressionBuilder,
  type Selectable,
  type SqlBool,
  sql,
  type UpdateObject,
} from "kysely";

import type { KernelConfig } from "../config/schema.js";
import type { DeviceInstancesTable, KernelDatabase } from "../db/kernel-schema.js";
import { deviceInstanceForeign, deviceUnavailable } from "../devices/access.js";
import { DeviceProviderSelection } from "../devices/device-provider-selection.js";
import { deviceNotFound } from "../devices/errors.js";
import { DialInRelay } from "../dial-in/relay.js";
import { ApiError } from "../errors.js";
import { readSandboxLimitOverride } from "../identity/settings.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { LeaseHandle } from "../infra/lock/lock.service.js";
import { recordNetworkRepublish } from "../infra/metrics/kernel-metrics.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { effectiveSandboxLimits } from "../orgs/settings.service.js";
import { isStorageError } from "../runtime/permission-context-errors.js";
import type { ExecutionClaim } from "../runtime/run-execution.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { attachmentsDir } from "./attachments-path.js";
import {
  accountAuthority,
  type DeviceCallAuthority,
  WORKER_AUTHORITY,
} from "./device-call-authority.js";
import { DeviceReports } from "./device-reports.js";
import type { DeviceSandbox, HostGrantCeiling } from "./device-sandbox.js";
import type { DeviceCallScope } from "./isolated-device-seam.js";
import {
  gitRootCandidates,
  isKernelReadMethod,
  KernelReadInstanceNotRunning,
  type KernelReadInvocation,
  KernelReadNotAdmitted,
  KernelReadUnsupported,
} from "./kernel-read.js";
import { hasKubernetesClusterLoss } from "./kubernetes/cluster-lost.js";
import {
  type SandboxLease,
  SandboxLeases,
  SandboxLockLostError,
  type SandboxPathLease,
  sandboxBusy,
} from "./leases.js";
import { ManagedDeviceContextFailed } from "./managed-device-context.js";
import {
  type AppliedLimits,
  appliedOf,
  appliedWider,
  type DeviceLimits,
  type DeviceNetwork,
  type EffectiveDevicePolicy,
  hasPendingLimits,
  instanceLimitsJson,
  networkGeneration,
  providerLimits,
  readInstanceLimits,
  sameAppliedCoverage,
} from "./modes.js";
import { assertNetworkCapability, baselineRules } from "./operation-rules.js";
import type { HeldDeviceContextEvidence } from "./permission-context-types.js";
import { PermissionFacts } from "./permission-facts.js";
import {
  type DeviceProviderEntry,
  DeviceProviders,
  isInProcessName,
  servesDialIn,
} from "./providers.js";
import { isDeviceRequestNotSent } from "./request-not-sent.js";
import type { StreamBinding } from "./stream-binding.js";
import { SandboxProviderUnreachableError } from "./unreachable.js";
import type { SandboxUseContext } from "./use-context.js";

// Moved to leases.ts (phase C); re-exported for existing importers
export {
  SANDBOX_LOCK_PREFIX,
  SANDBOX_LOCK_TTL_MS,
  SandboxLockLostError,
  sandboxBusy,
} from "./leases.js";
export type { SandboxUseContext } from "./use-context.js";

/** Margin (ms) of a holder record's TTL beyond the longest command: by then the in-sandbox limit has ended its commands. */
const HOLDER_TTL_MARGIN_MS = 10 * 60_000;
/** How long the kernel's own read-modify-write of one file waits for another holder's (ms, spec §10.4). */
const PATH_LEASE_WAIT_MS = 30_000;
/** Time limit of one provider call in maintenance (suspend, destroy). */
const SWEEP_OP_TIMEOUT_MS = 120_000;
/** How long the suspension sweep holds the intent on a sandbox past `maxRunningMinutes` (ms). */
const SWEEP_INTENT_WAIT_MS = 1000;
/** Rows one sweep handles at most, and the provider calls it runs at once. */
export const SWEEP_BATCH = 200;
/**
 * The age (database time, from the `creating` write's `last_used_at`) past which a `creating` row
 * without a handle is an interrupted create whose instance the every-minute pass destroys by
 * name: twice an isolated provider's create deadline (its codec limit, 60 s). A create still
 * running holds the device's exclusive lease, so the pass never reaches it whatever its age.
 */
export const INTERRUPTED_CREATE_AFTER_MS = 2 * 60_000;
const SWEEP_CONCURRENCY = 4;
/** How long `destroyDevice` / `resetFileSystem` wait for the exclusive lease (running commands). */
const EXCLUSIVE_WAIT_MS = 10 * 60_000;
/** The time limit of one best-effort maintenance call and of one inline exact revoke (ms). */
const MAINTENANCE_CALL_TIMEOUT_MS = 30_000;
/** How many owed operation revokes a lifecycle holder delivers inline (the revoke jobs do the rest). */
const INLINE_REVOKE_LIMIT = 100;

/** What a silent use caused, kept for the holder's next ordinary use (`SandboxService.deferNotice`). */
interface DeferredNotice {
  /** `<created_at>:<fs_resets>` of the instance it entered. */
  seen: string;
  fresh: boolean;
  restarted: boolean;
  filesReset: boolean;
}

const noticeKey = (deviceId: string, holder: string): string =>
  `capk:sandbox-notice:${deviceId}:${holder}`;

/** A stored {@link DeferredNotice}, or null (none, or not one). */
function parseDeferred(raw: string | null): DeferredNotice | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<DeferredNotice>;
    if (typeof v.seen !== "string") return null;
    return {
      seen: v.seen,
      fresh: v.fresh === true,
      restarted: v.restarted === true,
      filesReset: v.filesReset === true,
    };
  } catch {
    return null;
  }
}

/** The third argument of a use's callback ({@link SandboxService.withOperations} and others). */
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
   * The instance's roots ({@link rootsOf} of its handle): every model-visible path is built from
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

interface ServiceStart {
  intentId: string;
  serviceId: string;
  startedAt: string;
  filesDigest: string;
}

type ServiceUse<T> = (
  h: SandboxHandle,
  p: DeviceServiceMethods,
  signal: AbortSignal,
  receipt: (start: ServiceStart) => Promise<void>,
) => Promise<T>;

/** {@link SandboxUseInfo} before the roots are read from the handle. */
type EnteredInfo = Omit<SandboxUseInfo, "roots" | "contextEvidence">;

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
/**
 * How a use reaches the provider: an operation invocation (every call admitted and claimed), a
 * trusted preparation (staging only), a kernel read or the device service methods (browser use
 * spec §5). There is no raw route.
 */
type UseRoute<T> =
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

type Row = Selectable<DeviceInstancesTable>;
type NetworkTarget = NetworkApplyJob | Pick<NetworkApplyJob, "orgId" | "deviceId">;
type Patch = UpdateObject<KernelDatabase, "device_instances">;
/** Tokens are assigned only by the kernel. They are never part of durable instance identity. */
function bareHandle({ networkFence: _ignored, ...handle }: SandboxHandle): SandboxHandle {
  return handle;
}

/**
 * Republish refusals a consumed operation settled as `not_sent` ({@link SandboxService.runAs}):
 * the use republishes and answers that nothing ran, never retrying the identity in place.
 */
const consumedRefusals = new WeakSet<NetworkNotSentError>();

function forDispatch(handle: SandboxHandle, generation: number): SandboxHandle {
  return { ...handle, networkFence: { token: generation } };
}

function unsupportedNetwork(p: DeviceProviderEntry, want: DeviceLimits): boolean {
  const { owner, egressAllowlist } = p.impl.declarations;
  return !owner && !egressAllowlist && want.network.kind === "allowlist";
}

// Kubernetes labels the proxy with the token of the provider call. The subsequent
// CAS advances the row once without publishing a new proxy.
function publicationToken(provider: string, committedGeneration: number) {
  return provider === "device-kubernetes" ? committedGeneration - 1 : committedGeneration;
}

function publishedLimits(provider: string, want: DeviceLimits, fence: Fence) {
  return instanceLimitsJson(
    appliedOf(want),
    undefined,
    undefined,
    publicationToken(provider, fence.gen + 1),
  );
}

function confirmedPublication(
  row: Pick<Row, "instance_limits" | "generation">,
): number | undefined {
  const rec = readInstanceLimits(row.instance_limits);
  return rec.pending || rec.unapplied ? undefined : networkGeneration(row);
}

function uncertainResume(
  row: Row | undefined,
  p: DeviceProviderEntry,
): row is Row & { handle: SandboxHandle; status: "suspended" } {
  return (
    row?.status === "suspended" &&
    row.provider === p.plugin &&
    row.handle !== null &&
    hasPendingLimits(row.instance_limits)
  );
}

/** A pending wider request may already have landed. Unknown prior policy is unsafe too. */
function narrowing(row: Row, want: DeviceLimits): boolean {
  const rec = readInstanceLimits(row.instance_limits);
  const target = appliedOf(want);
  return (
    target.network.kind === "allowlist" &&
    (rec.pending !== null ||
      rec.unapplied !== null ||
      networkGeneration(row) === undefined ||
      rec.applied === null ||
      appliedWider(rec.applied, target))
  );
}

/** The fence read under the lease (incremented by every fenced write). */
interface Fence {
  gen: number;
  verifyNetworkLocked?: () => Promise<void>;
}

/**
 * The token a lifecycle call carries (device update fencing design §3.2): the generation this
 * holder's own last fenced write committed; null without a fence (nothing to compare).
 */
const tokenOf = (fence: Fence | null): DeviceFence | null =>
  fence === null ? null : { token: fence.gen };

/**
 * One instance of a device: its handle and the row's `created_at`, which the fenced write
 * after every `create` sets. The handle alone is not enough: sandbox-docker's handle is the
 * instance name, the same after a rebuild (spec §10.10).
 */
interface Instance {
  handle: SandboxHandle;
  createdAt: number;
}

/** Existing-instance supervision never launches commands. */
export type TaggedProvider = Omit<DeviceProvider, "exec" | "startBackground">;

/** The device service methods of a provider ({@link SandboxService.withDeviceServices}), bound. */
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

function serviceMethodsOf(impl: DeviceProvider): DeviceServiceMethods {
  return {
    declarations: impl.declarations,
    ...(impl.ensureService && { ensureService: impl.ensureService.bind(impl) }),
    ...(impl.stopHostService && { stopHostService: impl.stopHostService.bind(impl) }),
    ...(impl.stopService && { stopService: impl.stopService.bind(impl) }),
    ...(impl.syncServiceNetwork && { syncServiceNetwork: impl.syncServiceNetwork.bind(impl) }),
    ...(impl.serviceRequest && { serviceRequest: impl.serviceRequest.bind(impl) }),
    ...(impl.openStream && { openStream: impl.openStream.bind(impl) }),
  };
}

/** A device held for a stream ({@link SandboxService.holdForStream}). */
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

/** A stream hold seen as the shared lease a bound isolated call expects (token, signal). */
function streamHoldLease(
  deviceId: string,
  hold: LeaseHandle & { readonly token: string },
): SandboxLease {
  const lease: SandboxLease = Object.freeze({
    kind: "shared" as const,
    token: hold.token,
    deviceId,
    signal: hold.lost,
    renew: () => hold.renew(),
    release: () => hold.release(),
    downgrade: () => Promise.reject(new Error("A stream hold is not an exclusive lease")),
  });
  return lease;
}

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

const streamUnavailable = (
  message = "The device is not running; use a device tool first to start it, then open the stream again.",
): DeviceAccessError => new DeviceAccessError("provider_unavailable", message);

/** What {@link SandboxService.ifRunning} did. */
/** The instance an {@link SandboxService.ifRunning} call expects, and who its calls act for. */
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

/** {@link SandboxService.limitsState}: the limits of a device's instance, for its page. */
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

function mustApply(row: Pick<Row, "generation" | "instance_limits">, want: AppliedLimits): boolean {
  const rec = readInstanceLimits(row.instance_limits);
  return (
    networkGeneration(row) === undefined ||
    rec.pending !== null ||
    rec.unapplied !== null ||
    !sameAppliedCoverage(rec.applied, want)
  );
}

/** Compute both installation and pending state from the same instance generation as the view. */
export function instanceLimitsState(
  policy: EffectiveDevicePolicy,
  row: Pick<Row, "status" | "handle" | "fs_status" | "generation" | "instance_limits"> | undefined,
): DeviceLimitsState {
  const effective = appliedOf(policy);
  if (!row || row.handle === null || (row.status !== "running" && row.status !== "suspended")) {
    return { effective, applied: null, pendingNextUse: false, pendingFilesReset: false };
  }
  return {
    effective,
    applied:
      row.fs_status !== "lost" && confirmedPublication(row) !== undefined
        ? readInstanceLimits(row.instance_limits).applied
        : null,
    pendingNextUse: mustApply(row, effective),
    pendingFilesReset: false,
  };
}

/** A holder ready to run `fn`: a shared lease, the running instance, the use info. */
interface Entered {
  generation: number;
  lease: SandboxLease;
  handle: SandboxHandle;
  createdAt: number;
  /** The device's file reset count (`fs_resets`) when the holder entered. */
  fsResets: number;
  info: EnteredInfo;
}

/** The signal of one provider call in maintenance: aborted on timeout or when the lease is lost. */
// abort-any(rare): once per sandbox maintenance or lifecycle operation
const opSignal = (lease: SandboxLease): AbortSignal =>
  AbortSignal.any([lease.signal, AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS)]);

/** The provider-side name of a device's file system and instance. */
export const deviceResourceName = (deviceId: string): string => `cap-device-${deviceId}`;

/**
 * The device's file system is gone at the provider (409); never replaced silently: the device's
 * page resets its files where its provider offers that (its report's `reset`).
 */
export const deviceFilesLost = (): ApiError =>
  new ApiError(
    "device.files_lost",
    "The device's files are gone; reset its files from the devices page to start with an empty workspace.",
  );

/** The cloud key that created the device was retired as dead (409): only deleting it helps. */
export const deviceEngineUnauthorized = (): ApiError =>
  new ApiError(
    "device.engine_unauthorized",
    "The provider key that created this device no longer works. Delete the device and create a new one.",
  );

/**
 * Keep provider-specific details in the log when open public access is refused on create
 * or update. The public response only describes policy and provider remedies.
 */
export const sandboxOpenNetworkRefused = (): ApiError =>
  new ApiError(
    "sandbox.open_network_refused",
    "The provider refused open public network access. Ask an organization admin to restrict public access to an allowlist or a super admin to check the provider's network settings.",
  );

/**
 * A cloud sandbox provider failed to make a device's file system or instance for another reason
 * (502): often its deployment config (image, runtime, network), sometimes a passing fault. The
 * provider's own error goes only to the log.
 */
export const sandboxCreateFailed = (): ApiError =>
  new ApiError(
    "sandbox.create_failed",
    "The cloud sandbox provider could not create this device's sandbox. Retry; if it keeps failing, a super admin should check the sandbox extension's settings.",
  );

/**
 * What a failed `createFileSystem` / `create` / `update` of a cloud provider becomes: an abort,
 * a gone error, an unreachable provider and a kernel error stay as they are (their callers and the
 * tools handle them); any other error is logged (warn, redacted) and replaced by
 * {@link sandboxOpenNetworkRefused} when `limits` ask for the open public network (the only
 * network a provider's config refuses), else (a create) by {@link sandboxCreateFailed}; a failed
 * `update` below the open network stays as it is. A dial-in device that is offline keeps its
 * error (the tools tell the person to connect its machine), and so does a machine that did not
 * finish or answer in time (`DialInAnswerTimeoutError`, `SandboxOperationOutcomeUnknownError`,
 * `DeviceRequestNotSentError`): a slow machine is never reported as a refused network or a
 * failed create.
 */
export function providerRefusal(
  log: Pick<KernelLogger, "warn">,
  err: unknown,
  facts: { deviceId: string; provider: string; op: "createFileSystem" | "create" | "update" },
  limits: { network: DeviceNetwork },
  signal: AbortSignal,
): unknown {
  if (!signal.aborted && facts.op === "create" && isDeviceRequestNotSent(err)) throw sandboxBusy();
  if (
    signal.aborted ||
    isDeviceOfflineError(err) ||
    // a machine that did not finish (or never answered) in time: an outcome, not a refusal
    isDialInAnswerTimeoutError(err) ||
    isSandboxOperationOutcomeUnknownError(err) ||
    isDeviceRequestNotSent(err) ||
    isSandboxGoneError(err) ||
    isFileSystemGoneError(err) ||
    err instanceof SandboxProviderUnreachableError ||
    err instanceof ApiError
  ) {
    return err;
  }
  if (limits.network.kind === "open-public") {
    log.warn("the provider refused open public access for this instance", { ...facts, err });
    return sandboxOpenNetworkRefused();
  }
  if (facts.op === "update") return err;
  log.warn("the sandbox provider failed to create a device's sandbox", { ...facts, err });
  return sandboxCreateFailed();
}

/**
 * The row still records the instance `gone` (same handle and same `created_at`). Handles compare
 * canonically: a jsonb round trip reorders a multi-key handle's keys (final review m9).
 */
export const isInstance = (
  row: Pick<Row, "handle" | "created_at">,
  gone: Instance | null,
): boolean =>
  gone !== null &&
  row.handle !== null &&
  canonicalJson(bareHandle(row.handle)) === canonicalJson(bareHandle(gone.handle)) &&
  row.created_at.getTime() === gone.createdAt;

/**
 * Sandbox config problems to tell operators at startup (English log lines):
 * - `runtime.maxRunSeconds` below `sandbox.limits.maxCommandSeconds`: long commands are cut by the
 *   run time limit (Ruling M20);
 * - a configured open network conflicts with a loaded provider that refuses it.
 * No run duration limit (`runtime.maxRunSeconds` 0, the default) cuts no command, so there is
 * nothing to tell.
 */
export function sandboxConfigWarnings(
  cfg: Pick<KernelConfig, "runtime" | "sandbox" | "extensionConfig"> &
    Partial<Pick<KernelConfig, "devices">>,
  providerPlugins: readonly string[] = [],
): { level: "warn"; message: string }[] {
  const out: { level: "warn"; message: string }[] = [];
  for (const providerPlugin of cfg.devices?.network?.mode === "open" ? providerPlugins : []) {
    const pc = cfg.extensionConfig[providerPlugin] as { refuseOpenNetwork?: unknown } | undefined;
    if (pc?.refuseOpenNetwork === true) {
      out.push({
        level: "warn",
        message: `extensionConfig."${providerPlugin}".refuseOpenNetwork conflicts with devices.network.mode open. Choose allowlist or use a provider that supports open public access.`,
      });
    }
  }
  const run = cfg.runtime.maxRunSeconds;
  const cmd = cfg.sandbox.limits.maxCommandSeconds;
  if (run > 0 && run < cmd) {
    out.push({
      level: "warn",
      message: `runtime.maxRunSeconds (${run}) is less than sandbox.limits.maxCommandSeconds (${cmd}): sandbox commands are limited to the time left in the run, so commands longer than about ${run} seconds cannot finish; raise runtime.maxRunSeconds to at least ${cmd} if agents need long commands`,
    });
  }
  return out;
}

/** No device to run on: none bound and none can be made (no device provider on in the org; 503). */
export const sandboxUnavailable = (): ApiError =>
  new ApiError(
    "sandbox.unavailable",
    "No device provider is on in this organization; ask an org admin to switch one on",
  );

/**
 * An owner browse found no running instance of the device (409): the picker starts the device
 * for its owner first ({@link SandboxService.ensureRunningForOwner}), so this is an instance that
 * stopped in between (idle suspension) or one that could not be started; retrying starts it.
 */
export const deviceNotRunning = (): ApiError =>
  new ApiError(
    "device.not_running",
    "The device stopped before it could be read. Try again; it will be started first.",
  );

/** The holder name of {@link SandboxService.ensureRunningForOwner}: no conversation holds it. */
const OWNER_START_HOLDER = "device-owner";

const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException("This operation was aborted", "AbortError");

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(abortReason(signal));
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Runs `fn` on `items`, `limit` at a time. */
async function inPool<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const x = items[next++] as T;
      await fn(x);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * The kernel's sandbox service over the `device-provider@2` provider, keyed by **device** (spec
 * 2026-11-07-environments-design §4.2, §5.1): one file system kept until the device is
 * deleted, plus one instance attached to it that comes and goes; all conversations bound to the
 * device (and their sub-agents) share both.
 *
 * - **Lazy creation**: the first use ({@link withOperations} and the others) creates the file
 *   system (`createFileSystem`, name `cap-device-<deviceId>`) and then the instance on it; state
 *   lives in `device_instances`. A file system gone at the provider is never replaced silently:
 *   `fs_status` becomes `lost` and uses fail with `device.files_lost` until
 *   {@link resetFileSystem}.
 * - **Leases** (phase C, spec §10, {@link SandboxLeases}), keyed by device id: using an
 *   instance recorded `running` with the device's provider takes a **shared** lease, so up to
 *   `sandbox.maxConcurrentCommands` holders (all sessions of the device) run at once. Every
 *   lifecycle change (create, resume, rebuild, suspend, destroy, reset) takes the **exclusive**
 *   lease, alone; a caller that needs one on the use path sets the intent so new shared leases wait
 *   for it, and downgrades to a shared lease to run its own command once the instance runs.
 *   Waiting is capped at `sandbox.lockWaitSeconds` (`sandbox.busy`); two replicas using it for the
 *   first time at once still build only one.
 * - **Fencing**: exclusive holders read `generation` and compare-and-increment it with every state
 *   write ({@link SandboxLockLostError}); every acquisition (shared ones too) bumps it first, so a
 *   stale exclusive holder's later writes fail. Shared holders write nothing else but
 *   `last_used_at` (monotonic). A lost lease aborts the signal passed to `fn` and to maintenance
 *   provider calls.
 * - **Suspension and destruction**: the sweeps (`SandboxSweepJobs`, crons) call
 *   {@link suspendIdle} / {@link destroyInactive}; they try the exclusive lease once and skip an
 *   device with any holder; one past `maxRunningMinutes` gets the intent for a short window
 *   (about a second) so the suspension can get in when its commands end. Inactivity destroys only
 *   the instance (files kept); a deleted device or org loses its files too.
 * - **Transparent recovery**: a suspended instance is resumed on next use; when `resume` returns
 *   `gone`, the instance was destroyed, or `fn` throws `SandboxGoneError` (retried once), a new
 *   instance is created on the kept files and `restarted` is true. Several holders hitting `gone`
 *   together rebuild once: the others find the new instance.
 * - **Takeover** (spec §10.5; permission runtime cutover B-1): every holder records itself in
 *   `capk:sandbox-holders:<env>` (again before each `exec`), and the operations it admits carry
 *   its lease token as their holder. An acquirer that finds a record without a live lease (a
 *   crashed holder) revokes exactly that holder's operations, never by a broad kill: the
 *   revocation is owed durably (an outbox row per token) before the record is forgotten, runs
 *   inline, and the owed operation revokes of the instance are delivered by operation id. Under
 *   the exclusive lease, on an instance just resumed from `suspended` (nobody else holds it; a
 *   provider that keeps memory across a pause brings old work back), every started-or-unknown
 *   operation of that generation is revoked too, before the row says running. Nothing is ever
 *   `killAll`ed or `killTagged`. Inline delivery failures are only warned: the revoke jobs keep
 *   them owed.
 * - **Instance identity**: a holder that hits `gone` names the instance by its handle and the
 *   row's `created_at` (set by the fenced write after each `create`); the handle alone is the same
 *   after a rebuild on providers whose handle is the instance name (sandbox-docker).
 *
 * - **Provider per device** (device-provider spec §6.1): a device is bound to its provider
 *   (`devices.provider`, fixed at creation) for life, resolved at every call
 *   ({@link DeviceProviders.forDevice}), the same way for every provider (a dial-in one reaches its
 *   machine through the generic channel inside its own calls). Several
 *   providers serve one org side by side. A use needs the provider loaded **and** on in the
 *   device's org ({@link DeviceProviderSelection.isOnInOrg}); otherwise, and for an instance row
 *   naming another provider, the use fails `device.unavailable` (503) and nothing changes: the
 *   files and instance stay, nothing is demoted, recreated or moved to another provider.
 *   Lifecycle cleanup (destroy, sweeps, reset) only needs the provider loaded. The sweeps run
 *   per provider over its own rows; rows of a provider that is not loaded are never touched.
 *
 * No in-process state: replicas share it through PG and Redis.
 */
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

function emptyResetCandidate(row: Row) {
  return (
    row.provider === "device-kubernetes" &&
    row.fs_resets > 0 &&
    (row.status === "none" || row.status === "creating") &&
    row.fs_status === "none" &&
    row.handle === null &&
    row.fs_handle === null &&
    row.prev_handle === null &&
    row.prev_provider === null &&
    row.instance_limits === null
  );
}

/**
 * Lifecycle work on an instance row runs only with the row's own provider (a device is bound to
 * its provider for life; an instance row of another provider is never written by this kernel).
 */
function assertOwnRow(row: Row, p: DeviceProviderEntry): void {
  if (row.provider !== null && row.provider !== p.plugin) {
    throw new Error(
      `device ${row.device_id}: its instance row belongs to ${row.provider}, not ${p.plugin}`,
    );
  }
}

@Injectable()
export class SandboxService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The record of the instance each holder last used (`capk:sandbox-seen:…`). */
    @Inject(REDIS) private readonly redis: Pick<Redis, "get" | "set" | "getdel">,
    @Inject(SandboxLeases) private readonly leases: SandboxLeases,
    /** The providers (read at every call: providers are ready after the extension load). */
    @Inject(DeviceProviders)
    private readonly providers: Pick<DeviceProviders, "forDevice" | "all"> &
      Partial<Pick<DeviceProviders, "bound" | "isolatedLocal" | "isolatedE2b">>,
    /** Whether a device's provider serves its org now (read at every use, never cached). */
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
    /** The stored device report, refreshed after a create or a resume (never fails the use). */
    @Inject(DeviceReports) private readonly reports: Pick<DeviceReports, "refresh">,
    /**
     * The dial-in relay: a dial-in provider's device whose machine is not connected refuses a new
     * operation before its dispatch is recorded (absent in hand-built services: not checked).
     */
    @Optional()
    @Inject(DialInRelay)
    private readonly relay?: Pick<DialInRelay, "connection">,
    @Inject(PermissionConfigPublication) private readonly publication?: PermissionConfigPublication,
    @Inject(PermissionAuthorityLock) private readonly networkLock?: PermissionAuthorityLock,
    @Inject(PermissionAuthorityEpochStore)
    private readonly networkEpochs?: PermissionAuthorityEpochStore,
  ) {}

  /** Poll interval while waiting for a lease (the leases' own). */
  private get pollMs(): number {
    return this.leases.pollMs;
  }

  /**
   * Whether the device of `orgId` can be used now: its provider is loaded and on in the org
   * ({@link DeviceProviderSelection.isOnInOrg}). A missing device, one of
   * another org or one without a provider is not.
   */
  async availableFor(deviceId: string, orgId: string): Promise<boolean> {
    const provider = await this.deviceProvider(deviceId, orgId);
    return provider != null && (await this.selection.isOnInOrg(orgId, provider));
  }

  /**
   * Whether the provider the device is bound to is loaded here, whatever
   * its org says: for lifecycle work that goes on while the org has the provider off (owed
   * revocations, cleanup).
   */
  async providerLoaded(deviceId: string): Promise<boolean> {
    return (await this.providerOf(deviceId)) !== undefined;
  }

  /**
   * The device's `devices.provider` (null: none recorded; undefined: no such device, or one of
   * another org with `orgId`).
   */
  private async deviceProvider(
    deviceId: string,
    orgId?: string,
  ): Promise<string | null | undefined> {
    const row = await this.db
      .selectFrom("devices")
      .select("provider")
      .where("id", "=", deviceId)
      .$if(orgId !== undefined, (q) => q.where("org_id", "=", orgId as string))
      .executeTakeFirst();
    return row === undefined ? undefined : row.provider;
  }

  /**
   * The loaded provider the device is bound to (no org check: lifecycle work and reads that
   * need no use); undefined when the device is missing, has none or its provider is not loaded.
   */
  private async providerOf(
    deviceId: string,
    orgId?: string,
  ): Promise<DeviceProviderEntry | undefined> {
    return this.providers.forDevice((await this.deviceProvider(deviceId, orgId)) ?? null);
  }

  /**
   * The provider a use of the device of `orgId` runs on: loaded and on in the org, else
   * `device.unavailable` (503, files kept); a missing device or one of another org is
   * `device.not_found`.
   */
  private async require(deviceId: string, orgId: string): Promise<DeviceProviderEntry> {
    const row = await this.db
      .selectFrom("devices")
      .select(["provider", "engine_unauthorized_at"])
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (row === undefined) throw deviceNotFound();
    // The cloud key that created it was retired as dead: no use or create can succeed again.
    if (row.engine_unauthorized_at !== null) {
      if (
        row.provider === "device-kubernetes" &&
        (await hasKubernetesClusterLoss(this.db.db, orgId, deviceId))
      )
        throw deviceFilesLost();
      throw deviceEngineUnauthorized();
    }
    const provider = row.provider;
    const p = this.providers.forDevice(provider);
    if (!p || !(await this.selection.isOnInOrg(orgId, p.plugin))) throw deviceUnavailable(provider);
    return p;
  }

  /**
   * The loaded provider for lifecycle work on the device (no org check: cleanup and maintenance
   * go on while its org has the provider off), else `device.unavailable`; a missing device is
   * `device.not_found`.
   */
  /**
   * The entry a lease point calls the provider through: bound to its lease and authority, passed
   * explicitly (an isolated device point refuses any call made without one).
   */
  private bindProvider(p: DeviceProviderEntry, scope: DeviceCallScope): DeviceProviderEntry {
    return this.providers.bound ? this.providers.bound(p, scope) : p;
  }

  private async loadedFor(deviceId: string): Promise<DeviceProviderEntry> {
    const provider = await this.deviceProvider(deviceId);
    if (provider === undefined) throw deviceNotFound();
    const p = this.providers.forDevice(provider);
    if (!p) throw deviceUnavailable(provider);
    return p;
  }

  /** Concurrent holders of one device (`sandbox.maxConcurrentCommands`, read at every use). */
  private get cap(): number {
    return this.config.get().sandbox.maxConcurrentCommands;
  }

  /**
   * The effective device policy of a device (auto mode spec §4.3): the platform's switch and the
   * org's settings with the device's own mode (a missing device has none). Without `deviceId`:
   * an org-level policy with no choice.
   */
  async devicePolicy(device: { orgId: string; deviceId?: string }): Promise<EffectiveDevicePolicy> {
    return this.facts.devicePolicy(device);
  }

  /** The device's per-call host grant ceiling (`PermissionFacts.readDevice`). */
  async hostGrantCeiling(device: { orgId: string; deviceId: string }): Promise<HostGrantCeiling> {
    return (await this.facts.readDevice(device.orgId, device.deviceId)).hostCeiling;
  }

  /**
   * The device's effective sandbox limits (spec §8.4; auto mode spec §4.2), the same for every
   * provider: the deployment's `sandbox.limits` resources, cpu / memory per the super admin's org
   * override (C19 / Ruling M16), the effective mode and the device's sandbox network
   * ({@link devicePolicy}: public access for ownerless devices is the intersection of platform
   * and org coverage). An operation-boundary provider also gets each operation's network in its scope.
   * `opts.policy`: what the caller already read (avoids the policy queries).
   */
  async deviceLimits(
    device: { orgId: string; deviceId?: string },
    opts: { policy?: EffectiveDevicePolicy } = {},
  ): Promise<DeviceLimits> {
    const cfg = this.config.get().sandbox;
    const [policy, override] = await Promise.all([
      opts.policy ?? this.devicePolicy(device),
      readSandboxLimitOverride(this.db.db, device.orgId),
    ]);
    return effectiveSandboxLimits(
      {
        cpu: cfg.limits.cpu,
        memoryMb: cfg.limits.memoryMb,
        diskMb: cfg.limits.diskMb,
        maxCommandSeconds: cfg.limits.maxCommandSeconds,
        mode: policy.mode,
        network: { kind: policy.network.kind, hosts: [...policy.network.hosts] },
      },
      override,
    );
  }

  /** Standing grants use the same public policy as a new ownerless instance. */
  async ceilingLimits(orgId: string): Promise<SandboxLimits & { network: DeviceNetwork }> {
    const [ceiling, override] = await Promise.all([
      this.facts.orgHostGrantCeiling(orgId),
      readSandboxLimitOverride(this.db.db, orgId),
    ]);
    const cfg = this.config.get().sandbox;
    return effectiveSandboxLimits(
      {
        cpu: cfg.limits.cpu,
        memoryMb: cfg.limits.memoryMb,
        diskMb: cfg.limits.diskMb,
        maxCommandSeconds: cfg.limits.maxCommandSeconds,
        network:
          ceiling.kind === "any"
            ? { kind: "open-public" as const, hosts: [] }
            : { kind: "allowlist" as const, hosts: [...ceiling.hosts] },
      },
      override,
    );
  }

  /** Public host refusals and effective coverage from the same device snapshot. */
  async hostRefusal(device: { orgId: string; deviceId: string }): Promise<{
    refusal: (host: string) => string | null;
    box: DeviceSandbox;
  }> {
    const { refusal, box } = await this.facts.deviceSandboxFacts(device.orgId, device.deviceId);
    return { refusal, box };
  }

  /**
   * The limits state of a device's instance for its page (auto mode spec §4.2), read without a
   * lease: `applied` is what the instance or file system was made with or updated to (null:
   * unknown, or no instance yet), `effective` what it should run with now.
   * `pendingNextUse`: a cloud instance exists and differs; its next use applies the new limits
   * (files kept). `pendingFilesReset`: the provider fixes limits at its file system
   * (`limitsApplyAt: "fileSystem"`) and cannot `update` them, so only a file reset applies them.
   * `opts.policy`: the device's effective policy when the caller already
   * read it ({@link devicePolicy}).
   */
  async limitsState(
    device: { orgId: string; deviceId: string },
    opts: { policy?: EffectiveDevicePolicy } = {},
  ): Promise<DeviceLimitsState> {
    const [policy, row, p] = await Promise.all([
      opts.policy ?? this.devicePolicy(device),
      this.db
        .selectFrom("device_instances")
        .select(["provider", "status", "handle", "fs_status", "instance_limits", "generation"])
        .where("device_id", "=", device.deviceId)
        .where("org_id", "=", device.orgId)
        .executeTakeFirst(),
      this.providerOf(device.deviceId, device.orgId),
    ]);
    return instanceLimitsState(policy, p && row?.provider === p.plugin ? row : undefined);
  }

  /** Run inside final admission, under the authority lock. An old holder may never
   * publish a freshly read policy under the token of a different publication. */
  async verifiedNetwork(orgId: string, deviceId: string, h: SandboxHandle): Promise<DeviceNetwork> {
    const subject = { orgId, deviceId };
    const row = await this.db
      .selectFrom("device_instances as i")
      .innerJoin("devices as d", "d.id", "i.device_id")
      .selectAll("i")
      .where("i.device_id", "=", deviceId)
      .where("i.org_id", "=", orgId)
      .where("d.org_id", "=", orgId)
      .whereRef("i.provider", "=", "d.provider")
      .where("d.deleted_at", "is", null)
      .executeTakeFirst();
    const token = h.networkFence?.token;
    if (
      row?.status === "running" &&
      row.handle &&
      row.fs_status !== "lost" &&
      token !== undefined &&
      token === networkGeneration(row) &&
      canonicalJson(bareHandle(row.handle)) === canonicalJson(bareHandle(h))
    ) {
      const rec = readInstanceLimits(row.instance_limits);
      const policy = await this.devicePolicy(subject);
      if (
        rec.applied &&
        !rec.pending &&
        !rec.unapplied &&
        sameAppliedCoverage(rec.applied, policy)
      ) {
        const provider = this.providers.forDevice(row.provider);
        if (provider) {
          baselineRules(provider.impl.declarations, rec.applied.network);
          return rec.applied.network;
        }
      }
    }
    throw new DeviceAccessError(
      "not_running",
      "Device network authority changed. Retry with the current settings.",
    );
  }

  /** The held handle identifies the publication. Resolve it again inside admission,
   * before recording the intent. Native reads carry the same baseline as commands. */
  private verifyPublication(
    ctx: { orgId: string; deviceId: string },
    h: SandboxHandle,
    provider: Pick<DeviceProvider, "declarations">,
  ) {
    return async (rules: OperationRules): Promise<OperationRules> => {
      const network = await this.verifiedNetwork(ctx.orgId, ctx.deviceId, h);
      const baseline = baselineRules(provider.declarations, network);
      if ((baseline.writeRoots === "instance") !== (rules.writeRoots === "instance"))
        throw new SandboxScopeDeniedError(
          "Device provider changed. Retry with the current settings.",
        );
      return provider.declarations.owner ? rules : baseline;
    };
  }

  /**
   * The device's instance state as shown to people (read only, no lease): `running` /
   * `suspended` and the last use. No instance, a destroyed one, or one stuck in `creating` (being
   * created, or a failed create the next use retries) is null.
   */
  async status(
    orgId: string,
    deviceId: string,
  ): Promise<{ status: "running" | "suspended"; lastUsedAt: Date } | null> {
    const row = await this.db
      .selectFrom("device_instances")
      .select(["status", "last_used_at"])
      .where("device_id", "=", deviceId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!row || (row.status !== "running" && row.status !== "suspended")) return null;
    return { status: row.status, lastUsedAt: row.last_used_at };
  }

  /**
   * The instance the device records now (its `created_at`), while it has one that runs or is
   * suspended; null otherwise. Read without a lease: a caller inside a use reads the
   * instance its own lease keeps.
   */
  async currentInstance(
    deviceId: string,
  ): Promise<{ createdAt: Date; provider: string | null } | null> {
    // org-filter: deviceId is the device its caller already resolved in its org (the tool's bound
    // device); the instance row is keyed by its device
    const row = await this.db
      .selectFrom("device_instances")
      .select(["status", "handle", "created_at", "provider"])
      .where("device_id", "=", deviceId)
      .executeTakeFirst();
    if (!row || row.handle === null) return null;
    if (row.status !== "running" && row.status !== "suspended") return null;
    return { createdAt: row.created_at, provider: row.provider };
  }

  /**
   * Runs `fn` on the device's instance only while it runs the instance created at
   * `instance.createdAt` (background tasks, spec 2026-11-05-background-bash-design §4.3). It never
   * creates, resumes or rebuilds one: an instance that is missing, suspended, being created or
   * destroyed (or recorded with another provider) is `not_running`, one that records another
   * instance is `other_instance`. Otherwise `fn` runs under a shared lease, as a use's
   * holder does (crashed holders' operations revoked exactly), with its tag on every exec, and
   * `last_used_at` moves forward when it ends. Waits for the lease up to `sandbox.lockWaitSeconds`
   * (`sandbox.busy`); `signal` (optional) ends the wait with its abort reason. The signal passed
   * to `fn` aborts with `signal` or when the lease is lost. Errors of `fn` (`SandboxGoneError`
   * too) are thrown as they are.
   *
   * Only rules-free stop, status and cleanup callers opt into maintenance. They must
   * remain usable with a disabled provider and cannot publish rules or wake a machine.
   */
  async ifRunning<T>(
    deviceId: string,
    instance: RunningInstance,
    fn: (p: TaggedProvider, h: SandboxHandle, signal: AbortSignal) => Promise<T>,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<IfRunningResult<T>> {
    return this.ifRunningAs(deviceId, instance, fn, signal);
  }

  private async ifRunningAs<T>(
    deviceId: string,
    instance: RunningInstance,
    fn: (
      p: TaggedProvider,
      h: SandboxHandle,
      signal: AbortSignal,
      /** The held entry (its lease token and instance), for a held kernel read. */
      held: Entered,
    ) => Promise<T>,
    signal: AbortSignal,
  ): Promise<IfRunningResult<T>> {
    const p = await this.loadedFor(deviceId);
    const env = deviceId;
    const deadline = Date.now() + this.config.get().sandbox.lockWaitSeconds * 1000;
    const token = randomUUID();
    const maintenance = instance.maintenance === true;
    const published = (row: Row) => confirmedPublication(row) !== undefined;
    for (let retry = false; ; retry = true) {
      if (signal.aborted) throw abortReason(signal);
      if (retry && Date.now() >= deadline) throw sandboxBusy();
      // org-filter: deviceId comes from an org-scoped background task row or a kernel-written
      // operation intent, never caller input; the instance row is keyed by its device
      const row = await this.db
        .selectFrom("device_instances")
        .selectAll()
        .where("device_id", "=", env)
        .executeTakeFirst();
      if (!row) return { kind: "not_running", status: "gone" };
      if (row.created_at.getTime() !== instance.createdAt.getTime()) {
        return { kind: "other_instance" };
      }
      if (!this.usable(row, p, null)) return { kind: "not_running", status: row.status };
      if (await this.mustRetire(row, p)) return { kind: "not_running", status: "gone" };
      // A stat can wake a remotely paused device. Never send one for cleanup.
      if (!maintenance && !published(row)) {
        const result = await this.applyLimitsIfRunning({ deviceId, orgId: row.org_id }, signal);
        if (result === "not_running") return { kind: "not_running", status: "gone" };
        continue;
      }
      // the instance this check saw: its handle plus `created_at` (never `generation`, which
      // every lease bumps)
      const want: Instance = { handle: row.handle, createdAt: row.created_at.getTime() };
      const lease = await this.leases.tryShared(env, this.cap, token);
      if (lease) {
        const e = await this.asShared(
          { orgId: row.org_id, deviceId: env },
          p,
          lease,
          (r): r is Row & { handle: SandboxHandle } =>
            this.usable(r, p, null) && isInstance(r, want) && (maintenance || published(r)),
          signal,
        );
        if (e) {
          try {
            const bound = { deviceId: env, lease: e.lease, authority: instance.authority };
            const impl = this.bindProvider(p, bound).impl;
            // abort-any(short): roots are the caller's signal and a per-hold lease signal
            const sig = AbortSignal.any([signal, lease.signal]);
            try {
              const handle = maintenance ? bareHandle(e.handle) : e.handle;
              return { kind: "ran", value: await fn(impl, handle, sig, e) };
            } catch (err) {
              if (isFileSystemGoneError(err)) throw await this.filesGone(env, p, e);
              throw err;
            }
          } finally {
            await this.leave(env, e);
          }
        }
        // the row changed between the check and the lease: classify it again
        continue;
      }
      if (Date.now() + this.pollMs > deadline) throw sandboxBusy();
      await sleep(this.pollMs + Math.floor(Math.random() * this.pollMs), signal);
    }
  }

  /**
   * Holds the device's running instance for a stream to one of its services (browser use spec
   * §6.2: an open viewer counts as device use). It never creates, resumes or rebuilds an
   * instance: a device without a running instance, whose provider is off in `orgId`, or that is
   * in a lifecycle change (an exclusive lease or a pending intent) is refused with
   * `DeviceAccessError("provider_unavailable")`; a provider without `openStream` with
   * `capability_missing`.
   *
   * A hold is not a lease ({@link SandboxLeases.streamHold}): it takes no
   * `sandbox.maxConcurrentCommands` slot and never blocks a lifecycle change. Idle suspension and
   * the inactivity destruction (on any replica) skip a device with a live hold; the forced
   * suspension after `maxRunningMinutes` does not. Network delivery preserves holds while
   * checking for a change. Other exclusive acquisitions or their intents make the next
   * renewal fail, so the returned `signal` aborts (also when the caller's `signal` aborts or a
   * renewal deadline passes) and the hold is released. `release()` is idempotent and moves
   * `last_used_at` forward, so the idle clock starts when the viewer goes.
   */
  async holdForStream(
    deviceId: string,
    orgId: string,
    signal: AbortSignal,
    bind?: StreamBinder,
  ): Promise<StreamHold> {
    signal.throwIfAborted();
    let p: DeviceProviderEntry;
    try {
      p = await this.require(deviceId, orgId);
    } catch (err) {
      if (err instanceof ApiError && err.code === "device.unavailable")
        throw streamUnavailable(err.message);
      if (err instanceof ApiError && err.code === "device.not_found")
        throw new DeviceAccessError("no_device", err.message);
      throw err;
    }
    const impl = p.impl;
    if (!impl.openStream)
      throw new DeviceAccessError(
        "capability_missing",
        "This device's provider cannot open streams to device services; choose a device on a provider that supports them.",
      );
    try {
      if ((await this.applyLimitsIfRunning({ orgId, deviceId }, signal)) === "not_running")
        throw streamUnavailable();
    } catch (err) {
      if (err instanceof ApiError && err.code === "device.provider_no_allowlist")
        throw streamUnavailable(err.message);
      throw err;
    }
    const row = () =>
      this.db
        .selectFrom("device_instances")
        .selectAll()
        .where("device_id", "=", deviceId)
        .where("org_id", "=", orgId)
        .executeTakeFirst();
    const before = await row();
    if (!before || !this.usable(before, p, null)) throw streamUnavailable();
    const lease = await this.leases.streamHold(deviceId);
    if (!lease) throw streamUnavailable();
    // read again after the hold is recorded: a lifecycle change that finished before it was
    // recorded shows in the row; one that starts later ends the hold
    let after: Row | undefined;
    try {
      after = await row();
    } catch (err) {
      await lease.release();
      throw err;
    }
    const publication = after && confirmedPublication(after);
    if (
      !after ||
      publication === undefined ||
      !this.usable(after, p, null) ||
      after.created_at.getTime() !== before.created_at.getTime()
    ) {
      await lease.release();
      throw streamUnavailable();
    }
    // an open viewer is device use: its last use moves when the hold is taken and when it ends
    const touch = () =>
      this.touchStream(deviceId, orgId).then(
        () => undefined,
        (err: unknown) => this.log.warn("cannot update sandbox last_used_at", { deviceId, err }),
      );
    await touch();
    // abort-any(short): roots are the caller's signal and a per-hold lease signal
    const sig = AbortSignal.any([signal, lease.lost]);
    let released: Promise<void> | undefined;
    const onAbort = () => void release();
    const release = (): Promise<void> => {
      released ??= (async () => {
        sig.removeEventListener("abort", onAbort);
        await lease.release();
        await touch();
      })();
      return released;
    };
    sig.addEventListener("abort", onAbort, { once: true });
    if (sig.aborted) {
      await release();
      throw abortReason(sig);
    }
    // Docker and isolated device points open only a bound stream: the viewer mints the binding for
    // this hold (its marker written before the open), and the point is bound to it, acting for
    // the binding's account. Without a binder it is refused like any unbound call.
    let streamImpl: Pick<DeviceProvider, "openStream" | "ensureService"> = impl;
    const isolatedE2b = this.providers.isolatedE2b?.(p);
    if (
      p.plugin === "device-docker" ||
      p.plugin === "device-kubernetes" ||
      isolatedE2b ||
      this.providers.isolatedLocal?.(p)
    ) {
      try {
        if (!bind) throw streamUnavailable();
        const holdToken = lease.token;
        const binding = await bind({
          token: holdToken,
          live: () => this.leases.streamHoldLive(deviceId, holdToken),
        });
        streamImpl = this.bindProvider(p, {
          deviceId,
          lease: streamHoldLease(deviceId, lease),
          authority: streamViewerAuthority(binding),
          stream: binding,
        }).impl;
      } catch (err) {
        await release();
        throw err;
      }
    }
    // E2B verifies the running service's baseline under the same viewer hold before open.
    const reach = isolatedE2b ? streamImpl : impl;
    const open = streamImpl.openStream;
    if (!open) {
      await release();
      throw streamUnavailable();
    }
    return {
      h: forDispatch(after.handle, publication),
      p: {
        openStream: open.bind(streamImpl),
        declarations: impl.declarations,
        ...(reach.ensureService && { ensureService: reach.ensureService.bind(reach) }),
      },
      signal: sig,
      release,
    };
  }

  /**
   * Runs `fn` with the device service methods of the device's provider (browser use spec §5),
   * as any use of the device does ({@link withSandbox}: the instance is created or resumed,
   * `last_used_at` moves forward). `admit` sees the provider's methods first, before any lease
   * or instance work, so a provider without services is refused without touching the device.
   */
  async withDeviceServices<T>(
    ctx: SandboxUseContext,
    admit: (p: DeviceServiceMethods) => void,
    fn: ServiceUse<T>,
    signal: AbortSignal,
  ): Promise<T> {
    admit(serviceMethodsOf((await this.require(ctx.deviceId, ctx.orgId)).impl));
    return this.withSandboxUse(ctx, { kind: "services", fn }, signal);
  }

  /**
   * A short lease on one path of the device around the kernel's own read-modify-write of
   * that file (spec §10.4); waits up to 30 s, then throws `SandboxPathBusyError`. Its `signal`
   * aborts when a renewal finds it lost.
   */
  pathLease(deviceId: string, path: string, signal: AbortSignal): Promise<SandboxPathLease> {
    return this.leases.pathLease(deviceId, path, signal, PATH_LEASE_WAIT_MS);
  }

  /** Trusted staging only. The callback receives no exec, browsing or lifecycle methods. */
  async withPreparation<T>(
    ctx: SandboxUseContext,
    purpose: PreparationPurpose,
    roots: readonly string[],
    fn: (p: SandboxPreparation, signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return this.withSandboxUse(
      ctx,
      {
        kind: "preparation",
        run: (h, provider, info, sig) =>
          this.prepareFor(ctx, h, provider, info, purpose, roots, fn, sig),
      },
      signal,
    );
  }
  private async prepareFor<T>(
    ctx: SandboxUseContext,
    h: SandboxHandle,
    provider: DeviceProvider,
    info: SandboxUseInfo,
    purpose: PreparationPurpose,
    roots: readonly string[],
    fn: (p: SandboxPreparation, signal: AbortSignal) => Promise<T>,
    sig: AbortSignal,
  ): Promise<T> {
    const operation = async (path: string, signal: AbortSignal) => {
      // Lease-fenced preparation reads the enrolled device and publication without dispatch.
      const authority = await runOutsideTransaction(() =>
        this.operationIntents.preparation(ctx, signal, this.verifyPublication(ctx, h, provider)),
      );
      // attachments: exactly the one directory FetchAttachment writes for the call's root
      // conversation, derived by the same helper, nothing else under the attachments root
      const base =
        purpose === "skills"
          ? info.roots.skills
          : attachmentsDir(info.roots, authority.rootConversationId);
      if (
        !posix.isAbsolute(path) ||
        posix.normalize(path) !== path ||
        !roots.some((root) => path === root || path.startsWith(root + "/")) ||
        roots.length === 0 ||
        roots.some(
          (root) =>
            posix.normalize(root) !== root || (root !== base && !root.startsWith(`${base}/`)),
        )
      )
        throw new SandboxScopeDeniedError(
          "Preparation roots must stay inside the trusted purpose directory",
        );
      const { rules } = authority;
      return parseOperationRules({
        publicNetwork: rules.publicNetwork,
        privateHosts: [],
        writeRoots: rules.writeRoots === "instance" ? "instance" : [...roots],
      });
    };
    return fn(
      {
        readFile: async (path, opts) => {
          // abort-any(short): one file under a preparation lease
          const signal = AbortSignal.any([sig, opts.signal]);
          return provider.readFile(
            h,
            { path, maxBytes: opts.maxBytes, rules: await operation(path, signal) },
            signal,
          );
        },
        writeFile: async (path, bytes, request) => {
          // abort-any(short): one file under a preparation lease
          const signal = AbortSignal.any([sig, request]);
          const input = { path, bytes, rules: await operation(path, signal) };
          return provider.writeFile(
            h,
            purpose === "skills" ? skillsPreparation(input) : input,
            signal,
          );
        },
        stat: async (path, request) => {
          // abort-any(short): one file under a preparation lease
          const signal = AbortSignal.any([sig, request]);
          return provider.stat(h, { path, rules: await operation(path, signal) }, signal);
        },
      },
      sig,
    );
  }
  /**
   * Owner browse scopes never manufacture a conversation or Full consent. `narrow.readRoots`
   * roots every call's scope at those paths (a project's files: its root); what the device answers
   * there is its own rule.
   */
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
    await this.authority.resolveBrowse(ctx, signal, narrow);
    const row = await this.readRow(ctx);
    if (!row) throw deviceNotRunning();
    await this.require(ctx.deviceId, ctx.orgId);
    const result = await this.ifRunningAs(
      ctx.deviceId,
      {
        createdAt: row.created_at,
        authority: ctx.authority,
      },
      async (provider, h, sig) => {
        const { list, scan } = provider;
        if (!list || !scan)
          throw new SandboxScopeDeniedError("Owner browsing is unavailable on this provider");
        const check = async (path: string, signal: AbortSignal) => {
          // abort-any(short): one browse request under this hold
          const combined = AbortSignal.any([sig, signal]);
          // Lease-fenced browsing checks the enrolled device and its publication.
          const { rules, readRoots } = await runOutsideTransaction(() =>
            this.operationIntents.browse(
              ctx,
              combined,
              this.verifyPublication(ctx, h, provider),
              narrow,
            ),
          );
          if (
            posix.normalize(path) !== path ||
            !readRoots.some(
              (root) => path === root || path.startsWith(root === "/" ? root : `${root}/`),
            )
          )
            throw new SandboxScopeDeniedError("The path is outside the authorized browse roots");
          combined.throwIfAborted();
          return { rules, combined };
        };
        return fn(
          {
            stat: async (path, signal) => {
              const { rules, combined } = await check(path, signal);
              return provider.stat(h, { path, rules }, combined);
            },
            list: async (path, opts) =>
              list.call(provider, h, path, {
                limit: opts.limit,
                signal: (await check(path, opts.signal)).combined,
              }),
            scan: async (base, opts) =>
              scan.call(provider, h, base, { signal: (await check(base, opts.signal)).combined }),
          },
          sig,
        );
      },
      signal,
    );
    if (result.kind !== "ran") throw deviceNotRunning();
    return result.value;
  }

  recoverCommand(key: Parameters<SandboxOperationIntents["recoverCommand"]>[0]) {
    return this.operationIntents.recoverCommand(key);
  }

  /**
   * Makes the device's instance run for its owner (permission activation L2, Hook 3), before an
   * owner browse ({@link withBrowse}) of a device that may be stopped: the owner, membership and
   * browsing ceiling checks of the browse first (`resolveBrowse`), then the lifecycle `enter` a
   * use takes (the exclusive lease creates or resumes the instance with `maxRunningSandboxes` and
   * fencing), and the lease
   * is left at once. No conversation holds it and nothing runs in it; what the start caused is
   * not marked seen, so each conversation's next use still learns of it. `narrow` is the browse's
   * own (see {@link withBrowse}), checked before the start, so a browse admission refuses never
   * starts the device.
   */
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
    await this.authority.resolveBrowse(ctx, signal, narrow);
    const p = await this.require(ctx.deviceId, ctx.orgId);
    const use: SandboxUseContext = {
      orgId: ctx.orgId,
      deviceId: ctx.deviceId,
      holderConversationId: OWNER_START_HOLDER,
      actor: { accountId: ctx.accountId, conversationId: OWNER_START_HOLDER },
      authority: ctx.authority,
    };
    const e = await this.enter(use, p, signal, null, () => this.wantedLimits(use));
    await this.leave(ctx.deviceId, e);
  }

  /**
   * Makes the device's instance run for a managed call before its permission review reads the
   * device's facts: the lifecycle `enter` the call's own use takes (the exclusive lease creates
   * or resumes the bound instance with the current limits and fencing, and
   * records a cloud instance's permission evidence), then the lease is left at once. Nothing runs
   * in it; what the start caused is kept for the holder's next use to tell (as a silent use).
   */
  async ensureRunning(use: SandboxUseContext, signal: AbortSignal): Promise<void> {
    const p = await this.require(use.deviceId, use.orgId);
    const e = await this.enter(use, p, signal, null, () => this.wantedLimits(use));
    try {
      await this.deferNotice(use.deviceId, use.holderConversationId, e);
    } finally {
      await this.leave(use.deviceId, e);
    }
  }

  /** The job carries an identity, never a policy. A replay after a later publication
   * repairs the latest boundary, including a lost acknowledgement of an earlier stat. */
  async reconcileNetwork(job: NetworkApplyJob): Promise<void> {
    const { orgId, deviceId } = job;
    if (
      !orgId ||
      !deviceId ||
      !["platform", "org"].includes(job.level) ||
      !Number.isSafeInteger(job.epoch) ||
      job.epoch < 1
    )
      throw new Error("Invalid network application job");
    await this.applyLimitsIfRunning(
      { deviceId, orgId },
      AbortSignal.timeout(this.config.get().sandbox.lockWaitSeconds * 1000),
      false,
      job,
    );
  }

  /** Each snapshot or publication commits independently. A live caller transaction cannot
   * lend its locks to requires_new. Install a fresh prelude before opening that transaction
   * so the run fence can take its org row first and its conversation rows afterwards. */
  private async networkTransaction<T>(
    subject: Pick<NetworkApplyJob, "orgId" | "deviceId">,
    work: () => Promise<T>,
  ): Promise<T> {
    const { publication, networkLock } = this;
    if (!publication || !networkLock) throw new Error("Missing network authority");
    return withTransactionFencePrelude(
      () => networkLock.acquire(subject, { kind: "admit" }),
      () => publication.txHost.run(work, { propagation: "requires_new" }),
    );
  }

  /** A lifecycle receipt belongs to the provider revision that produced it. */
  private assertNetworkProvider(p: DeviceProviderEntry): void {
    this.assertProviderRevision(p.plugin, p.version, p.impl.declarations.egressAllowlist);
  }

  private assertProviderRevision(
    plugin: string,
    version: string,
    egressAllowlist: DeviceProvider["declarations"]["egressAllowlist"],
  ): void {
    const current = this.providers.forDevice(plugin);
    if (
      !current ||
      current.plugin !== plugin ||
      current.version !== version ||
      current.impl.declarations.owner !== false ||
      current.impl.declarations.egressAllowlist !== egressAllowlist
    )
      throw deviceUnavailable(plugin);
  }

  /** Capture before reading limits. Never hold an authority lock across provider I/O.
   * The final check runs in the same transaction as the fenced write or handle commit. */
  private async lifecycleFence(
    row: Row,
    p: DeviceProviderEntry,
    snapshot?: AuthorityEpochVector,
  ): Promise<Fence> {
    const { publication, networkLock, networkEpochs } = this;
    // Nest injects all three. Hand-built services without publication support omit all three.
    if (p.impl.declarations.owner || (!publication && !networkLock && !networkEpochs))
      return { gen: row.generation };
    if (!publication || !networkLock || !networkEpochs)
      throw new Error("Missing network authority");
    const subject = { orgId: row.org_id, deviceId: row.device_id };
    const revisionLocked = async () => {
      await publication.assertCurrent();
      return networkEpochs.readLocked(subject);
    };
    const revision = snapshot ?? (await this.networkTransaction(subject, revisionLocked));
    return {
      gen: row.generation,
      verifyNetworkLocked: async () => {
        const current = await revisionLocked();
        this.assertNetworkProvider(p);
        if (revision.platform !== current.platform || revision.org !== current.org)
          throw new SandboxLockLostError(row.device_id, "generation");
      },
    };
  }

  private async withNetworkAuthority<T>(
    target: NetworkTarget,
    read: (vector: AuthorityEpochVector) => Promise<T>,
  ) {
    const { publication, networkLock, networkEpochs } = this;
    if (!publication || !networkLock || !networkEpochs)
      throw new Error("Missing network authority");
    const subject = { orgId: target.orgId, deviceId: target.deviceId };
    return this.networkTransaction(subject, async () => {
      await publication.assertCurrent();
      const vector = await networkEpochs.readLocked(subject);
      if ("level" in target && (vector[target.level] ?? 0) < target.epoch)
        throw new Error("Network job precedes its publication");

      return read(vector);
    });
  }

  /** Older inactivity sweeps kept pending limits on the destroyed row. A previous
   * incarnation's proof cannot settle a create, a failed rebuild or an uncertain resume. */
  private async clearDestroyedLimits(
    target: NetworkTarget,
    row: Row,
    provider: string | null,
    lease: SandboxLease,
  ) {
    if (!(await lease.renew())) throw new SandboxLockLostError(target.deviceId);
    return this.withNetworkAuthority(target, async (vector) => {
      if (lease.signal.aborted) throw new SandboxLockLostError(target.deviceId);
      if (!provider || provider !== row.provider || !row.handle || !row.destroyed_at)
        throw new Error("Unconfirmed network instance state");
      const result = await this.db
        .updateTable("device_instances")
        .set({ instance_limits: null, generation: row.generation + 1 })
        .where("org_id", "=", target.orgId)
        .where("device_id", "=", target.deviceId)
        .where("provider", "=", provider)
        .where("generation", "=", row.generation)
        .where("created_at", "=", row.created_at)
        .where("status", "=", "destroyed")
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom("device_instance_destructions")
              .select("device_id")
              .where("device_id", "=", target.deviceId)
              .where("provider", "=", provider)
              .where("instance_generation", "=", String(row.created_at.getTime()))
              .where("confirmed", "=", true),
          ),
        )
        .returning("generation")
        .executeTakeFirst();
      if (!result) throw new Error("Unconfirmed network instance state");
      if (lease.signal.aborted) throw new SandboxLockLostError(target.deviceId);
      return { generation: result.generation, vector };
    });
  }

  /** Both reads run in short authority transactions. Provider I/O is between them.
   * Commit the acknowledgement only while the observed epochs and lease still agree. */
  private async networkSnapshot(
    job: NetworkApplyJob,
    p: DeviceProviderEntry,
    complete?: { revision: string; lease: SandboxLease; fence: Fence },
  ) {
    const subject = { orgId: job.orgId, deviceId: job.deviceId };
    return this.withNetworkAuthority(job, async (vector) => {
      this.assertNetworkProvider(p);
      const org = await this.db
        .selectFrom("orgs")
        .select("settings")
        .where("id", "=", job.orgId)
        .executeTakeFirstOrThrow();
      const platform = await readDeviceSandboxSettingsView(this.db.db, this.config, this.log);
      const network = resolvePublicNetwork(
        platform.network,
        orgDeviceSandboxOf(org.settings).deviceNetwork,
      );
      const revision = JSON.stringify([vector, network]);
      const want = await this.deviceLimits(subject, {
        policy: {
          mode: "sandbox",
          allowedMode: "sandbox",
          network: {
            kind: network.mode === "open" ? "open-public" : "allowlist",
            hosts: [...network.hosts],
          },
        },
      });
      if (complete) {
        const { lease, fence } = complete;
        if (revision !== complete.revision || lease.signal.aborted)
          throw new SandboxLockLostError(job.deviceId, "generation");
        const prior =
          p.plugin === "device-docker" || p.plugin === "device-kubernetes"
            ? await this.db
                .selectFrom("device_instances")
                .select("instance_limits")
                .where("org_id", "=", job.orgId)
                .where("device_id", "=", job.deviceId)
                .where("generation", "=", fence.gen)
                .executeTakeFirstOrThrow()
            : undefined;
        const result = await this.db
          .updateTable("device_instances")
          .set({
            generation: fence.gen + 1,
            instance_limits: retainDockerResources(
              p.plugin,
              prior?.instance_limits,
              publishedLimits(p.plugin, want, fence),
            ),
          })
          .where("org_id", "=", job.orgId)
          .where("device_id", "=", job.deviceId)
          .where("status", "=", "running")
          .where("provider", "=", p.plugin)
          .where("generation", "=", fence.gen)
          .executeTakeFirstOrThrow();
        if (result.numUpdatedRows !== 1n)
          throw new SandboxLockLostError(job.deviceId, "generation");
      }
      return { revision, want, vector };
    });
  }

  /**
   * Refresh the running instance under an exclusive lease. A service or viewer may never
   * create, wake or replace it. A suspended row with pending rules could still be running
   * after a lost resume reply, so re-establish suspension before reporting not_running.
   * A narrowing-only probe may defer a widening until it knows the service is running.
   *
   * The caller's budget bounds the lease wait. After acquisition, use the lifecycle budget
   * so time spent waiting cannot interrupt the publication. Delivery serializes even a replay,
   * ending viewer holds only when the leased instance needs a change.
   */
  async applyLimitsIfRunning(
    use: Pick<SandboxUseContext, "deviceId" | "orgId">,
    signal: AbortSignal,
    narrowingOnly = false,
    job?: NetworkApplyJob,
  ): Promise<"applied" | "unchanged" | "not_running"> {
    const env = use.deviceId;
    const needsApply = (p: DeviceProviderEntry, row: Row, want: DeviceLimits) =>
      unsupportedNetwork(p, want) ||
      (mustApply(row, want) && (!narrowingOnly || narrowing(row, want)));
    const probe = job ? undefined : await this.require(env, use.orgId);
    if (probe) {
      const before = await this.readRow(use);
      if (!this.usable(before, probe, null) && !uncertainResume(before, probe))
        return "not_running";
      if (!uncertainResume(before, probe)) {
        // The retained instance can outlive its device. Match the live check under the lease
        // if the policy read sees deletion first. Maintenance never runs this preflight.
        let target: DeviceLimits;
        try {
          target = await this.deviceLimits(use);
        } catch (error) {
          if (error instanceof ApiError && error.code === "device.not_found") return "not_running";
          throw error;
        }
        if (!needsApply(probe, before, target)) return "unchanged";
      }
    }
    const lease = await this.leases.acquireExclusive(
      env,
      signal,
      this.config.get().sandbox.lockWaitSeconds * 1000,
      { intent: true, networkProbe: !!job },
    );
    try {
      // abort-any(rare): once per sandbox limits change
      const sig = AbortSignal.any([AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS), lease.signal]);
      // under the lease, as `ensure` checks: a device deleted while this waited gets nothing
      // recreated on it
      const live = await this.db
        .selectFrom("devices")
        .select("provider")
        .where("id", "=", env)
        .where("org_id", "=", use.orgId)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (!live) return "not_running";
      // read again under the lease: another holder may have applied, suspended or replaced it
      const row = await this.readRow(use);
      // Check stopped rows under the lease, even when the provider is unloaded.
      if (
        job &&
        (!row ||
          row.status === "destroyed" ||
          ((row.status === "none" || row.status === "suspended") &&
            !hasPendingLimits(row.instance_limits)))
      ) {
        if (row?.status === "destroyed" && hasPendingLimits(row.instance_limits))
          await this.clearDestroyedLimits(job, row, live.provider, lease);
        else await this.withNetworkAuthority(job, async () => {});
        if (!(await lease.renew())) throw new SandboxLockLostError(env);
        return "not_running";
      }
      const found = probe ?? this.providers.forDevice(live.provider);
      if (!found) throw deviceUnavailable(live.provider);
      // the kernel's own limits work, under this exclusive lease
      const p = this.bindProvider(found, { deviceId: env, lease, authority: WORKER_AUTHORITY });
      if (job && p.impl.declarations.owner) return "not_running";
      const snapshot = job ? await this.networkSnapshot(job, p) : undefined;
      if (job && !(await lease.renew())) throw new SandboxLockLostError(env);
      if (!this.usable(row, p, null) && !uncertainResume(row, p)) {
        if (job) throw new Error("Unconfirmed network instance state");
        return "not_running";
      }
      if (snapshot && !uncertainResume(row, p) && !needsApply(p, row, snapshot.want))
        return "unchanged";
      if (job) await this.leases.endNetworkStreams(lease);
      const fence = await this.lifecycleFence(row, p, snapshot?.vector);
      await this.fenced(lease, env, fence, {});
      const want = snapshot?.want ?? (await this.deviceLimits(use));
      if (job && unsupportedNetwork(p, want)) {
        await this.markPending(row, lease, fence, want);
        await this.quarantine(row, p, lease, fence, row.handle, true);
        return "not_running";
      }
      if (uncertainResume(row, p)) {
        await this.quarantine(row, p, lease, fence, row.handle);
        baselineRules(p.impl.declarations, want.network);
        return "not_running";
      }
      if (!needsApply(p, row, want)) return "unchanged";
      await this.applyLimits(
        null,
        p,
        lease,
        row,
        row.handle,
        fence,
        sig,
        want,
        job && snapshot
          ? async () => {
              if (!(await lease.renew())) throw new SandboxLockLostError(env);
              await this.networkSnapshot(job, p, { revision: snapshot.revision, lease, fence });
            }
          : undefined,
      );
      return "applied";
    } finally {
      await lease.release();
    }
  }

  /**
   * A kernel read of the device on behalf of a run (permission activation L2), whose provider
   * stats, reads and lists only, each call a kernel read admitted and claimed on its own
   * (`SandboxOperationIntents.admitKernelRead`: the run's current claim with its run in the state
   * the purpose needs, a random operation id, the profile scope narrowed to the one covering
   * path). Any other method is refused before admission. No path lease is taken. By purpose:
   * - `project_root` (Hook 1, the run `queued`): the use a tool call's would be (the instance made
   *   or resumed, the read silent for the holder), narrowed to the root, its `AGENTS.md` and its
   *   `.agents/skills`.
   * - `write_base` (streaming tool input spec §4.1, the run `running`): only on the device's
   *   running instance, as an owner browse is ({@link ifRunning}): it never makes, wakes, resumes
   *   or rebuilds one (else {@link KernelReadInstanceNotRunning}) and touches no seen record;
   *   `stat` and `readFile` of exactly its path.
   * - `git_root` (a device with an owner, the run `running`): as `write_base`, only on the running
   *   instance; `stat` of `<ancestor>/.git` of its directory.
   * Only the kernel's own run code calls this: no tool context, Platform operation or route has it.
   */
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
    const c = read.claim;
    if (
      (read.purpose !== "project_root" &&
        read.purpose !== "write_base" &&
        read.purpose !== "git_root") ||
      c.orgId !== ctx.orgId ||
      c.conversationId !== ctx.holderConversationId ||
      c.runId !== ctx.actor.runId ||
      ctx.actor.conversationId !== ctx.holderConversationId
    )
      throw new SandboxScopeDeniedError("The kernel read does not match its run");
    if (read.purpose === "project_root")
      return this.withSandboxUse(ctx, { kind: "kernelRead", read, fn }, signal);
    return this.withRunningKernelRead(ctx, read, fn, signal);
  }

  /**
   * The nearest git root of each of `dirs` on a device with an owner (device model simplification
   * design, §6.2: the directory a write approval proposes): one `git_root` kernel read per
   * directory under the run's current `claim` ({@link withKernelRead}), stating `<ancestor>/.git`
   * nearest first, at most `GIT_ROOT_MAX_LEVELS` levels. A directory without one is left out.
   * Only the kernel's own review of a call asks this, never a tool, route or Platform operation.
   */
  async nearestGitRoots(
    ctx: SandboxUseContext,
    claim: Readonly<ExecutionClaim>,
    dirs: readonly string[],
    signal: AbortSignal,
  ): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const dir of dirs) {
      const root = await this.withKernelRead(
        ctx,
        { claim, purpose: "git_root", dir },
        async (h, p, _info, sig) => {
          for (const candidate of gitRootCandidates(dir))
            if ((await p.stat(h, `${candidate}/.git`, sig)) !== null) return candidate;
          return null;
        },
        signal,
      );
      if (root !== null) found.set(dir, root);
    }
    return found;
  }

  /**
   * A `write_base` kernel read ({@link withKernelRead}) on the instance the device runs now, under
   * a shared lease taken the way {@link ifRunning} takes it: a device with no running instance, or
   * one that changes instance before the
   * lease, throws {@link KernelReadInstanceNotRunning} with nothing made, woken or sent.
   *
   * Unlike a use's `enter`, this path neither applies changed limits (`mustApply`, which needs the
   * exclusive lease and may rebuild the instance) nor refreshes stale cloud evidence
   * (`refreshCloudSupport`, B-15), since either would be lifecycle work a display-only read must
   * not cause. That is acceptable here: the read only stats and reads one file, its scope carries
   * no write roots (an instance boundary's own scope aside) and network `none`, and the boundary
   * is the kernel-side covering-path check at admission and claim, not the instance's applied
   * limits. Stale evidence still picks among the routes `kernelReadRoute` allows (Full access
   * only on an instance boundary), so the read stays one path, read-only, with no network; a
   * provider that no longer accepts the scope refuses it, and the person just gets no base.
   */
  private async withRunningKernelRead<T>(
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
    const p = await this.require(ctx.deviceId, ctx.orgId);
    const row = await this.readRow(ctx);
    if (!this.usable(row, p, null)) throw new KernelReadInstanceNotRunning();
    const result = await this.ifRunningAs(
      ctx.deviceId,
      { createdAt: row.created_at, authority: ctx.authority },
      (_tagged, h, sig, held) =>
        fn(
          h,
          this.kernelReadProvider(held, ctx, p, read, sig),
          { fresh: false, restarted: false, roots: rootsOf(h) },
          sig,
        ),
      signal,
    );
    if (result.kind !== "ran") throw new KernelReadInstanceNotRunning();
    return result.value;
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
    return this.withSandboxUse(ctx, { kind: "operations", invocation, fn }, signal);
  }

  /**
   * Every use of the device's instance ({@link withOperations}, {@link withPreparation},
   * {@link withKernelRead}; there is no raw route): take a lease → make sure the instance runs
   * (file system, create / resume / rebuild, under the exclusive lease) → the route's callback
   * under a shared lease → update `last_used_at` → release.
   * - Waiting longer than `sandbox.lockWaitSeconds` throws `sandbox.busy` (409); `signal` aborts
   *   the wait and the creation / resume.
   * - The fourth argument of `fn` combines `signal` with the lease's: use it for commands, so they
   *   stop when the lease is lost.
   * - The provider passed to `fn` admits and claims every call (an operation or a kernel read)
   *   before it reaches the provider; a preparation gets only the staging methods.
   * - When `SandboxGoneError` is raised outside a dispatched operation (staging, context
   *   evidence), the instance is rebuilt on the kept files (or the one another holder rebuilt is
   *   taken) and the route runs once more with `restarted: true`; a second `gone` is thrown. A
   *   gone after a durable dispatch stays unknown: the instance is rebuilt, the call is not
   *   retried. Other errors are thrown as they are.
   * - Lost files throw `device.files_lost` (409), also when `fn` throws
   *   `FileSystemGoneError` (the files are then recorded lost, ruling R24).
   * - When `ctx.holderConversationId` last used another instance (another holder rebuilt it
   *   meanwhile), `info.restarted` is true, so it learns its processes are gone (final review m5).
   */
  private async withSandboxUse<T>(
    ctx: SandboxUseContext,
    route: UseRoute<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const p = await this.require(ctx.deviceId, ctx.orgId);
    const env = ctx.deviceId;
    const holder = ctx.holderConversationId;
    // decides the shared fast path only (read again before each shared lease is used): the
    // exclusive path reads it again under the lease
    const want = () => this.wantedLimits(ctx);
    const seen = (x: Entered) =>
      ctx.silent ? this.deferNotice(env, holder, x) : this.seenBy(env, holder, x);
    let e = await seen(await this.enter(ctx, p, signal, null, want));
    let left = false;
    try {
      try {
        return await this.runAs(e, ctx, p, route, signal);
      } catch (err) {
        if (isFileSystemGoneError(err)) throw await this.filesGone(env, p, e);
        if (isNetworkRepublishRequired(err) || consumedRefusals.has(err as NetworkNotSentError)) {
          // A shared call found the device's network not as published (#2312 C4b): one exclusive
          // upgrade republishes it, then a read retries once (a second refusal is thrown on) and
          // a consumed call answers that nothing ran, the network already restored for its next
          // try. Never a loop.
          const held: Instance = { handle: e.handle, createdAt: e.createdAt };
          await this.leave(env, e);
          left = true;
          const restored = await this.republishNetwork(ctx, p, held, signal);
          // the consumed call's recorded text, whatever the outcome (logged and counted above)
          if (consumedRefusals.has(err as NetworkNotSentError)) throw err;
          if (!restored) throw networkNotRestored();
          e = await seen(await this.enter(ctx, p, signal, null, want));
          left = false;
          return await this.runAs(e, ctx, p, route, signal);
        }
        const notSentGone = goneBeforeSent(err);
        if (
          notSentGone ||
          (isSandboxOperationOutcomeUnknownError(err) &&
            (isSandboxGoneError((err as { cause?: unknown }).cause) ||
              goneBeforeSent((err as { cause?: unknown }).cause)))
        ) {
          // gone after a durable dispatch: the outcome stays unknown and the call is never retried
          // under a new identity. Gone before the request was sent (#643): the operation is
          // recorded as not sent, and the call answers that nothing ran. Either way the gone
          // instance is rebuilt on the kept files now, so the holder's next call (a retry
          // included) runs on it and is told of the restart (its seen record still names the
          // gone instance)
          this.log.info(
            notSentGone
              ? "sandbox instance is gone before an operation was sent; recreating"
              : "sandbox instance is gone after a dispatched operation; recreating",
            { deviceId: env },
          );
          const gone: Instance = { handle: e.handle, createdAt: e.createdAt };
          await this.leave(env, e);
          left = true;
          try {
            const rebuilt = await this.enter(ctx, p, signal, gone, want);
            await this.leave(env, rebuilt);
          } catch (rebuildErr) {
            this.log.warn("cannot recreate the gone sandbox instance; the next use will", {
              deviceId: env,
              err: rebuildErr,
            });
          }
          throw err;
        }
        if (!isSandboxGoneError(err)) throw err;
        this.log.info("sandbox instance is gone during use; recreating", { deviceId: env });
        const gone: Instance = { handle: e.handle, createdAt: e.createdAt };
        const prev = e;
        await this.leave(env, prev);
        e = await seen(await this.enter(ctx, p, signal, gone, want));
        // a reset seen on the first try still has to be told (it covers the restart)
        const info: EnteredInfo = prev.info.filesReset
          ? { fresh: true, restarted: false, filesReset: true }
          : { fresh: true, restarted: true };
        try {
          return await this.runAs({ ...e, info }, ctx, p, route, signal);
        } catch (err2) {
          if (isFileSystemGoneError(err2)) throw await this.filesGone(env, p, e);
          throw err2;
        }
      }
    } finally {
      if (!left) await this.leave(env, e);
    }
  }

  /**
   * The one republication answering a {@link NetworkRepublishRequiredError} (#2312 C4b; amendment
   * A): under the device's exclusive lease, the held instance's confirmed publication is
   * published again through a rules-bearing stat at its own fence, as {@link applyLimits}
   * publishes (the transport republishes only for an exclusive call). Nothing in the row
   * changes: the publication stays the one the kernel confirmed. False when it could not be
   * restored (the instance changed, its publication is not confirmed, the lease wait or the
   * provider failed); the device then has no egress path until a later publication. Logged,
   * never retried.
   */
  private async republishNetwork(
    ctx: SandboxUseContext,
    found: DeviceProviderEntry,
    held: Instance,
    signal: AbortSignal,
  ): Promise<boolean> {
    const env = ctx.deviceId;
    try {
      const lease = await this.leases.acquireExclusive(
        env,
        signal,
        this.config.get().sandbox.lockWaitSeconds * 1000,
        { intent: true },
      );
      try {
        const row = await this.readRow(ctx);
        const publication = row && confirmedPublication(row);
        if (!this.usable(row, found, null) || !isInstance(row, held) || publication === undefined)
          return false;
        // the kernel's own network work, under this exclusive lease
        const p = this.bindProvider(found, { deviceId: env, lease, authority: WORKER_AUTHORITY });
        const handle = forDispatch(row.handle, publication);
        const network = await this.verifiedNetwork(ctx.orgId, env, handle);
        // abort-any(rare): once per refused network publication
        const sig = AbortSignal.any([signal, lease.signal]);
        await p.impl.stat(
          handle,
          {
            path: rootsOf(handle).workspace,
            rules: baselineRules(p.impl.declarations, network),
          },
          sig,
        );
        if (!(await lease.renew())) throw new SandboxLockLostError(env);
        this.log.info("republished the device's network after a refused shared call", {
          deviceId: env,
        });
        recordNetworkRepublish("restored");
        return true;
      } finally {
        await lease.release();
      }
    } catch (err) {
      this.log.warn("cannot republish the device's network; it has no egress until then", {
        deviceId: env,
        err,
      });
      recordNetworkRepublish("failed");
      return false;
    }
  }

  /**
   * The limits a device's instance must run with for this use (auto mode spec §4.2), read fresh,
   * the same for every provider. A scheduled run has no separate mode grant: the effective policy
   * applies to it as to any use.
   */
  private async wantedLimits(ctx: SandboxUseContext): Promise<DeviceLimits> {
    return await this.deviceLimits(ctx);
  }

  /**
   * Ruling R24: an operation on the held instance `e` found its file system gone. Records
   * `fs_status = 'lost'` while the row still records that instance on its file system (the
   * instance handle stays, so a reset still destroys it), moving the fence on, and returns
   * `device.files_lost` to throw. Uses then fail until the files are reset (a connected
   * machine: until a new login, which resets the row). A failed write only logs.
   */
  private async filesGone(env: string, p: DeviceProviderEntry, e: Entered): Promise<ApiError> {
    this.log.warn("device file system is gone at the provider; its files are lost", {
      deviceId: env,
      provider: p.plugin,
    });
    try {
      await this.markFilesLost(env, e.createdAt);
    } catch (err) {
      this.log.warn("cannot record lost device files", { deviceId: env, err });
    }
    return deviceFilesLost();
  }

  /**
   * A silent use ({@link SandboxUseContext.silent}) of `holder`: the seen record is left alone, so
   * the holder's next ordinary use compares against the instance it last saw itself (and learns
   * of a restart or a files reset since); a creation or rebuild this use caused is kept
   * (`capk:sandbox-notice:<env>:<holder>`, merged with an earlier one for the same instance, same
   * TTL as the seen record) for {@link seenBy} to tell. Best effort: a Redis error only logs.
   */
  private async deferNotice(deviceId: string, holder: string, e: Entered): Promise<Entered> {
    if (!e.info.fresh && !e.info.restarted && e.info.filesReset !== true) return e;
    try {
      const ttl = (this.config.get().sandbox.limits.destroyAfterInactiveDays + 1) * 86_400;
      const seen = `${e.createdAt}:${e.fsResets}`;
      const key = noticeKey(deviceId, holder);
      const mine: DeferredNotice = {
        seen,
        fresh: e.info.fresh,
        restarted: e.info.restarted,
        filesReset: e.info.filesReset === true,
      };
      // swapped in, then merged with an earlier silent use's notice for the same instance
      const prev = parseDeferred(await this.redis.set(key, JSON.stringify(mine), "EX", ttl, "GET"));
      if (prev !== null && prev.seen === seen) {
        const merged: DeferredNotice = {
          seen,
          fresh: mine.fresh || prev.fresh,
          restarted: mine.restarted || prev.restarted,
          filesReset: mine.filesReset || prev.filesReset,
        };
        await this.redis.set(key, JSON.stringify(merged), "EX", ttl);
      }
    } catch (err) {
      this.log.warn("cannot keep the sandbox notice of a silent use", { deviceId, holder, err });
    }
    return e;
  }

  /**
   * Records that `holder` uses the instance of `e` (`capk:sandbox-seen:<env>:<holder>` =
   * `<created_at>:<fs_resets>`, with a TTL of the inactivity destruction plus a day). When the
   * holder last used another instance under the same reset count `e` is marked restarted (files
   * kept); under another count it is marked `filesReset` instead. The count, not the provider's
   * file system id, tells them apart: a provider may give the new file system the old id
   * (sandbox-docker's volumes are named after the device). Best effort: a Redis error only
   * logs.
   */
  private async seenBy(deviceId: string, holder: string, entered: Entered): Promise<Entered> {
    let e = entered;
    try {
      const ttl = (this.config.get().sandbox.limits.destroyAfterInactiveDays + 1) * 86_400;
      const seen = `${e.createdAt}:${e.fsResets}`;
      // what a silent use of this holder caused on this same instance is told now
      const deferred = parseDeferred(await this.redis.getdel(noticeKey(deviceId, holder)));
      if (deferred !== null && deferred.seen === seen) {
        e = {
          ...e,
          info:
            e.info.filesReset === true || deferred.filesReset
              ? { fresh: e.info.fresh || deferred.fresh, restarted: false, filesReset: true }
              : {
                  fresh: e.info.fresh || deferred.fresh,
                  restarted: e.info.restarted || deferred.restarted,
                },
        };
      }
      const prev = await this.redis.set(
        `capk:sandbox-seen:${deviceId}:${holder}`,
        seen,
        "EX",
        ttl,
        "GET",
      );
      if (prev !== null && prev !== seen) {
        // `<createdAt>:<fsResets>`: another reset count means the files were reset since; another
        // instance under the same count is a restart on kept files
        const sameFiles = prev.slice(prev.indexOf(":") + 1) === String(e.fsResets);
        if (!sameFiles) {
          return { ...e, info: { fresh: e.info.fresh, restarted: false, filesReset: true } };
        }
        if (!e.info.restarted) return { ...e, info: { fresh: e.info.fresh, restarted: true } };
      }
    } catch (err) {
      this.log.warn("cannot record the sandbox instance a holder uses", {
        deviceId,
        holder,
        err,
      });
    }
    return e;
  }

  /** Runs the route as the holder `e`, under its lease's signal. */
  private async runAs<T>(
    e: Entered,
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    route: UseRoute<T>,
    signal: AbortSignal,
  ): Promise<T> {
    // every provider call of the route acts for the use's actor under this holder's lease
    p = this.bindProvider(p, {
      deviceId: ctx.deviceId,
      lease: e.lease,
      authority: ctx.authority,
    });
    // abort-any(short): roots are the caller's signal and a per-hold lease signal
    const sig = AbortSignal.any([signal, e.lease.signal]);
    if (route.kind === "preparation")
      return route.run(e.handle, p.impl, { ...e.info, roots: rootsOf(e.handle) }, sig);
    if (route.kind === "services")
      return route.fn(e.handle, serviceMethodsOf(p.impl), sig, async (start) => {
        if (!(await e.lease.renew())) throw new SandboxLockLostError(ctx.deviceId);
        // Lease-fenced start receipt survives run takeover. Only a matching reviewed launch can settle.
        await runOutsideTransaction(() => this.recordServiceStarted(ctx, e, start));
      });
    const env = ctx.deviceId;
    if (route.kind === "kernelRead")
      return route.fn(
        e.handle,
        this.kernelReadProvider(e, ctx, p, route.read, sig),
        { ...e.info, roots: rootsOf(e.handle) },
        sig,
      );
    const { invocation, fn } = route;
    let ordinal = 0;

    const impl = createHeldOperations(
      p.impl,
      e.handle,
      sig,
      async (method, input, invoke, sig, present) => {
        // Only durable effects consume a replay slot. Read branches can vary on a retry.
        const identity = { ...invocation, ordinal };
        if (method === "exec" || method === "backgroundStart" || method === "writeFile") ordinal++;
        sig.throwIfAborted();
        await this.register(env, e.lease.token);
        if (method !== "exec" && method !== "backgroundStart" && method !== "writeFile") {
          // Claim-fenced by the locked invocation and execution check in readRules.
          const rules = await runOutsideTransaction(() =>
            this.operationIntents.readRules(
              ctx,
              identity,
              method,
              sig,
              this.verifyPublication(ctx, e.handle, p.impl),
            ),
          );
          return invoke({ actor: ctx.actor, rules, tag: "" }, sig);
        }
        if (this.relay && servesDialIn(p)) await this.relay.connection(env);
        // Claim-fenced by begin's execution check before admitting the intent.
        const { row, fresh, authoritySource } = await runOutsideTransaction(() =>
          this.operationIntents.begin(
            ctx,
            identity,
            {
              provider: p.plugin,
              providerVersion: p.version,
              verifyPublication: this.verifyPublication(ctx, e.handle, p.impl),
              generation: String(e.createdAt),
              handle: e.handle,
            },
            method,
            input,
            e.lease.token,
            sig,
          ),
        );
        if (!fresh) {
          if (row.state === "background-running" && row.execution_ref)
            return row.execution_ref as Awaited<ReturnType<typeof invoke>>;
          return (await this.operationIntents.result(row)) as Awaited<ReturnType<typeof invoke>>;
        }
        let result: Awaited<ReturnType<typeof invoke>>;
        try {
          if (authoritySource)
            // Claim-fenced by the locked execution check immediately before dispatch.
            await runOutsideTransaction(() =>
              this.operationIntents.checkCommandDispatch(ctx, identity, row, authoritySource, sig),
            );
          if (Date.now() >= row.deadline.getTime())
            throw new SandboxScopeDeniedError(
              "The operation admission deadline elapsed before dispatch",
            );
          result = await invoke(
            {
              actor: ctx.actor,
              rules: row.rules,
              tag: row.tag,
              ...(authoritySource && { authoritySource }),
            },
            sig,
          );
          sig.throwIfAborted();
        } catch (error) {
          // A network refusal consumed this identity: it records and answers one neutral text,
          // whatever the republication that follows does (#2312 C4b, amendment A).
          if (isNetworkRepublishRequired(error)) {
            const consumed = networkConsumed();
            await runOutsideTransaction(() =>
              this.operationIntents.settle(row, {
                $failure: { kind: "not_sent", message: consumed.message },
              }),
            );
            consumedRefusals.add(consumed);
            throw consumed;
          }
          if (
            isSandboxScopeDeniedError(error) ||
            (error instanceof ToolError && error.kind !== "unavailable")
          ) {
            const failure = isSandboxScopeDeniedError(error)
              ? { kind: failureKindOf(error), message: error.message }
              : { kind: "failed", message: error.message, toolKind: error.kind };
            // Lease-fenced receipt preserves the exact admitted operation's failure after takeover.
            await runOutsideTransaction(() =>
              this.operationIntents.settle(row, { $failure: failure }),
            );
            throw error;
          }
          // Lease-fenced receipt marks only the exact outstanding operation uncertain.
          await runOutsideTransaction(() =>
            sig.aborted ? this.operationIntents.abandon(row) : this.operationIntents.unknown(row),
          );
          if (isFileSystemGoneError(error)) throw error;
          throw new SandboxOperationOutcomeUnknownError(
            "The device operation's outcome is unknown. Do not repeat it.",
            { cause: error },
          );
        }
        try {
          if (method === "backgroundStart") {
            const start = result as { startedAt: string };
            // Lease-fenced receipt records the admitted background start even after takeover.
            await runOutsideTransaction(() =>
              this.operationIntents.acknowledgeBackground(row, start.startedAt),
            );
          } else {
            const presentation = present ? await present(result as ExecResult) : undefined;
            // Lease-fenced receipt settles only the exact admitted operation after takeover.
            await runOutsideTransaction(() =>
              this.operationIntents.settle(row, result, presentation),
            );
          }
        } catch (error) {
          // Lease-fenced recovery marks only the exact unresolved intent unknown.
          await runOutsideTransaction(() => this.operationIntents.unknown(row));
          throw new SandboxOperationOutcomeUnknownError(
            "The operation returned but its result could not be recorded.",
            { cause: error },
          );
        }
        return result;
      },
    );
    const contextEvidence = invocation.contextEvidence
      ? await this.heldContextEvidence(ctx, p, e)
      : undefined;
    const info: SandboxUseInfo = {
      ...e.info,
      roots: rootsOf(e.handle),
      ...(contextEvidence && { contextEvidence }),
    };
    if (invocation.beforeUser)
      await invocation.beforeUser(
        {
          prepare: (purpose, roots, stage) =>
            this.prepareFor(ctx, e.handle, p.impl, info, purpose, roots, stage, sig),
        },
        info,
        sig,
      );
    return fn(e.handle, impl, info, sig);
  }

  /**
   * The held provider of a kernel read ({@link withKernelRead}): every call admitted and claimed
   * as its own kernel read, then dispatched inline under the held lease, as an owner browse's
   * call is ({@link withBrowse}). Exec, writes and scans are refused before any admission.
   */
  private kernelReadProvider(
    e: Entered,
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    read: KernelReadInvocation,
    sig: AbortSignal,
  ): HeldProvider {
    const env = ctx.deviceId;
    return createHeldOperations(p.impl, e.handle, sig, async (method, input, invoke) => {
      const path = (input as { path?: unknown }).path;
      if (!isKernelReadMethod(method) || typeof path !== "string")
        throw new SandboxScopeDeniedError("A kernel read only stats, reads and lists files");
      const given = input as { path: string };
      sig.throwIfAborted();
      await this.register(env, e.lease.token);
      let rules: OperationRules;
      try {
        // Claim-fenced by assertKernelReadRun in the read transaction.
        rules = await runOutsideTransaction(() =>
          this.operationIntents.kernelRead(
            ctx,
            read,
            method,
            given.path,
            sig,
            this.verifyPublication(ctx, e.handle, p.impl),
          ),
        );
      } catch (error) {
        if (sig.aborted || error instanceof KernelReadUnsupported) throw error;
        throw new KernelReadNotAdmitted(error);
      }
      return invoke({ actor: ctx.actor, rules, tag: "" }, sig);
    });
  }

  /**
   * The held evidence of a managed entry (B3), read once under the shared lease the holder already
   * has: the entered provider, the held handle's id and its generation (the row's `created_at`
   * milliseconds), the installed binding of exactly that generation and provider, the handle's
   * roots and the base working root admission resolves. Undefined without an installed binding or
   * with a project binding that no longer matches: the managed writer then refuses the call. The
   * writer validates every field again under the authority locks.
   */
  private async heldContextEvidence(
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    e: Entered,
  ): Promise<HeldDeviceContextEvidence | undefined> {
    try {
      return await this.readHeldContextEvidence(ctx, p, e);
    } catch (error) {
      // a storage failure reading the evidence fails the managed call as unrecorded, before any
      // callback, never as a provider error
      if (isStorageError(error)) throw new ManagedDeviceContextFailed("unavailable");
      throw error;
    }
  }

  private async readHeldContextEvidence(
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    e: Entered,
  ): Promise<HeldDeviceContextEvidence | undefined> {
    const instanceGeneration = String(e.createdAt);
    // the instance is named by its installed environment as the managed writer reads it under the
    // authority locks (B-15), the same for every provider: current evidence, nothing unapplied,
    // nothing wider than desired; otherwise the device is unavailable for managed work, not a
    // stale retry
    const applied = await this.facts.readHeldEnvironment({
      orgId: ctx.orgId,
      deviceId: ctx.deviceId,
    });
    if (
      applied === null ||
      applied.provider !== p.plugin ||
      applied.instanceGeneration !== instanceGeneration
    )
      return undefined;
    let workingRoot: string;
    try {
      workingRoot = await this.authority.workingRootFor({
        orgId: ctx.orgId,
        deviceId: ctx.deviceId,
        conversationId: ctx.holderConversationId,
      });
    } catch (error) {
      if (error instanceof ApiError) return undefined;
      throw error;
    }
    const roots = rootsOf(e.handle);
    return {
      deviceId: ctx.deviceId,
      provider: p.plugin,
      instanceId: e.handle.id,
      instanceGeneration,
      revision: applied.revision,
      roots: { workspace: roots.workspace, skills: roots.skills, tmp: roots.tmp },
      workingRoot,
    };
  }

  /**
   * Becomes a holder: loops until it has a shared lease on a running instance, or `sandbox.busy`.
   * An instance recorded `running` (with the device's provider, not the `gone` instance) is used
   * under a shared lease; otherwise the exclusive lease (with intent) makes it run and is
   * downgraded. One token serves both, so the waiter passes its own intent. `wantNow` reads the
   * limits this use wants ({@link wantedLimits}), again after each wait, so a mode narrowed
   * during the wait is never used with the old, wider limits.
   */
  private async enter(
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    signal: AbortSignal,
    gone: Instance | null,
    wantNow: () => Promise<DeviceLimits>,
  ): Promise<Entered> {
    const env = ctx.deviceId;
    const waitStart = Date.now();
    const deadline = waitStart + this.config.get().sandbox.lockWaitSeconds * 1000;
    const token = randomUUID();
    let intent = false;
    let want = await wantNow();
    try {
      for (let waited = false; ; waited = true) {
        if (signal.aborted) throw abortReason(signal);
        if (waited) want = await wantNow();
        const row = await this.readRow(ctx);
        // an instance whose mode or network must change goes through the exclusive lease
        const ready = (r: Row | undefined): r is Row & { handle: SandboxHandle } =>
          this.usable(r, p, gone) && !unsupportedNetwork(p, want) && !mustApply(r, want);
        if (ready(row) && !(await this.mustRetire(row, p))) {
          const lease = await this.leases.tryShared(env, this.cap, token);
          if (lease) {
            if (intent) await this.clearIntent(env, token);
            intent = false;
            // Read again under the lease. Even a successful first attempt can race a narrowing.
            try {
              want = await wantNow();
            } catch (err) {
              await lease.release();
              throw err;
            }
            const e = await this.asShared(ctx, p, lease, ready, signal);
            if (e) {
              return e;
            }
          }
        } else {
          const lease = await this.leases.tryExclusive(env, { token, intent: true });
          intent = lease === null;
          if (lease) return await this.asExclusive(ctx, p, lease, gone, signal);
        }
        if (Date.now() + this.pollMs > deadline) {
          this.log.info("sandbox lease wait gave up: the device stayed busy", {
            deviceId: env,
            waitedMs: Date.now() - waitStart,
          });
          throw sandboxBusy();
        }
        try {
          await sleep(this.pollMs + Math.floor(Math.random() * this.pollMs), signal);
        } catch (err) {
          if (signal.aborted)
            this.log.info("sandbox lease wait aborted", {
              deviceId: env,
              waitedMs: Date.now() - waitStart,
            });
          throw err;
        }
      }
    } catch (err) {
      if (intent) await this.clearIntent(env, token);
      throw err;
    }
  }

  private async clearIntent(env: string, token: string): Promise<void> {
    await this.leases
      .clearIntent(env, token)
      .catch((err: unknown) =>
        this.log.warn("cannot clear sandbox intent", { deviceId: env, err }),
      );
  }

  private async readRow(ctx: { orgId: string; deviceId: string }): Promise<Row | undefined> {
    // org-filter: reads org_id and throws foreign below: a filter would turn another org's device
    // into a missing one
    const row = await this.db
      .selectFrom("device_instances")
      .selectAll()
      .where("device_id", "=", ctx.deviceId)
      .executeTakeFirst();
    if (row && row.org_id !== ctx.orgId) throw this.foreign(ctx);
    return row;
  }

  /** The instance row belongs to another org: reported as not found, so ids cannot be probed. */
  private foreign(_ctx: { orgId: string; deviceId: string }): ApiError {
    return deviceNotFound();
  }

  /**
   * Recorded running with the device's provider on files not lost (lost ones go through the
   * exclusive path, which refuses them), and not the instance found gone.
   */
  private usable(
    row: Row | undefined,
    p: DeviceProviderEntry,
    gone: Instance | null,
  ): row is Row & { handle: SandboxHandle } {
    return (
      row !== undefined &&
      row.status === "running" &&
      row.fs_status !== "lost" &&
      row.provider === p.plugin &&
      row.handle !== null &&
      !isInstance(row, gone)
    );
  }

  /**
   * Under a just-taken shared lease: confirms the row is still `accept`ed (else releases and
   * returns null), records the holder and revokes crashed holders' operations exactly.
   */
  private async asShared(
    ctx: { orgId: string; deviceId: string },
    p: DeviceProviderEntry,
    lease: SandboxLease,
    accept: (row: Row | undefined) => row is Row & { handle: SandboxHandle },
    signal: AbortSignal,
  ): Promise<Entered | null> {
    const env = ctx.deviceId;
    try {
      const row = await this.readRow(ctx);
      if (!accept(row) || (await this.mustRetire(row, p))) {
        await lease.release();
        return null;
      }
      // Bump the fence as every acquisition did before phase C: an exclusive holder whose lease
      // expired unnoticed (a stalled sweep) then fails its next write instead of suspending or
      // destroying the instance under this holder. Retry on a race instead of attaching
      // the winning generation to an old snapshot.
      // Lease-fenced admission compares the generation read under this shared lease.
      const committed = await runOutsideTransaction(() =>
        this.claimSharedGeneration(env, ctx.orgId, row.generation),
      );
      if (!committed) {
        await lease.release();
        return null;
      }
      const publication = confirmedPublication(row);
      const handle =
        publication !== undefined ? forDispatch(row.handle, publication) : bareHandle(row.handle);
      await this.register(env, lease.token);
      // other holders (any conversation of the device) may be running: only the dead holders'
      // own operations are revoked, exactly
      await this.takeOver(env, this.incarnationOf(row), handle, p, signal, lease);
      return {
        lease,
        generation: committed.generation,
        handle,
        createdAt: row.created_at.getTime(),
        fsResets: row.fs_resets,
        info: { fresh: false, restarted: false },
      };
    } catch (err) {
      await this.unregister(env, lease.token);
      await lease.release();
      throw err;
    }
  }

  /**
   * Under a just-taken exclusive lease: makes the instance run (file system, create / resume /
   * rebuild when the recorded instance is the one found gone), revokes what crashed holders left,
   * then downgrades to a shared lease. A resumed instance's started-or-unknown operations were
   * revoked by `ensure` before its row said running; here the crashed holders' records are owed and
   * forgotten and every owed revoke of the instance is delivered (nothing is `killAll`ed).
   */
  private async asExclusive(
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    lease: SandboxLease,
    gone: Instance | null,
    signal: AbortSignal,
  ): Promise<Entered> {
    const env = ctx.deviceId;
    // making the instance run acts for the use's actor under the exclusive lease
    p = this.bindProvider(p, { deviceId: env, lease, authority: ctx.authority });
    // abort-any(rare): once per sandbox revoke
    const sig = AbortSignal.any([signal, lease.signal]);
    try {
      const s = await this.ensure(ctx, p, lease, sig, gone);
      s.handle = forDispatch(s.handle, s.publication ?? publicationToken(p.plugin, s.fence.gen));
      // the dead holders' records are forgotten only after their revocation is owed (on a fresh
      // instance too: their intents still name them); a resume delivers what `ensure` revoked
      await this.takeOver(
        env,
        { provider: p.plugin, generation: String(s.createdAt) },
        s.handle,
        p,
        signal,
        lease,
        s.resumed === true,
      );
      // a resumed instance: the provider's report is stored again (a new one stored it at its
      // create), still under the exclusive lease and outside any transaction, before the support
      // whose identity names its revision; a failure keeps the stored one and never fails the use
      // Lease-fenced report refresh checks the live device and provider under lock.
      if (s.resumed === true && p.plugin !== "device-e2b")
        await runOutsideTransaction(() =>
          this.reports.refresh(
            p,
            { deviceId: env, orgId: ctx.orgId, handle: s.handle },
            sig,
            lease,
          ),
        );
      const shared = await lease.downgrade();
      await this.register(env, shared.token);
      // Lease-fenced E2B reports check the live device under a shared lease after downgrade.
      if (p.plugin === "device-e2b" && (s.info.fresh || s.resumed))
        await runOutsideTransaction(() =>
          this.reports.refresh(
            p,
            { deviceId: env, orgId: ctx.orgId, handle: s.handle },
            shared.signal,
          ),
        );
      return {
        lease: shared,
        generation: s.fence.gen,
        handle: s.handle,
        createdAt: s.createdAt,
        fsResets: s.fsResets,
        info: s.info,
      };
    } catch (err) {
      await this.unregister(env, lease.token);
      // releases the lease in whatever kind it has now (also after a downgrade)
      await lease.release();
      throw err;
    }
  }

  @Transactional()
  private async recordServiceStarted(
    { orgId, deviceId, actor }: SandboxUseContext,
    e: Entered,
    start: ServiceStart,
  ): Promise<void> {
    // Lock the generation through commit, serializing duplicate receipts for this device.
    const current = await this.db
      .selectFrom("device_instances")
      .select("device_id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("status", "=", "running")
      .where("generation", "=", e.generation)
      .where(sql<Date>`date_trunc('milliseconds', created_at)`, "=", new Date(e.createdAt))
      .forUpdate()
      .executeTakeFirst();
    if (!current || e.lease.signal.aborted) throw new SandboxLockLostError(deviceId, "generation");
    const intent = await this.db
      .selectFrom("audit_events")
      .select(["actor_account_id", "detail"])
      .where("org_id", "=", orgId)
      .where("target", "=", deviceId)
      .where("action", "=", "device.service_launch_authorized")
      .where("id", "=", start.intentId)
      .where("actor_account_id", "=", actor.accountId)
      .where(sql<string>`detail->>'decision'`, "=", "allow")
      .where(sql<string>`detail->>'serviceId'`, "=", start.serviceId)
      .where(sql<string>`detail->>'filesDigest'`, "=", start.filesDigest)
      .forShare()
      .executeTakeFirstOrThrow();
    const seen = await this.db
      .selectFrom("audit_events")
      .select("id")
      .where("org_id", "=", orgId)
      .where("target", "=", deviceId)
      .where("action", "=", "device.service_started")
      .where(sql<string>`detail->>'serviceId'`, "=", start.serviceId)
      .where((eb) =>
        eb.or([
          eb(sql<string>`detail->>'intentId'`, "=", start.intentId),
          eb(sql<string>`detail->>'startedAt'`, "=", start.startedAt),
        ]),
      )
      .executeTakeFirst();
    if (seen) return;
    await audit(this.db.db, {
      orgId,
      actorAccountId: intent.actor_account_id,
      action: "device.service_started",
      target: deviceId,
      detail: { ...(intent.detail as Record<string, unknown>), ...start },
    });
    if (e.lease.signal.aborted) throw new SandboxLockLostError(deviceId);
  }

  @Transactional()
  private async touchStream(deviceId: string, orgId: string) {
    return this.db
      .updateTable("device_instances")
      .set({ last_used_at: sql<Date>`GREATEST(last_used_at, now())` })
      .where("device_id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("status", "=", "running")
      .execute();
  }

  @Transactional()
  private async markFilesLost(env: string, createdAt: number) {
    // org-filter: instance selected by the holder under its device lease or the maintenance sweep
    return (
      this.db
        .updateTable("device_instances")
        .set((eb) => ({ fs_status: "lost", generation: eb("generation", "+", 1) }))
        .where("device_id", "=", env)
        .where("fs_status", "=", "ready")
        // `createdAt` is the row's value read back in milliseconds
        .where(sql<Date>`date_trunc('milliseconds', created_at)`, "=", new Date(createdAt))
        .execute()
    );
  }

  @Transactional()
  private async claimSharedGeneration(env: string, orgId: string, generation: number) {
    return this.db
      .updateTable("device_instances")
      .set((eb) => ({ generation: eb("generation", "+", 1) }))
      .where("device_id", "=", env)
      .where("org_id", "=", orgId)
      .where("generation", "=", generation)
      .returning("generation")
      .executeTakeFirst();
  }

  @Transactional()
  private async touchInstance(env: string) {
    // org-filter: instance selected by the holder under its device lease or the maintenance sweep
    return this.db
      .updateTable("device_instances")
      .set({ last_used_at: sql<Date>`GREATEST(last_used_at, now())` })
      .where("device_id", "=", env)
      .where("status", "=", "running")
      .execute();
  }

  @Transactional()
  private async markSweepFailure(deviceId: string) {
    // org-filter: instance selected by the holder under its device lease or the maintenance sweep
    return this.db
      .updateTable("device_instances")
      .set({ sweep_failed_at: sql<Date>`now()` })
      .where("device_id", "=", deviceId)
      .execute();
  }

  @Transactional()
  private async applyGeneration(id: string, generation: number, set: Patch) {
    // org-filter: instance selected by the holder under its device lease or the maintenance sweep
    return this.db
      .updateTable("device_instances")
      .set({ ...set, generation: generation + 1 })
      .where("device_id", "=", id)
      .where("generation", "=", generation)
      .returning("created_at")
      .executeTakeFirst();
  }

  @Transactional()
  private async reserveInstance(id: string, orgId: string, provider: string) {
    return this.db
      .insertInto("device_instances")
      .columns(["device_id", "org_id", "provider", "status"])
      .expression((eb) =>
        eb
          .selectFrom("devices")
          .select((e) => [
            "devices.id",
            "devices.org_id",
            e.val(provider).as("provider"),
            e.val("creating").as("status"),
          ])
          .where("devices.id", "=", id)
          .where("devices.org_id", "=", orgId)
          .where("devices.deleted_at", "is", null),
      )
      .onConflict((oc) => oc.column("device_id").doNothing())
      .execute();
  }

  @Transactional()
  private async raiseGeneration(id: string, generation: number, current: number) {
    // org-filter: instance selected by the holder under its device lease or the maintenance sweep
    return this.db
      .updateTable("device_instances")
      .set({ generation: current + 1 })
      .where("device_id", "=", id)
      .where("generation", "=", generation)
      .executeTakeFirst();
  }

  /** Ends a holder: unregisters it before releasing its lease, then moves `last_used_at` forward. */
  private async leave(env: string, e: Entered): Promise<void> {
    await this.unregister(env, e.lease.token);
    await e.lease.release();
    await this.touchInstance(env).catch((err: unknown) =>
      this.log.warn("cannot update sandbox last_used_at", { deviceId: env, err }),
    );
  }

  private async register(env: string, token: string): Promise<void> {
    const ttl = this.config.get().sandbox.limits.maxCommandSeconds * 1000 + HOLDER_TTL_MARGIN_MS;
    await this.leases
      .registerHolder(env, token, ttl)
      .catch((err: unknown) =>
        this.log.warn("cannot record sandbox holder", { deviceId: env, err }),
      );
  }

  private async unregister(env: string, token: string): Promise<void> {
    await this.leases
      .unregisterHolder(env, token)
      .catch((err: unknown) =>
        this.log.warn("cannot clear sandbox holder record", { deviceId: env, err }),
      );
  }

  /**
   * The crashed holders' cleanup (permission runtime cutover B-1): their tokens are read without
   * removing them, their revocation is owed durably ({@link oweDeadHolders}), it runs inline
   * (`revokeHolders`), and the owed operation revokes of the instance are delivered by operation id
   * ({@link deliverRevocations}). `delivered`: a resume under the exclusive lease, which delivers
   * the revokes `ensure` owed on the incarnation even with no crashed holder. A failure after the
   * revocation is owed is only warned (the outbox retries it); gone and abort are thrown.
   */
  private async takeOver(
    env: string,
    instance: RevokedIncarnation,
    handle: SandboxHandle,
    p: DeviceProviderEntry,
    signal: AbortSignal,
    lease: SandboxLease,
    delivered = false,
  ): Promise<void> {
    const dead = await this.oweDeadHolders(env);
    if (dead.length === 0 && !delivered) return;
    // abort-any(rare): once per sandbox revoke
    const sig = AbortSignal.any([signal, lease.signal]);
    if (dead.length > 0) {
      try {
        // Lease-fenced cleanup targets only outstanding operations of dead holder tokens.
        await runOutsideTransaction(() => this.operationIntents.revokeHolders(env, dead));
        this.log.info(
          "sandbox taken over from a holder that did not finish; its operations revoked",
          {
            deviceId: env,
          },
        );
      } catch (err) {
        if (sig.aborted) throw err;
        this.log.warn("cannot revoke a crashed sandbox holder's operations now; a worker retries", {
          deviceId: env,
          err,
        });
      }
    }
    await this.deliverRevocations(env, instance, handle, p, sig);
  }

  /**
   * Crashed holders' tokens whose revocation is now owed durably: read without removing them, an
   * outbox row per token committed ({@link SandboxOperationIntents.oweHolderRevocations}), then
   * their records forgotten. A Redis or database error leaves the records for the next acquirer
   * and counts as none.
   */
  private async oweDeadHolders(env: string): Promise<string[]> {
    let dead: string[];
    try {
      dead = await this.leases.deadHolders(env);
    } catch (err) {
      this.log.warn("cannot read sandbox holder records", { deviceId: env, err });
      return [];
    }
    if (dead.length === 0) return [];
    try {
      // Lease-fenced recovery owes revocation by device and dead token before forgetting it.
      await runOutsideTransaction(() => this.operationIntents.oweHolderRevocations(env, dead));
    } catch (err) {
      this.log.warn("cannot owe a crashed sandbox holder's revocation; the next acquirer will", {
        deviceId: env,
        err,
      });
      return [];
    }
    await this.leases
      .forgetHolders(env, dead)
      .catch((err: unknown) =>
        this.log.warn("cannot clear crashed sandbox holder records", { deviceId: env, err }),
      );
    return dead;
  }

  /**
   * The exact cleanup of an incarnation nobody else holds (exclusive lease), in place of a broad
   * `killAll`: revokes its started-or-unknown operations
   * ({@link SandboxOperationIntents.revokeIncarnation}) and delivers the owed revokes. Thrown when
   * the revocation cannot be recorded (`strict`), else only warned: the caller's row still says
   * suspended, so the next resume revokes again.
   */
  private async revokeIncarnation(
    env: string,
    instance: RevokedIncarnation,
    handle: SandboxHandle,
    p: DeviceProviderEntry,
    signal: AbortSignal,
    strict: boolean,
  ): Promise<void> {
    try {
      // Lease-fenced retirement matches the exact provider incarnation under exclusive use.
      await runOutsideTransaction(() => this.operationIntents.revokeIncarnation(env, instance));
    } catch (err) {
      if (strict || signal.aborted) throw err;
      this.log.warn("cannot revoke the sandbox instance's leftover operations", {
        deviceId: env,
        err,
      });
      return;
    }
    await this.deliverRevocations(env, instance, handle, p, signal);
  }

  /** Inline delivery only accelerates durable jobs. The worker settles background tasks. */
  private async deliverRevocations(
    env: string,
    instance: RevokedIncarnation,
    handle: SandboxHandle,
    p: DeviceProviderEntry,
    signal: AbortSignal,
  ): Promise<void> {
    const owed = await this.operationIntents.owedRevocations(env, instance, INLINE_REVOKE_LIMIT);
    for (const row of owed) {
      try {
        if (row.legacy || row.instance_id !== handle.id || p.plugin !== row.provider) continue;
        const original = await this.operationIntents.originalHandle(row);
        // abort-any(rare): once per owed command stop
        await killTag(
          p.impl,
          original,
          row.tag,
          AbortSignal.any([signal, AbortSignal.timeout(MAINTENANCE_CALL_TIMEOUT_MS)]),
        );
        await this.operationIntents.verifyReply(row);
        if (row.method === "exec")
          // Lease-fenced stop proof acknowledges only the matching pending revocation.
          await runOutsideTransaction(() =>
            this.operationIntents.acknowledgeRevocation(row, "stopped"),
          );
      } catch (err) {
        if (signal.aborted || isSandboxGoneError(err)) throw err;
        this.log.warn("The command stop remains owed", {
          deviceId: env,
          operationId: row.operation_id,
          err,
        });
      }
    }
  }

  /** The {@link RevokedIncarnation} of an instance row. */
  private incarnationOf(row: Row): RevokedIncarnation {
    return { provider: row.provider ?? "", generation: String(row.created_at.getTime()) };
  }

  /** Private-host revocation requires every issued tag to be durably stopped. */
  async killTags(
    orgId: string,
    deviceId: string,
    tags: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    let incomplete = false;
    for (const tag of new Set(tags)) {
      signal.throwIfAborted();
      try {
        const row = await this.operationIntents.byTag(orgId, deviceId, tag);
        if (row.revoke_acknowledged || row.owner_acknowledged_uncertain) continue;
        const entry = this.providers.forDevice(row.provider);
        if (!entry || entry.plugin !== row.provider || row.legacy)
          throw new Error("The original provider is unavailable");
        await killTag(entry.impl, await this.operationIntents.originalHandle(row), row.tag, signal);
        await this.operationIntents.verifyReply(row);
        if (row.method === "exec")
          // Lease-fenced stop proof survives takeover for the exact revoked operation.
          await runOutsideTransaction(() =>
            this.operationIntents.acknowledgeRevocation(row, "stopped"),
          );
      } catch {
        incomplete = true;
      }
    }
    if (incomplete)
      throw new SandboxOperationOutcomeUnknownError("One or more command stops remain unconfirmed");
  }

  /**
   * The owed revocation job of one crashed holder (`sandbox-holder-revoke`): revokes its intents
   * still admitted, dispatching or started-or-unknown and owes each its exact revoke job.
   */
  async revokeDeadHolder(deviceId: string, token: string, orgId: string): Promise<void> {
    await this.operationIntents.revokeHolders(deviceId, [token], orgId);
  }

  /**
   * Suspends running instances idle longer than `suspendAfterIdleMinutes` or running continuously
   * longer than `maxRunningMinutes`. Skips a device with any holder, and one with an open stream
   * hold ({@link holdForStream}) unless it is past `maxRunningMinutes`; one past
   * `maxRunningMinutes` gets the intent for one poll window (about a second) first. Returns how
   * many it suspended. Called every minute by the `sandbox-suspend-idle` cron.
   */
  async suspendIdle(now: Date): Promise<number> {
    let n = 0;
    // each provider over its own rows only; rows of a provider that is not loaded are left as
    // they are
    for (const p of this.providers.all()) n += await this.suspendIdleOf(p, now);
    return n;
  }

  /**
   * The every-minute pass over interrupted creates (with {@link suspendIdle}, under its cron lock):
   * a `creating` row without a handle on a ready file system, older than
   * {@link INTERRUPTED_CREATE_AFTER_MS} in database time, may name an instance its create built but never recorded; it is destroyed by name and the
   * row marked `destroyed` (files kept), as {@link destroyRow} does. One try per row per tick, at
   * most {@link SWEEP_BATCH} rows; a device with any holder (a create still running) is skipped, a
   * failed or outcome-unknown destroy is retried by the next tick, and a name the provider no
   * longer has counts as destroyed. Returns how many it destroyed.
   */
  async destroyInterruptedCreates(): Promise<number> {
    let n = 0;
    for (const p of this.providers.all()) {
      const due = (eb: ExpressionBuilder<KernelDatabase, "device_instances">) =>
        eb.and([
          eb("provider", "=", p.plugin),
          eb("status", "=", "creating"),
          eb("handle", "is", null),
          // as the next create's destroy by name: a file system still being created is the
          // file-system path's
          eb("fs_status", "=", "ready"),
          eb("fs_handle", "is not", null),
          eb(
            "last_used_at",
            "<",
            sql<Date>`now() - make_interval(secs => ${INTERRUPTED_CREATE_AFTER_MS / 1000})`,
          ),
        ]);
      n += await this.sweepRows(p, due, "instance");
    }
    return n;
  }

  /** Whether the device has a live stream hold; a Redis error counts as none (the sweep goes on). */
  private async streamHeld(deviceId: string): Promise<boolean> {
    try {
      return (await this.leases.streamHolds(deviceId)) > 0;
    } catch (err) {
      this.log.warn("cannot read the device's stream holds", { deviceId, err });
      return false;
    }
  }

  /** {@link suspendIdle} for the rows of one provider. */
  private async suspendIdleOf(p: DeviceProviderEntry, now: Date): Promise<number> {
    const due = this.suspendDue(now, p.plugin);
    const runningBefore = new Date(
      now.getTime() - this.config.get().sandbox.limits.maxRunningMinutes * 60_000,
    );
    const rows = await this.candidates(due);
    let n = 0;
    await inPool(rows, SWEEP_CONCURRENCY, async (c) => {
      const overdue = c.running_since !== null && c.running_since < runningBefore;
      // an open viewer exempts the device from idle suspension only, never from the forced one
      if (!overdue && (await this.streamHeld(c.device_id))) return;
      const done = await this.tryLocked(
        c.device_id,
        async (lease, worker) => {
          return asPlatform("deployment-wide suspension sweep", async () => {
            const id = c.device_id;
            // org-filter: deployment-wide suspension sweep (worker) over every org's idle instances,
            // re-read under each device's lease
            const row = await this.db
              .selectFrom("device_instances")
              .selectAll()
              .where("device_id", "=", id)
              .where(due)
              .executeTakeFirst();
            if (!row?.handle) return false;
            const fence = { gen: row.generation };
            await worker(p, row.org_id).impl.suspend(row.handle, opSignal(lease));
            if (!(await lease.renew())) throw new SandboxLockLostError(id);
            await this.fenced(lease, id, fence, {
              status: "suspended",
              suspended_at: sql<Date>`now()`,
              running_since: null,
              sweep_failed_at: null,
            });
            this.log.info("sandbox suspended", { deviceId: id });
            return true;
          });
        },
        overdue,
        // a hold taken since the first look (a viewer that opened meanwhile) refuses the lease:
        // an open viewer exempts the device from idle suspension, never from the forced one
        !overdue,
      );
      if (done) n++;
    });
    return n;
  }

  /**
   * Destruction sweep: an instance unused for longer than `destroyAfterInactiveDays` is destroyed
   * (the instance only; the file system is kept and the next use builds a new instance on it); an
   * device that was deleted, or whose org was deleted, loses its instance and its file system
   * and its row is deleted (as {@link destroyDevice} does). Devices with any holder are
   * skipped. Each provider sweeps its own rows the same way. Returns how many it destroyed.
   * Called hourly by the `sandbox-destroy-inactive` cron.
   */
  async destroyInactive(now: Date): Promise<number> {
    const providers = this.providers.all();
    let n = 0;
    // Gone devices (deleted, or of a deleted org), each provider over its own rows; rows of a
    // provider that is not loaded wait, untouched.
    for (const p of providers) {
      n += await this.sweepRows(p, (eb) => this.deviceGone(eb), "device");
    }
    const due = this.instanceDue(now);
    for (const p of providers) n += await this.sweepRows(p, due, "instance");
    return n;
  }

  /**
   * One destruction sweep over the rows of provider `p` matching `due` (never another provider's
   * row: the row's provider is part of the condition, read again under the lease).
   */
  private async sweepRows(
    p: DeviceProviderEntry,
    due: (eb: ExpressionBuilder<KernelDatabase, "device_instances">) => Expression<SqlBool>,
    mode: "instance" | "device",
  ): Promise<number> {
    const mine = (eb: ExpressionBuilder<KernelDatabase, "device_instances">) =>
      eb.and([eb("provider", "=", p.plugin), due(eb)]);
    let n = 0;
    await inPool(await this.candidates(mine), SWEEP_CONCURRENCY, async ({ device_id: id }) => {
      // an open viewer is device use: the inactivity destruction waits (a deleted device does not)
      if (mode === "instance" && (await this.streamHeld(id))) return;
      const done = await this.tryLocked(id, async (lease, worker) => {
        return asPlatform("deployment-wide destruction sweep", async () => {
          // org-filter: deployment-wide destruction sweep (worker) over every org's due instances,
          // re-read under each device's lease
          const row = await this.db
            .selectFrom("device_instances")
            .selectAll()
            .where("device_id", "=", id)
            .where(mine)
            .executeTakeFirst();
          if (!row) return false;
          await this.destroyRow(row, worker(p, row.org_id), lease, mode, this.direct(p));
          return true;
        });
      });
      if (done) n++;
    });
    return n;
  }

  /**
   * Destroys the device's instance, then its file system, then deletes its instance row
   * (device deletion, offboarding); nothing to do without a row. Waits for the exclusive lease
   * (with intent, so running commands finish and new ones wait) up to 10 minutes. Without the
   * provider of its instance row loaded it throws and the row stays, marked `sweep_failed_at` (the
   * job is retried, and the destruction sweep finishes a deleted device once the provider is
   * back). A provider that is no longer installed on this deployment (no install record, or its
   * catalog item removed; never an in-process `@…` one) will not be back: the instance is
   * abandoned instead ({@link abandonInstance}) and the call returns (#675). The provider only
   * needs to be loaded: a device is deleted while its org has the provider off too.
   */
  // org-filter: deviceId is the payload of the kernel's sandbox-destroy-for job, owed by the
  // transaction that soft-deleted the device in its org; never caller input
  async destroyDevice(deviceId: string): Promise<void> {
    const row = await this.db
      .selectFrom("device_instances")
      .selectAll()
      .where("device_id", "=", deviceId)
      .executeTakeFirst();
    if (!row) return;
    if (row.provider === "device-kubernetes" && (await this.preserveClusterLoss(row))) return;
    const p =
      row.provider !== null
        ? this.providers.forDevice(row.provider)
        : await this.providerOf(deviceId);
    if (!p && row.provider !== null && !(await this.providerInstalled(row.provider))) {
      await this.abandonInstance(deviceId, row.provider);
      return;
    }
    if (!p) {
      await this.markSweepFailure(deviceId);
      throw new Error(
        `cannot destroy device ${deviceId}: its provider ${row.provider ?? "(none)"} is not ` +
          "loaded; the destruction sweep retries it",
      );
    }
    const lease = await this.leases.acquireExclusive(
      deviceId,
      AbortSignal.timeout(EXCLUSIVE_WAIT_MS),
      undefined,
      { intent: true },
    );
    try {
      const current = await this.db
        .selectFrom("device_instances")
        .selectAll()
        .where("device_id", "=", deviceId)
        .executeTakeFirst();
      if (current && current.provider !== null && current.provider !== p.plugin) {
        throw new Error(`cannot destroy device ${deviceId}: its instance row changed provider`);
      }
      if (current)
        await this.destroyRow(
          current,
          this.bindProvider(p, { deviceId, lease, authority: WORKER_AUTHORITY }),
          lease,
          "device",
          this.direct(p),
        );
    } finally {
      await lease.release();
    }
  }

  /**
   * Whether `provider` is still installed on this deployment: an in-process `@…` provider always
   * counts (code, not an install), a plugin while its install record exists and the catalog item
   * it was installed from (if any) is not removed. Not loaded on this replica is a separate case.
   */
  private async providerInstalled(provider: string): Promise<boolean> {
    if (isInProcessName(provider)) return true;
    const install = await this.db
      .selectFrom("extension_installs as i")
      .leftJoin("catalog_items as c", "c.id", "i.catalog_item_id")
      .select(["i.catalog_item_id", "c.id as item_id", "c.deleted_at"])
      .where("i.name", "=", provider)
      .executeTakeFirst();
    if (!install) return false;
    return install.catalog_item_id === null || (install.item_id !== null && !install.deleted_at);
  }

  /**
   * Abandons the instance of a deleted device whose provider is no longer installed (#675): the
   * kernel can never destroy it, so the row is kept as the record of the provider-side names
   * (`handle`, `fs_handle`, `prev_handle`), marked `abandoned_at`, and one platform audit event
   * (`device.instance_abandoned`, for the super admin) carries the same names. One statement, so
   * the mark and its event commit together, and only the first call writes either (a retried job
   * finds the row abandoned and does nothing). The sweeps iterate loaded providers only, so
   * nothing retries the row; a plugin of that name installed again destroys it as before.
   */
  private async abandonInstance(deviceId: string, provider: string): Promise<void> {
    // org-filter: only from destroyDevice: the kernel destroy job's device, not caller input
    const written = await this.db
      .with("a", (db) =>
        db
          .updateTable("device_instances")
          .set({ abandoned_at: sql<Date>`now()`, sweep_failed_at: null })
          .where("device_id", "=", deviceId)
          .where("provider", "=", provider)
          .where("abandoned_at", "is", null)
          .returning([
            "device_id",
            "provider",
            "handle",
            "fs_handle",
            "prev_provider",
            "prev_handle",
          ]),
      )
      .insertInto("audit_events")
      .columns(["action", "target", "detail"])
      .expression((eb) =>
        eb
          .selectFrom("a")
          .leftJoin("devices as d", "d.id", "a.device_id")
          .select([
            sql<string>`'device.instance_abandoned'`.as("action"),
            "a.device_id as target",
            sql<string>`jsonb_build_object(
              'orgId', d.org_id,
              'provider', a.provider,
              'handle', a.handle,
              'fsHandle', a.fs_handle,
              'prevProvider', a.prev_provider,
              'prevHandle', a.prev_handle,
              'reason', 'provider_uninstalled'
            )`.as("detail"),
          ]),
      )
      .returning("detail")
      .execute();
    if (written.length > 0) {
      this.log.warn("device instance abandoned: its provider is no longer installed", {
        deviceId,
        provider,
        detail: written[0]?.detail,
      });
    }
  }

  // A reset can be followed by a crash between publishing "creating" and
  // reserving the first PVC. No name on the replacement cluster belongs to
  // this attempt. Only the locked ledger can establish that absence.
  @Transactional({ propagation: "requires_new" })
  private async finishEmptyReset(row: Row, lease: SandboxLease, mode: "reset" | "device") {
    const id = row.device_id;
    const orgId = row.org_id;
    const engine = await this.db
      .selectFrom("device_kubernetes_engines")
      .select(["engine_id", "deployment_id", "namespace"])
      .where("retired_at", "is", null)
      .forShare()
      .executeTakeFirst();
    const interrupted = row.status === "creating";
    if (interrupted) {
      const settings = this.config.get();
      if (
        !engine ||
        engine.deployment_id !== settings.deployment.id ||
        engine.namespace !== settings.devices.kubernetes.namespace
      )
        return false;
    }
    const org = await this.db
      .selectFrom("orgs")
      .select("deleted_at")
      .where("id", "=", orgId)
      .forShare()
      .executeTakeFirstOrThrow();
    const device = await this.db
      .selectFrom("devices")
      .select([
        "deleted_at",
        "engine_unauthorized_at",
        "kubernetes_lost_allocation_id",
        "demoted_from_provider",
      ])
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .where("provider", "=", "device-kubernetes")
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (device.engine_unauthorized_at !== null || device.kubernetes_lost_allocation_id !== null)
      throw deviceEngineUnauthorized();
    const gone = org.deleted_at !== null || device.deleted_at !== null;
    if (mode === "reset" && gone) throw deviceNotFound();
    if (device.demoted_from_provider !== null || (mode === "device" && !gone)) return false;
    const current = await this.db
      .selectFrom("device_instances")
      .selectAll()
      .where("device_id", "=", id)
      .where("org_id", "=", orgId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (
      current.generation !== row.generation ||
      current.fs_resets !== row.fs_resets ||
      current.status !== row.status ||
      !emptyResetCandidate(current)
    )
      throw new SandboxLockLostError(id, "generation");

    // Reservation also locks the instance. Read allocations in a new statement
    // after obtaining that lock, so a reservation that just committed is visible.
    // A completed reset retains retired allocations on its own engine. Only
    // interrupted creation needs proof that this engine never reserved anything.
    const proof = await sql`SELECT 1
      WHERE NOT EXISTS (
        SELECT FROM capybara.device_provider_allocations a
        WHERE a.org_id=${orgId} AND a.device_id=${id}
          AND (a.state<>'retired' OR a.provider<>'device-kubernetes'
            OR a.credential_origin<>'keyless' OR a.cleanup_credential_ref IS NOT NULL
            ${engine ? sql`OR a.deployment_id<>${engine.deployment_id}` : sql``}
            ${interrupted && engine ? sql`OR a.engine_id=${engine.engine_id}` : sql``})
      ) AND NOT EXISTS (
        SELECT FROM capybara.device_provider_stop_evidence s
        WHERE s.org_id=${orgId} AND s.device_id=${id}
          AND s.settled_at IS NULL AND s.retired_at IS NULL
      ) AND (${!interrupted} OR EXISTS (
        SELECT FROM capybara.device_provider_allocations a JOIN capybara.device_kubernetes_engines e
          ON e.engine_id::text=a.engine_id AND e.deployment_id::text=a.deployment_id
        WHERE a.org_id=${orgId} AND a.device_id=${id} AND a.resource_role='workspace'
          AND a.state='retired' AND e.retired_at IS NOT NULL AND e.retired_reason='cluster_lost'
      ))`.execute(this.db.db);
    if (proof.rows.length !== 1) return false;

    if (mode === "reset") {
      await this.db
        .updateTable("device_instances")
        .set({
          generation: row.generation + 1,
          fs_resets: row.fs_resets + 1,
          status: "none",
          running_since: null,
          suspended_at: null,
          destroyed_at: sql<Date>`now()`,
          sweep_failed_at: null,
        })
        .where("device_id", "=", id)
        .where("org_id", "=", orgId)
        .where("generation", "=", row.generation)
        .returning("device_id")
        .executeTakeFirstOrThrow();
    } else {
      await this.db
        .deleteFrom("device_instances")
        .where("device_id", "=", id)
        .where("org_id", "=", orgId)
        .where("generation", "=", row.generation)
        .returning("device_id")
        .executeTakeFirstOrThrow();
      await this.db
        .updateTable("devices")
        .set({ files_destroyed_at: sql<Date>`now()` })
        .where("id", "=", id)
        .where("org_id", "=", orgId)
        .returning("id")
        .executeTakeFirstOrThrow();
    }
    if (lease.signal.aborted) throw new SandboxLockLostError(id);
    return true;
  }

  // Reset and erasure consume the same proof under the same device lock.
  // A replacement cluster has no authority over the lost workspace.
  @Transactional({ propagation: "requires_new" })
  private async resetLostCluster(row: Row, lease: SandboxLease) {
    const id = row.device_id;
    await this.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", row.org_id)
      .where("deleted_at", "is", null)
      .forShare()
      .executeTakeFirstOrThrow();
    const device = await this.db
      .selectFrom("devices")
      .select(["engine_unauthorized_at", "kubernetes_lost_allocation_id"])
      .where("org_id", "=", row.org_id)
      .where("id", "=", id)
      .where("provider", "=", "device-kubernetes")
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (device.engine_unauthorized_at === null && device.kubernetes_lost_allocation_id === null)
      return false;
    if (!(await hasKubernetesClusterLoss(this.db.db, row.org_id, id)))
      throw deviceEngineUnauthorized();
    await this.db
      .updateTable("device_instances")
      .set({
        generation: row.generation + 1,
        fs_resets: row.fs_resets + 1,
        fs_status: "none",
        instance_limits: null,
        suspended_at: null,
        running_since: null,
        destroyed_at: sql<Date>`now()`,
        sweep_failed_at: null,
      })
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", id)
      .where("generation", "=", row.generation)
      .where("fs_resets", "=", row.fs_resets)
      .where("status", "=", "none")
      .where("fs_status", "=", "lost")
      .returning("device_id")
      .executeTakeFirstOrThrow();
    await this.db
      .updateTable("devices")
      .set({ engine_unauthorized_at: null, kubernetes_lost_allocation_id: null })
      .where("org_id", "=", row.org_id)
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .returning("id")
      .executeTakeFirstOrThrow();
    if (lease.signal.aborted) throw new SandboxLockLostError(id);
    return true;
  }

  /**
   * Starts the device over with empty files (after `device.files_lost`, or on request):
   * under the exclusive lease (waited for like {@link destroyDevice}) destroys any instance and
   * the file system (a `lost` one is only dropped), and records no file system; the next use
   * creates a new one. Nothing to do without a row. Throws `device.unavailable` while the device's
   * provider is not loaded, or when its instance row names another provider.
   */
  async resetFileSystem(deviceId: string, expectedResets?: number): Promise<void> {
    const loaded = await this.loadedFor(deviceId);
    const lease = await this.leases.acquireExclusive(
      deviceId,
      AbortSignal.timeout(EXCLUSIVE_WAIT_MS),
      undefined,
      { intent: true },
    );
    // the reset is the kernel's own job, under this exclusive lease
    const p = this.bindProvider(loaded, { deviceId, lease, authority: WORKER_AUTHORITY });
    try {
      // org-filter: deviceId is the payload of the kernel's sandbox-reset-files job (enqueued after
      // the org-checked device request), not caller input
      const row = await this.db
        .selectFrom("device_instances")
        .selectAll()
        .where("device_id", "=", deviceId)
        .executeTakeFirst();
      // Under the exclusive lease, a completed reset has already advanced this counter.
      // A late replay must leave even a newly provisioned workspace untouched.
      if (!row || (expectedResets !== undefined && row.fs_resets !== expectedResets)) return;
      if (row.fs_resets > 0 && row.fs_status === "none" && row.status === "none") return;
      if (row.provider !== null && row.provider !== p.plugin) {
        throw deviceInstanceForeign(p.plugin, row.provider);
      }
      if (row.provider === "device-kubernetes") {
        if (!(await lease.renew())) throw new SandboxLockLostError(deviceId);
        if (await this.resetLostCluster(row, lease)) return;
        if (emptyResetCandidate(row) && (await this.finishEmptyReset(row, lease, "reset"))) return;
      }
      const fence = { gen: row.generation };
      // the fenced increment first: the provider calls carry this holder's own token (§3.2)
      await this.fenced(lease, deviceId, fence, {});
      const signal = opSignal(lease);
      const prev = await this.destroyInstance(row, p, signal, lease, fence);
      await this.destroyFiles(row, p, signal);
      if (!(await lease.renew())) throw new SandboxLockLostError(deviceId);
      await this.fenced(lease, deviceId, fence, {
        fs_handle: null,
        fs_status: "none",
        handle: null,
        status: "none",
        running_since: null,
        suspended_at: null,
        destroyed_at: sql<Date>`now()`,
        sweep_failed_at: null,
        // conversations that used the old files are told they were reset (seenBy)
        fs_resets: sql<number>`fs_resets + 1`,
        // the next file system and instance record their own limits
        instance_limits: null,
        ...prev,
      });
      this.log.info("device files reset", { deviceId });
    } finally {
      await lease.release();
    }
  }

  /** A pending request or a successful publication must still own its authority revision. */
  private async networkWrite(row: Row, lease: SandboxLease, fence: Fence, set: Patch) {
    return this.fenced(lease, row.device_id, fence, set, row.org_id);
  }

  /** Keep cleanup independent of the authority revision that required the stop. */
  private async fenced(
    lease: SandboxLease,
    id: string,
    fence: Fence,
    set: Patch,
    guard?: string | { confirmedDestroy: () => void },
  ): Promise<Date> {
    const write = async () => {
      // A cleanup receipt must survive lease renewal and still belong to the same provider
      // at the generation CAS. A superseded policy epoch must never prevent a stop.
      if (typeof guard === "object") {
        if (!(await lease.renew())) throw new SandboxLockLostError(id);
        guard.confirmedDestroy();
      }
      if (lease.signal.aborted) throw new SandboxLockLostError(id);
      return this.applyGeneration(id, fence.gen, set);
    };
    // Commit independently of the caller. The next provider call carries the committed token.
    const verify = fence.verifyNetworkLocked;
    const guarded = async (orgId: string, check: () => Promise<void>) => {
      if (!(await lease.renew())) throw new SandboxLockLostError(id);
      return this.networkTransaction({ orgId, deviceId: id }, async () => {
        await check();
        return write();
      });
    };
    // Lease-fenced lifecycle writes compare generation even when verifying network policy.
    const result = await runOutsideTransaction(() =>
      typeof guard === "string" && verify ? guarded(guard, verify) : write(),
    );
    if (!result) throw new SandboxLockLostError(id, "generation");
    fence.gen++;
    return result.created_at;
  }

  /** Sweep candidates: those whose last sweep failed come last, the rest least recently used first. */
  private async candidates(
    due: (eb: ExpressionBuilder<KernelDatabase, "device_instances">) => Expression<SqlBool>,
  ): Promise<{ device_id: string; running_since: Date | null }[]> {
    return asPlatform("deployment-wide sweep candidates", async () => {
      // org-filter: deployment-wide sweep candidates (suspension and destruction workers) across
      // every org
      return await this.db
        .selectFrom("device_instances")
        .select(["device_id", "running_since"])
        .where(due)
        .orderBy(sql`sweep_failed_at ASC NULLS FIRST`)
        .orderBy("last_used_at")
        .limit(SWEEP_BATCH)
        .execute();
    });
  }

  /**
   * One try at the exclusive lease: null → false; else runs `fn`. With `overdue` (past
   * `maxRunningMinutes`) a busy device gets the intent for about a second, so new commands
   * wait briefly and the sweep gets in if the running ones end. Failures are warned, recorded in
   * `sweep_failed_at` (sorted last next time) and return false.
   */
  private async tryLocked(
    deviceId: string,
    /**
     * `worker` binds a provider to this lease as the kernel's worker (`WORKER_AUTHORITY`), its
     * calls in the device's own org (`orgId`, read from the device's row under this lease): a
     * deployment-wide sweep reaches each device as its org, never as the platform.
     */
    fn: (
      lease: SandboxLease,
      worker: (p: DeviceProviderEntry, orgId: string) => DeviceProviderEntry,
    ) => Promise<boolean>,
    overdue = false,
    /** Refused (false) while the device has a live stream hold ({@link holdForStream}). */
    unlessStreams = false,
  ): Promise<boolean> {
    let lease: SandboxLease | null;
    try {
      lease = await this.leases.tryExclusive(deviceId, unlessStreams ? { unlessStreams } : {});
      if (!lease && overdue) {
        lease = await this.leases
          .acquireExclusive(
            deviceId,
            AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS),
            Math.max(this.pollMs * 2, SWEEP_INTENT_WAIT_MS),
            { intent: true },
          )
          .catch((err: unknown) => {
            if (err instanceof ApiError && err.code === "sandbox.busy") return null;
            throw err;
          });
      }
    } catch (err) {
      this.log.warn("cannot take sandbox lock", { deviceId, err });
      return false;
    }
    if (!lease) return false;
    try {
      const held = lease;
      return await fn(lease, (p, orgId) =>
        inOrgScope(
          this.bindProvider(p, { deviceId, lease: held, authority: WORKER_AUTHORITY }),
          orgId,
        ),
      );
    } catch (err) {
      this.log.warn("sandbox maintenance failed; will retry", { deviceId, err });
      // the sweep's own platform scope ended with its body: the bookkeeping takes it again
      // org-filter: deployment-wide sweep bookkeeping on the device the sweep holds under its lease
      await asPlatform("deployment-wide sweep bookkeeping", () =>
        this.markSweepFailure(deviceId),
      ).catch(() => {});
      return false;
    } finally {
      await lease.release();
    }
  }

  /**
   * Under the exclusive lease: make the device's instance run. `gone`: the instance a holder
   * found gone; when it is still the recorded one it is rebuilt, when another holder already
   * rebuilt it the new one is used.
   */
  private async ensure(
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    held: SandboxLease,
    signal: AbortSignal,
    gone: Instance | null,
  ): Promise<{
    handle: SandboxHandle;
    createdAt: number;
    fsResets: number;
    info: EnteredInfo;
    fence: Fence;
    publication?: number;
    resumed?: boolean;
  }> {
    const id = ctx.deviceId;
    // Only a live device of the caller's org gets a row, with the device's own org; a
    // row made earlier (another use) keeps its file system handle.
    await this.reserveInstance(id, ctx.orgId, p.plugin);
    // Under the lease: a use that waited behind destroyDevice (or raced a deletion) must not
    // bring the device's provider resources back.
    const live = await this.db
      .selectFrom("devices")
      .select("provider")
      .where("id", "=", id)
      .where("org_id", "=", ctx.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!live) throw deviceNotFound();
    // org-filter: reads org_id and throws foreign below (the device itself was just checked in
    // ctx.orgId)
    let row = await this.db
      .selectFrom("device_instances")
      .selectAll()
      .where("device_id", "=", id)
      .executeTakeFirst();
    if (!row) throw deviceNotFound();
    if (row.org_id !== ctx.orgId) throw this.foreign(ctx);
    // The first fenced increment also retires a proven historical request before
    // any rebuild can erase its handle and destruction timestamp.
    const pending = !p.impl.declarations.owner && hasPendingLimits(row.instance_limits);
    const cleared =
      pending && row.status === "destroyed"
        ? await this.clearDestroyedLimits(
            { orgId: ctx.orgId, deviceId: id },
            row,
            live.provider === p.plugin ? live.provider : null,
            held,
          )
        : undefined;
    const fence = await this.lifecycleFence(row, p, cleared?.vector);
    if (cleared) fence.gen = cleared.generation;
    else await this.fenced(held, id, fence, {});
    signal.throwIfAborted();
    if (row.fs_status === "lost") throw deviceFilesLost();
    // a device is bound to its provider for life: an instance row of another provider (never
    // written by this kernel) is refused as it is, never taken over
    if (row.provider !== null && row.provider !== p.plugin) {
      throw deviceInstanceForeign(p.plugin, row.provider);
    }
    // A creating row can owe Kubernetes cleanup by name only without a pod
    // handle. Never let create clear contradictory evidence before the broker
    // checks the current workspace and the retired cluster's allocations.
    if (p.plugin === "device-kubernetes" && row.status === "creating" && row.handle !== null)
      throw new SandboxOperationOutcomeUnknownError(
        "Cannot verify the interrupted Kubernetes instance.",
      );
    if (pending && (row.status === "none" || row.status === "creating" || !row.handle))
      throw new Error("Unconfirmed network instance state");
    // read under the lease, after the fence moved: a value read before the wait may be stale
    // (another replica may have changed the mode meanwhile)
    const want = await this.wantedLimits(ctx);
    let handle = row.handle;
    if (uncertainResume(row, p)) {
      // A crashed holder may have started work remotely without recording running.
      const settled = await this.quarantine(row, p, held, fence, row.handle);
      if (!(await held.renew())) throw new SandboxLockLostError(id);
      this.assertNetworkProvider(p);
      if (settled === "destroyed") handle = null;
      else {
        // Only the committed suspension CAS retires the earlier attempt. Resume must start
        // from that exact generation, without copying its old publication into markPending.
        row = {
          ...row,
          generation: settled.generation,
          instance_limits:
            p.plugin === "device-docker" || p.plugin === "device-kubernetes"
              ? { docker: dockerResources(row.instance_limits) }
              : null,
        };
      }
    }
    if (handle && row.status === "running" && unsupportedNetwork(p, want)) {
      await this.markPending(row, held, fence, want);
      await this.quarantine(row, p, held, fence, handle);
    }
    assertNetworkCapability(p.impl.declarations, want.network.kind);
    const createdAt = row.created_at.getTime();
    const fsResets = row.fs_resets;
    if (
      handle &&
      ((isInstance(row, gone) && row.status === "running") || (await this.mustRetire(row, p)))
    ) {
      // Validate a replacement before destroying a usable instance.
      baselineRules(p.impl.declarations, want.network);
      await this.destroyForReplacement(id, p, held, row, handle, fence, signal);
      const created = await this.createSettled(ctx, p, held, row, fence, signal, want);
      return { ...created, fsResets, info: { fresh: true, restarted: true }, fence };
    }
    if (handle && row.status === "running") {
      const refresh = mustApply(row, want);
      if (refresh) {
        const created = await this.applyLimits(ctx, p, held, row, handle, fence, signal, want);
        if (created) return { ...created, fsResets, info: { fresh: true, restarted: true }, fence };
      }
      return {
        handle,
        createdAt,
        fsResets,
        info: { fresh: false, restarted: false },
        fence,
        ...(!refresh && { publication: networkGeneration(row) ?? fence.gen }),
      };
    }
    if (handle && row.status === "suspended") {
      const rules = baselineRules(p.impl.declarations, want.network);
      let goneResumeGeneration: number | undefined;
      const r = await this.lifecycleStep("resume", id, p, signal, async () => {
        try {
          // Lease-fenced cleanup cancels only operations of the incarnation being resumed.
          const next = await runOutsideTransaction(() =>
            this.cancelBeforeResume(row, handle, p, signal),
          );
          if (next === "replace") return next;
        } catch (error) {
          if (isSandboxGoneError(error)) return "gone" as const;
          throw error;
        }
        await this.markPending(row, held, fence, want);
        if (!p.impl.declarations.owner) this.assertNetworkProvider(p);
        try {
          const result = await p.impl.resume(forDispatch(handle, fence.gen), { rules }, signal);
          signal.throwIfAborted();
          // Only a direct reply to this fenced resume identifies its pending publication.
          if (result === "gone") goneResumeGeneration = fence.gen;
          return result;
        } catch (error) {
          if (!isSandboxGoneError(error)) await this.quarantine(row, p, held, fence, handle);
          throw error;
        }
      });
      if (r === "gone" && !p.impl.declarations.owner) this.assertNetworkProvider(p);
      if (r === "resumed") {
        const incarnation = { provider: p.plugin, generation: String(createdAt) };
        // The remote instance is live until the running commit succeeds or an
        // independently budgeted stop confirms that the pause has been restored.
        try {
          // Lease-fenced cleanup revokes the exact resumed incarnation before reuse.
          await runOutsideTransaction(() =>
            this.operationIntents.revokeIncarnation(id, incarnation),
          );
          signal.throwIfAborted();
          await this.networkWrite(row, held, fence, {
            status: "running",
            instance_limits: retainDockerResources(
              p.plugin,
              row.instance_limits,
              publishedLimits(p.plugin, want, fence),
            ),
            running_since: sql<Date>`now()`,
            suspended_at: null,
            sweep_failed_at: null,
          });
        } catch (err) {
          await this.quarantine(row, p, held, fence, handle);
          throw err;
        }
        return {
          handle,
          createdAt,
          fsResets,
          info: { fresh: false, restarted: false },
          fence,
          resumed: true,
        };
      }
      this.log.info("sandbox instance must be replaced before use", {
        deviceId: id,
        reason: r,
      });
      await this.destroyForReplacement(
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
    const created = await this.createSettled(ctx, p, held, row, fence, signal, want);
    // had_instance only ever becomes true: any earlier instance (even if a rebuild failed since)
    // makes this one a restart on the kept files
    return {
      ...created,
      fsResets,
      info: { fresh: true, restarted: row.had_instance && row.fs_status === "ready" },
      fence,
    };
  }

  /** Persist exact cancellations on the suspended instance before its processes can run again. */
  private async cancelBeforeResume(
    row: Row,
    handle: SandboxHandle,
    p: DeviceProviderEntry,
    signal: AbortSignal,
  ): Promise<"resume" | "replace"> {
    const instance = this.incarnationOf(row);
    await this.operationIntents.revokeIncarnation(row.device_id, instance);
    const owed = await this.operationIntents.owedRevocations(row.device_id, instance);
    for (const intent of owed) {
      if (
        intent.org_id !== row.org_id ||
        intent.instance_id !== handle.id ||
        intent.provider !== p.plugin ||
        intent.legacy
      )
        throw new SandboxOperationOutcomeUnknownError(
          "Cannot verify the original instance before resume",
        );
      const original = await this.operationIntents.originalHandle(intent);
      // abort-any(rare): once per pre-resume command stop
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(MAINTENANCE_CALL_TIMEOUT_MS)]);
      try {
        await killTag(p.impl, original, intent.tag, attempt);
        await this.operationIntents.verifyReply(intent);
      } catch (error) {
        if (!servesDialIn(p) && !p.impl.declarations.owner && isDeviceReplacementRequired(error))
          return "replace";
        throw error;
      }
      if (intent.method === "exec")
        await this.operationIntents.acknowledgeRevocation(intent, "stopped");
    }
    return "resume";
  }

  /** A retained filesystem can be attached to a new instance. Its retired processes cannot. */
  private async mustRetire(row: Row, p: DeviceProviderEntry) {
    return (
      !servesDialIn(p) &&
      !p.impl.declarations.owner &&
      (await this.operationIntents.needsReplacement(row.org_id, row.device_id, row.created_at))
    );
  }

  /** Destroy the exact instance with the current fence before replacing it on the same files. */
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
    assertOwnRow(row, p);
    const goneResume =
      goneResumeGeneration === fence.gen &&
      row.status === "suspended" &&
      row.handle === handle &&
      !hasPendingLimits(row.instance_limits);
    // still the holder (a fenced write), so the destroy's token is this holder's latest
    await this.fenced(held, id, fence, {});
    try {
      await p.impl.destroy(handle, signal, { token: fence.gen });
    } catch (err) {
      // A legacy paused snapshot is still owed every stop. Only this exclusive lease may
      // proceed to cold creation, on the same recorded file system and provider.
      if (
        isDeviceReplacementRequired(err) &&
        !servesDialIn(p) &&
        !p.impl.declarations.owner &&
        row.provider === p.plugin &&
        row.fs_status === "ready" &&
        row.fs_handle
      ) {
        signal.throwIfAborted();
        if (!(await held.renew())) throw new SandboxLockLostError(id);
        this.assertNetworkProvider(p);
        // The provider claimed this paused snapshot for cold replacement on the same files.
        // Retire only the current resume's network attempt before create can erase its handle.
        // Neither the claim nor a later not-sent create confirms destruction or any stop.
        if (goneResume) await this.networkWrite(row, held, fence, { instance_limits: null });
        else await this.fenced(held, id, fence, {});
        return;
      }
      if (isStaleFenceError(err))
        throw await this.staleHolder(held, id, p.plugin, fence, "destroy", err);
      if (!signal.aborted)
        this.log.warn(
          "cannot destroy the sandbox instance before replacement; a later use retries",
          {
            deviceId: id,
            err,
          },
        );
      throw err;
    }
    if (!(await held.renew())) throw new SandboxLockLostError(id);
    await this.recordDestruction(row, p);
    // The replacement can fail before publishing a new handle. Do not carry the
    // destroyed cloud instance's pending request into creating or a lost filesystem.
    if (row.provider === p.plugin && !servesDialIn(p) && !p.impl.declarations.owner)
      await this.fenced(held, id, fence, {
        status: "destroyed",
        destroyed_at: sql<Date>`now()`,
        running_since: null,
        instance_limits: null,
      });
  }

  private async createSettled(
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    held: SandboxLease,
    row: Row,
    fence: Fence,
    signal: AbortSignal,
    want: DeviceLimits,
  ): Promise<Instance> {
    return this.lifecycleStep(
      row.had_instance ? "recreate" : "create",
      ctx.deviceId,
      p,
      signal,
      () => this.create(ctx, p, held, row, fence, signal, want),
    );
  }

  /**
   * Under the lease: fenced reset to `creating`, the file system when there is none
   * (`createFileSystem`, its handle written fenced), then the instance on it, then a fenced write
   * of the instance handle. `FileSystemGoneError` from `create` records `fs_status = 'lost'` and
   * throws `device.files_lost`. When the instance handle cannot be written (lease lost), the
   * new instance is destroyed (best effort) before {@link SandboxLockLostError} is thrown.
   */
  private async create(
    ctx: SandboxUseContext,
    p: DeviceProviderEntry,
    held: SandboxLease,
    row: Row,
    fence: Fence,
    signal: AbortSignal,
    want: DeviceLimits,
  ): Promise<Instance> {
    const id = ctx.deviceId;
    const name = deviceResourceName(id);
    // the roots the device's authority was last committed with; a device that never had an
    // instance has none yet (NULL): its first commit is no roots change (no consent reset, no
    // revoke)
    const committedRoots = row.permission_roots ?? (row.handle ? rootsOf(row.handle) : null);
    await this.networkWrite(row, held, fence, {
      org_id: ctx.orgId,
      provider: p.plugin,
      handle: null,
      permission_roots: committedRoots === null ? null : JSON.stringify(committedRoots),
      status: "creating",
      last_used_at: sql<Date>`now()`,
      running_since: null,
      suspended_at: null,
      destroyed_at: null,
      sweep_failed_at: null,
    });
    // the device's effective limits apply at creation (a changed network kind or host list is
    // applied on use, see applyLimits; resources reach only instances created afterwards)
    const wanted = want;
    // the provider gets resources and the outer network only
    const limits = providerLimits(wanted);
    const rules = baselineRules(p.impl.declarations, wanted.network);
    const cfg = this.config.get().sandbox;
    let fs: FileSystemHandle | null =
      row.fs_status === "ready" && (row.provider === null || row.provider === p.plugin)
        ? row.fs_handle
        : null;
    if (fs === null) {
      try {
        fs = await p.impl.createFileSystem({ name, limits, signal });
      } catch (err) {
        throw providerRefusal(
          this.log,
          err,
          { deviceId: id, provider: p.plugin, op: "createFileSystem" },
          wanted,
          signal,
        );
      }
      // A lost lease fails this write and leaves the file system alone: createFileSystem returns
      // the existing one for a name, so the new holder may already use it, files and all.
      await this.fenced(held, id, fence, {
        provider: p.plugin,
        fs_handle: JSON.stringify(fs),
        fs_status: "ready",
      });
      this.log.info("device file system created", { deviceId: id, provider: p.plugin });
    }
    let handle: SandboxHandle;
    if (!p.impl.declarations.owner) this.assertNetworkProvider(p);
    // An earlier create on these files ended before its handle was recorded (a crash, or a
    // provider that refused the started instance and could not remove it): that instance may
    // exist under the name and is owed a destroy, which runs before the new create. A provider
    // never replaces by name, so nothing ever works against the unrecorded instance.
    if (row.status === "creating" && !row.handle && row.fs_status === "ready" && fs !== null) {
      try {
        await p.impl.destroyByName(name, signal, tokenOf(fence));
      } catch (err) {
        if (isStaleFenceError(err))
          throw await this.staleHolder(held, id, p.plugin, fence, "destroy", err);
        throw err;
      }
    }
    try {
      handle = bareHandle(
        await p.impl.create({
          name,
          ...(cfg.image !== undefined && { image: cfg.image }),
          limits,
          rules,
          fileSystem: fs,
          signal,
          fence: { token: fence.gen },
        }),
      );
    } catch (err) {
      if (isStaleFenceError(err))
        throw await this.staleHolder(held, id, p.plugin, fence, "create", err);
      if (!isFileSystemGoneError(err)) {
        throw providerRefusal(
          this.log,
          err,
          { deviceId: id, provider: p.plugin, op: "create" },
          wanted,
          signal,
        );
      }
      this.log.warn("device file system is gone at the provider; its files are lost", {
        deviceId: id,
        provider: p.plugin,
      });
      await this.fenced(held, id, fence, { fs_status: "lost", status: "none" });
      throw deviceFilesLost();
    }
    let createdAt: Date;
    try {
      // the new instance's device report first, still under the lease and outside any
      // transaction: its revision is part of the identity the support below is recorded with (a
      // failure keeps the stored report and never fails the create)
      // Lease-fenced report refresh checks the live device and provider under lock.
      if (p.plugin !== "device-e2b")
        await runOutsideTransaction(() =>
          this.reports.refresh(
            p,
            { deviceId: id, orgId: ctx.orgId, handle: forDispatch(handle, fence.gen) },
            signal,
            held,
          ),
        );
      if (fence.verifyNetworkLocked && !(await held.renew())) throw new SandboxLockLostError(id);
      // Lease-fenced publication checks the lease signal and locked generation.
      createdAt = await runOutsideTransaction(() =>
        this.instanceWrites.commitHandle(
          ctx.orgId,
          id,
          fence.gen,
          rootsOf(handle),
          {
            status: "running",
            handle: JSON.stringify(handle),
            had_instance: true,
            // created_at is the generation commitHandle allocates (never a reused millisecond)
            running_since: sql<Date>`now()`,
            last_used_at: sql<Date>`now()`,
            instance_limits: retainDockerResources(
              p.plugin,
              { docker: limits },
              publishedLimits(p.plugin, wanted, fence),
            ),
          },
          held.signal,
          fence.verifyNetworkLocked,
        ),
      );
      fence.gen++;
    } catch (e) {
      // Lease lost (or the device read failed) before the handle was recorded: destroy the new
      // instance (best effort) so it does not leak. A provider that reuses instances by name
      // (Ruling M10) may then hit the one the new holder just resumed or created; that heals:
      // its next provider call throws SandboxGoneError (or resume returns gone) and the use
      // rebuilds in place. The file system is never touched here.
      try {
        await p.impl.destroy(handle, AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS), tokenOf(fence));
        // A rejected network revision leaves a creating row. Only confirmed destruction
        // under the same fence lets the queued delivery settle without another create.
        if (fence.verifyNetworkLocked && (await held.renew())) {
          await this.fenced(held, id, fence, {
            status: "destroyed",
            destroyed_at: sql<Date>`now()`,
            instance_limits: null,
          });
        }
      } catch (err) {
        this.log.warn("cannot confirm destruction of unpublished sandbox", { deviceId: id, err });
      }
      throw e;
    }
    this.log.info("sandbox created", { deviceId: id, provider: p.plugin });
    return { handle, createdAt: createdAt.getTime() };
  }

  /** Commit the target and its generation before a resume or rules refresh can publish it. */
  private async markPending(row: Row, lease: SandboxLease, fence: Fence, want: DeviceLimits) {
    const rec = readInstanceLimits(row.instance_limits);
    await this.networkWrite(row, lease, fence, {
      instance_limits: retainDockerResources(
        row.provider,
        row.instance_limits,
        instanceLimitsJson(
          rec.applied,
          rec.unapplied ?? undefined,
          appliedOf(want),
          networkGeneration(row),
        ),
      ),
    });
  }

  /** A failed narrowing leaves the target pending and every stop obligation intact. */
  private async quarantine(
    row: Row,
    p: DeviceProviderEntry,
    held: SandboxLease,
    fence: Fence,
    handle: SandboxHandle,
    suspensionRequired = false,
  ) {
    const id = row.device_id;
    const { plugin, version } = p;
    const { egressAllowlist } = p.impl.declarations;
    // A caller abort must not abort the stop. After lease loss reacquire and check the
    // committed generation before touching anything: a successor may have replaced it.
    const lease =
      held.signal.aborted || !(await held.renew())
        ? await this.leases.acquireExclusive(
            id,
            AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS),
            undefined,
            { intent: true },
          )
        : held;
    try {
      if (lease !== held) {
        const current = await this.readRow({ deviceId: id, orgId: row.org_id });
        if (!current || current.generation !== fence.gen)
          throw new SandboxLockLostError(id, "generation");
        // the stop runs under the lease taken again, so the provider is bound to that one
        const loaded = this.providers.forDevice(plugin);
        if (!loaded) throw deviceUnavailable(plugin);
        p = this.bindProvider(loaded, { deviceId: id, lease, authority: WORKER_AUTHORITY });
      }
      await this.fenced(lease, id, fence, {});
      try {
        await p.impl.suspend(forDispatch(handle, fence.gen), opSignal(lease));
      } catch (error) {
        if (
          suspensionRequired ||
          p.impl.declarations.owner ||
          servesDialIn(p) ||
          !row.fs_handle ||
          row.fs_status !== "ready"
        )
          throw error;
        // Only a confirmed destroy allows cold creation. A replacement request alone
        // proves nothing about running work and must not clear the old handle.
        await this.fenced(lease, id, fence, {});
        await p.impl.destroy(handle, opSignal(lease), { token: fence.gen });
        await this.fenced(
          lease,
          id,
          fence,
          {
            status: "destroyed",
            instance_limits: null,
            destroyed_at: sql<Date>`now()`,
            running_since: null,
          },
          { confirmedDestroy: () => this.assertProviderRevision(plugin, version, egressAllowlist) },
        );
        return "destroyed" as const;
      }
      if (!p.impl.declarations.owner) this.assertNetworkProvider(p);
      await this.fenced(lease, id, fence, {
        status: "suspended",
        // A confirmed stop resolves the uncertain request and invalidates its publication.
        instance_limits: retainDockerResources(plugin, row.instance_limits, null),
        suspended_at: sql<Date>`now()`,
        running_since: null,
      });
      return { generation: fence.gen };
    } finally {
      if (lease !== held) await lease.release();
    }
  }

  /** Publish the target under the exclusive lease. Only gone permits a rebuild on retained files. */
  private async applyLimits(
    ctx: SandboxUseContext | null,
    p: DeviceProviderEntry,
    held: SandboxLease,
    row: Row,
    handle: SandboxHandle,
    fence: Fence,
    signal: AbortSignal,
    want: DeviceLimits,
    confirm?: () => Promise<void>,
  ): Promise<Instance | null> {
    const id = row.device_id;
    await this.markPending(row, held, fence, want);
    try {
      const rules = baselineRules(p.impl.declarations, want.network);
      await p.impl.stat(
        forDispatch(handle, fence.gen),
        { path: rootsOf(handle).workspace, rules },
        signal,
      );
      signal.throwIfAborted();
    } catch (error) {
      if (!isSandboxGoneError(error)) {
        if (unsupportedNetwork(p, want) || narrowing(row, want))
          await this.quarantine(row, p, held, fence, handle);
        throw error;
      }
      if (!ctx) throw error;
      await this.destroyForReplacement(id, p, held, row, handle, fence, signal);
      return this.createSettled(ctx, p, held, row, fence, signal, want);
    }
    if (confirm) await confirm();
    else
      await this.networkWrite(row, held, fence, {
        instance_limits: retainDockerResources(
          p.plugin,
          row.instance_limits,
          publishedLimits(p.plugin, want, fence),
        ),
      });
    return null;
  }

  /**
   * One lifecycle step on the provider (resume, create, recreate), logged when it ends with its
   * duration and outcome: `ok`, `aborted` (the use's signal, e.g. a tool call's time limit) or
   * `failed` (the error itself is thrown on, and logged by whoever handles it).
   */
  private async lifecycleStep<T>(
    step: "resume" | "create" | "recreate",
    deviceId: string,
    p: DeviceProviderEntry,
    signal: AbortSignal,
    fn: () => Promise<T>,
  ): Promise<T> {
    const started = Date.now();
    const done = (outcome: "ok" | "aborted" | "failed", extra: Record<string, unknown> = {}) =>
      this.log.info(`sandbox ${step} ${outcome}`, {
        deviceId,
        provider: p.plugin,
        durationMs: Date.now() - started,
        ...extra,
      });
    try {
      const r = await fn();
      done("ok", typeof r === "string" ? { answer: r } : {});
      return r;
    } catch (err) {
      done(
        signal.aborted ? "aborted" : "failed",
        signal.aborted ? {} : { error: err instanceof Error ? err.name : typeof err },
      );
      throw err;
    }
  }

  /**
   * A provider refused a lifecycle call with `StaleFenceError` (device update fencing design
   * §7.1). Normally another holder took the device and applied a higher token, so this holder's
   * lease is gone: a fenced no-op write fails and the lock-lost error its next write would raise
   * is returned. Should the write succeed, the provider holds a token ahead of the device record
   * (a restored database, a provider fault): the row's generation is raised past it (fenced), so
   * the next holder's token wins and the device heals at its next use instead of refusing forever;
   * this use still fails as lock-lost.
   */
  private async staleHolder(
    held: SandboxLease,
    id: string,
    provider: string,
    fence: Fence,
    op: "update" | "create" | "destroy",
    err: unknown,
  ): Promise<SandboxLockLostError> {
    const current = isStaleFenceError(err) ? err.current : undefined;
    const facts = { deviceId: id, provider, op, token: fence.gen, current };
    try {
      await this.fenced(held, id, fence, {});
    } catch {
      this.log.warn("a device provider refused a stale lifecycle call; the lease was lost", facts);
      return new SandboxLockLostError(id, "generation");
    }
    if (current !== undefined && Number.isSafeInteger(current) && current >= fence.gen) {
      // Lease-fenced repair compares the generation just committed by this holder.
      const raised = await runOutsideTransaction(() =>
        this.raiseGeneration(id, fence.gen, current),
      );
      if (Number(raised.numUpdatedRows) === 1) fence.gen = current + 1;
    }
    this.log.warn(
      "a device provider holds a fence token ahead of the device record; generation raised so " +
        "the next use applies again",
      facts,
    );
    return new SandboxLockLostError(id, "generation");
  }

  /**
   * Destroy the exact previous handle before its row can be cleared or deleted. An earlier
   * kernel recorded no generation for this handle, so its destruction cannot acknowledge an intent.
   */
  private async retire(
    id: string,
    provider: string,
    handle: SandboxHandle,
    signal: AbortSignal,
    fence: Fence,
  ): Promise<void> {
    const old = this.providers.forDevice(provider)?.impl;
    if (!old)
      throw new Error(
        `cannot destroy device ${id}'s previous instance: provider ${provider} is not loaded`,
      );
    try {
      // abort-any(rare): once per sandbox maintenance step
      await old.destroy(
        handle,
        AbortSignal.any([signal, AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS)]),
        tokenOf(fence),
      );
    } catch (err) {
      if (isStaleFenceError(err)) throw new SandboxLockLostError(id, "generation");
      throw err;
    }
  }

  /**
   * Under the lease: destroys the row's instance with its own provider `p` (and an instance an
   * earlier kernel recorded in `prev_*`). An instance without a handle (a create that ended before
   * the handle was recorded) is destroyed by name. Returns the `prev_*` patch.
   */
  private async destroyInstance(
    row: Row,
    p: DeviceProviderEntry,
    signal: AbortSignal,
    held: SandboxLease,
    fence: Fence,
  ): Promise<Patch> {
    const id = row.device_id;
    assertOwnRow(row, p);
    try {
      if (row.handle) {
        await p.impl.destroy(row.handle, signal, tokenOf(fence));
        if (!(await held.renew())) throw new SandboxLockLostError(id);
        await this.recordDestruction(row, p);
      } else if (row.status === "creating") {
        // the provider may have built it already: only the name finds it
        await p.impl.destroyByName(deviceResourceName(id), signal, tokenOf(fence));
      }
    } catch (err) {
      if (isStaleFenceError(err))
        throw await this.staleHolder(held, id, p.plugin, fence, "destroy", err);
      throw err;
    }
    return this.retirePrevious(row, signal, fence);
  }

  /** Under the lease: retires an instance an earlier kernel recorded in `prev_*`. */
  private async retirePrevious(row: Row, signal: AbortSignal, fence: Fence): Promise<Patch> {
    if (row.prev_handle && row.prev_provider) {
      await this.retire(row.device_id, row.prev_provider, row.prev_handle, signal, fence);
      return { prev_provider: null, prev_handle: null };
    }
    return {};
  }

  /**
   * Whether a gone device's row on provider `p` is removed by the kernel itself: the isolated
   * device-local point has no lease-free binding, and its relay never reaches a deleted device or
   * its revoked enrollment. The machine's own cleanup is that revocation (it forgets the device).
   */
  private direct(p: DeviceProviderEntry): boolean {
    return this.providers.isolatedLocal?.(p) === true;
  }

  /** Under the lease: the row's device, or its org, is deleted (read again, never assumed). */
  private async deviceGoneNow(row: Row): Promise<boolean> {
    const gone = await this.db
      .selectFrom("devices as d")
      .innerJoin("orgs as o", "o.id", "d.org_id")
      .select("d.id")
      .where("d.id", "=", row.device_id)
      .where("d.org_id", "=", row.org_id)
      .where((eb) =>
        eb.or([eb("d.deleted_at", "is not", null), eb("o.deleted_at", "is not", null)]),
      )
      .executeTakeFirst();
    return gone !== undefined;
  }

  /** A dial-in destroy can return while the machine is offline or already on another generation. */
  private async recordDestruction(row: Row, p: DeviceProviderEntry): Promise<void> {
    if (row.provider !== p.plugin || servesDialIn(p) || p.impl.declarations.owner) return;
    // Lease-fenced destruction proof requeues only revocations of this incarnation.
    await runOutsideTransaction(() =>
      this.operationIntents.recordDestruction(row.org_id, row.device_id, {
        provider: p.plugin,
        generation: String(row.created_at.getTime()),
      }),
    );
  }

  /**
   * Under the lease: destroys the row's file system with its own provider `p` (by name when no
   * handle was recorded: `createFileSystem` may have finished before the kernel stopped).
   */
  private async destroyFiles(row: Row, p: DeviceProviderEntry, signal: AbortSignal): Promise<void> {
    assertOwnRow(row, p);
    const id = row.device_id;
    if (row.fs_handle !== null) await p.impl.destroyFileSystem(row.fs_handle, signal);
    else await p.impl.destroyFileSystemByName(deviceResourceName(id), signal);
  }

  // Erasure needs the original lost instance to verify its handoff, even
  // when the provider is no longer installed. Never issue a destruction receipt.
  private async preserveClusterLoss(row: Row) {
    const device = await this.db
      .selectFrom("devices")
      .select(["kubernetes_lost_allocation_id", "engine_unauthorized_at"])
      .where("id", "=", row.device_id)
      .where("org_id", "=", row.org_id)
      .where("provider", "=", "device-kubernetes")
      .executeTakeFirstOrThrow();
    if (device.kubernetes_lost_allocation_id !== null) return true;
    if (device.engine_unauthorized_at !== null) throw deviceEngineUnauthorized();
    return false;
  }

  /**
   * Under the lease: `instance` destroys the instance and marks the row `destroyed` (the file
   * system stays); `device` also destroys the file system and deletes the row.
   */
  private async destroyRow(
    row: Row,
    p: DeviceProviderEntry,
    held: SandboxLease,
    mode: "instance" | "device",
    direct = false,
  ): Promise<void> {
    const id = row.device_id;
    // A gone device on the isolated device-local point: the kernel deletes the row itself, with
    // no provider call and its erasure unconfirmed (as a dial-in provider leaves an offline
    // machine's files), so the sweep neither fails nor retries it every tick.
    const kernelOnly = direct && mode === "device" && (await this.deviceGoneNow(row));
    if (mode === "device" && row.provider === "device-kubernetes") {
      if (await this.preserveClusterLoss(row)) return;
      if (emptyResetCandidate(row)) {
        if (!(await held.renew())) throw new SandboxLockLostError(id);
        if (await this.finishEmptyReset(row, held, "device")) return;
      }
    }
    // Only an interrupted create can be destroyed by name. A missing handle on
    // a running or suspended row cannot count as a successful provider response.
    if (mode === "instance" && !row.handle && row.status !== "creating")
      throw new Error("Cannot confirm destruction without the instance handle");
    const fence = { gen: row.generation };
    // the fenced increment first, so the token the provider calls carry is this holder's own
    // (strictly higher than any earlier holder's, device update fencing design §3.2)
    await this.fenced(held, id, fence, {});
    const signal = opSignal(held);
    const prev = kernelOnly
      ? await this.retirePrevious(row, signal, fence)
      : await this.destroyInstance(row, p, signal, held, fence);
    if (mode === "device" && !kernelOnly) await this.destroyFiles(row, p, signal);
    if (!(await held.renew())) throw new SandboxLockLostError(id);
    if (mode === "instance") {
      await this.fenced(held, id, fence, {
        status: "destroyed",
        destroyed_at: sql<Date>`now()`,
        running_since: null,
        instance_limits: null,
        sweep_failed_at: null,
        ...prev,
      });
      this.log.info("sandbox instance destroyed", { deviceId: id });
      return;
    }
    // The acknowledgement and removal of its exact handles commit together. A dial-in
    // provider may acknowledge an offline machine without having destroyed its files.
    const result = await sql<{ retired: boolean }>`
      WITH removed AS (
        DELETE FROM capybara.device_instances WHERE device_id = ${id}
          AND org_id = ${row.org_id} AND generation = ${fence.gen}
        RETURNING device_id, org_id, provider
      ), proof AS (
        UPDATE capybara.devices d SET files_destroyed_at = now() FROM removed r
        WHERE d.id = r.device_id AND d.org_id = r.org_id
          AND d.provider = r.provider AND r.provider = ${p.plugin}
          AND d.demoted_from_provider IS NULL AND ${!servesDialIn(p)}
          AND (d.deleted_at IS NOT NULL OR EXISTS (
            SELECT FROM capybara.orgs o WHERE o.id = d.org_id AND o.deleted_at IS NOT NULL
          ))
      ) SELECT EXISTS (SELECT FROM removed) AS retired
    `.execute(this.db.db);
    if (!result.rows[0]?.retired) throw new SandboxLockLostError(id, "generation");
    this.log.info("device destroyed", { deviceId: id });
  }

  /** Due for suspension: made by this provider, running, and idle or running for too long. */
  private suspendDue(now: Date, plugin: string) {
    const lim = this.config.get().sandbox.limits;
    const idleBefore = new Date(now.getTime() - lim.suspendAfterIdleMinutes * 60_000);
    const runningBefore = new Date(now.getTime() - lim.maxRunningMinutes * 60_000);
    return (eb: ExpressionBuilder<KernelDatabase, "device_instances">) =>
      eb.and([
        eb("status", "=", "running"),
        eb("provider", "=", plugin),
        eb.or([eb("last_used_at", "<", idleBefore), eb("running_since", "<", runningBefore)]),
      ]);
  }

  /** The device was deleted, or its org was: the instance and the files go. */
  private deviceGone(
    eb: ExpressionBuilder<KernelDatabase, "device_instances">,
  ): Expression<SqlBool> {
    // org-filter: a sweep condition fragment (a deleted device of any org, correlated to the
    // instance row), run only by candidates(), inside its asPlatform
    return eb.and([
      eb.not(
        eb.exists(
          eb
            .selectFrom("devices")
            .select("devices.id")
            .whereRef("devices.id", "=", "device_instances.device_id")
            .whereRef("devices.org_id", "=", "device_instances.org_id")
            .where("devices.kubernetes_lost_allocation_id", "is not", null),
        ),
      ),
      eb.or([
        eb.exists(
          eb
            .selectFrom("devices")
            .select("devices.id")
            .whereRef("devices.id", "=", "device_instances.device_id")
            .where("devices.deleted_at", "is not", null),
        ),
        eb.exists(
          eb
            .selectFrom("orgs")
            .select("orgs.id")
            .whereRef("orgs.id", "=", "device_instances.org_id")
            .where("orgs.deleted_at", "is not", null),
        ),
      ]),
    ]);
  }

  /** Due for instance destruction: an instance (or a create in progress) unused for too long. */
  private instanceDue(now: Date) {
    const days = this.config.get().sandbox.limits.destroyAfterInactiveDays;
    const before = new Date(now.getTime() - days * 24 * 3_600_000);
    return (eb: ExpressionBuilder<KernelDatabase, "device_instances">) =>
      eb.and([
        eb("status", "in", ["creating", "running", "suspended"]),
        eb("last_used_at", "<", before),
      ]);
  }
}

/**
 * `p` with every provider call run in `orgId`'s scope. A sweep reads its candidates across every
 * org (the platform scope), then calls each device's provider in that device's org: an isolated
 * device point refuses a call whose ambient scope is not the bound device's org.
 */
function inOrgScope(p: DeviceProviderEntry, orgId: string): DeviceProviderEntry {
  const impl = new Proxy(p.impl, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      return typeof value === "function"
        ? (...args: unknown[]) => withOrgScope(orgId, () => value.apply(target, args))
        : value;
    },
  });
  return { ...p, impl };
}
