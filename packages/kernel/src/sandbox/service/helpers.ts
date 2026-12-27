import {
  DeviceAccessError,
  type DeviceFence,
  type DeviceProvider,
  isDeviceOfflineError,
  isDialInAnswerTimeoutError,
  isFileSystemGoneError,
  isSandboxGoneError,
  isSandboxOperationOutcomeUnknownError,
  isSandboxScopeDeniedError,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import type { KernelConfig } from "../../config/schema.js";
import { ApiError } from "../../errors.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import type { LeaseHandle } from "../../infra/lock/lock.service.js";
import type { KernelLogger } from "../../log.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import { type SandboxLease, sandboxBusy } from "../leases.js";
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
  readInstanceLimits,
  sameAppliedCoverage,
} from "../modes.js";
import type { NetworkNotSentError } from "../network-republish.js";
import type { OperationFailureKind, RevokedIncarnation } from "../operation-intents.js";
import type { DeviceProviderEntry } from "../providers.js";
import { isDeviceRequestNotSent } from "../request-not-sent.js";
import { SandboxProviderUnreachableError } from "../unreachable.js";
import {
  type DeferredNotice,
  type DeviceLimitsState,
  type DeviceServiceMethods,
  type Fence,
  type Instance,
  type Row,
  SWEEP_OP_TIMEOUT_MS,
} from "./types.js";

/**
 * The recorded kind of a definite pre-effect refusal: `not_sent` for a request refused before it
 * was sent (`isDeviceRequestNotSent`; checked before `denied`, which it subclasses), else
 * `denied` or `unsupported`.
 */
export function failureKindOf(error: Error): OperationFailureKind {
  if (isDeviceRequestNotSent(error)) return "not_sent";
  if (isSandboxScopeDeniedError(error)) return "denied";
  return "unsupported";
}

/**
 * A provider found the instance gone before it sent the request (#643): a
 * `DeviceRequestNotSentError` whose `cause` is a `SandboxGoneError`. Nothing ran, so the operation
 * is a definite `not_sent` failure, and the instance is rebuilt like any gone one.
 */
export const goneBeforeSent = (error: unknown): boolean =>
  isDeviceRequestNotSent(error) && isSandboxGoneError((error as { cause?: unknown }).cause);

export const noticeKey = (deviceId: string, holder: string): string =>
  `capk:sandbox-notice:${deviceId}:${holder}`;

/** A stored {@link DeferredNotice}, or null (none, or not one). */
export function parseDeferred(raw: string | null): DeferredNotice | null {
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

/** Tokens are assigned only by the kernel. They are never part of durable instance identity. */
export function bareHandle({ networkFence: _ignored, ...handle }: SandboxHandle): SandboxHandle {
  return handle;
}

/**
 * Republish refusals a consumed operation settled as `not_sent`:
 * the use republishes and answers that nothing ran, never retrying the identity in place.
 */
export const consumedRefusals = new WeakSet<NetworkNotSentError>();

export function forDispatch(handle: SandboxHandle, generation: number): SandboxHandle {
  return { ...handle, networkFence: { token: generation } };
}

export function unsupportedNetwork(p: DeviceProviderEntry, want: DeviceLimits): boolean {
  const { owner, egressAllowlist } = p.impl.declarations;
  return !owner && !egressAllowlist && want.network.kind === "allowlist";
}

export function publishedLimits(want: DeviceLimits, fence: Fence) {
  // The fenced write that records success commits this generation.
  return instanceLimitsJson(appliedOf(want), undefined, undefined, fence.gen + 1);
}

export function confirmedPublication(
  row: Pick<Row, "instance_limits" | "generation">,
): number | undefined {
  const rec = readInstanceLimits(row.instance_limits);
  return rec.pending || rec.unapplied ? undefined : networkGeneration(row);
}

export function uncertainResume(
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
export function narrowing(row: Row, want: DeviceLimits): boolean {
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

/**
 * The token a lifecycle call carries (device update fencing design §3.2): the generation this
 * holder's own last fenced write committed; null without a fence (nothing to compare).
 */
export const tokenOf = (fence: Fence | null): DeviceFence | null =>
  fence === null ? null : { token: fence.gen };

export function serviceMethodsOf(impl: DeviceProvider): DeviceServiceMethods {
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

/** A stream hold seen as the shared lease a bound isolated call expects (token, signal). */
export function streamHoldLease(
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

export const streamUnavailable = (
  message = "The device is not running; use a device tool first to start it, then open the stream again.",
): DeviceAccessError => new DeviceAccessError("provider_unavailable", message);

export function mustApply(
  row: Pick<Row, "generation" | "instance_limits">,
  want: AppliedLimits,
): boolean {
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

/** The signal of one provider call in maintenance: aborted on timeout or when the lease is lost. */
// abort-any(rare): once per sandbox maintenance or lifecycle operation
export const opSignal = (lease: SandboxLease): AbortSignal =>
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
 * for its owner first (`SandboxService.ensureRunningForOwner`), so this is an instance that
 * stopped in between (idle suspension) or one that could not be started; retrying starts it.
 */
export const deviceNotRunning = (): ApiError =>
  new ApiError(
    "device.not_running",
    "The device stopped before it could be read. Try again; it will be started first.",
  );

export const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException("This operation was aborted", "AbortError");

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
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
export async function inPool<T>(
  items: T[],
  limit: number,
  fn: (x: T) => Promise<void>,
): Promise<void> {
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
 * Lifecycle work on an instance row runs only with the row's own provider (a device is bound to
 * its provider for life; an instance row of another provider is never written by this kernel).
 */
export function assertOwnRow(row: Row, p: DeviceProviderEntry): void {
  if (row.provider !== null && row.provider !== p.plugin) {
    throw new Error(
      `device ${row.device_id}: its instance row belongs to ${row.provider}, not ${p.plugin}`,
    );
  }
}

/** The {@link RevokedIncarnation} of an instance row. */
export function incarnationOf(row: Row): RevokedIncarnation {
  return { provider: row.provider ?? "", generation: String(row.created_at.getTime()) };
}

/**
 * `p` with every provider call run in `orgId`'s scope. A sweep reads its candidates across every
 * org (the platform scope), then calls each device's provider in that device's org: an isolated
 * device point refuses a call whose ambient scope is not the bound device's org.
 */
export function inOrgScope(p: DeviceProviderEntry, orgId: string): DeviceProviderEntry {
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
