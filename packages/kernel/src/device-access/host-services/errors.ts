import {
  DeviceAccessError,
  type DeviceConsentRefusalDetails,
  type Logger,
} from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import type { DeviceServiceMethods } from "../../sandbox/sandbox.service.js";
import { mapSandboxError } from "../../tools/builtins/sandbox/common.js";

/** The audit action of a host service start (local agents spec, call 4). */
export const HOST_SERVICE_STARTED_ACTION = "device.host_service.started";

/** What a tool call by anyone but the conversation's owner is refused with. */
export const HOST_NOT_OWNER_TEXT =
  "Host services only run for the conversation's owner, on their own personal device.";

/** The reported ceiling only restricts starts. A server decision is also required. */
export const HOST_CONSENT_DISABLED_TEXT =
  "Host services are disabled on this device. Ask its owner to review the local setting.";

export const HOST_CONSENT_GENERIC_TEXT = "Review this service in device settings.";

/**
 * The holder of a person-scoped use of the device (a page action before any conversation): no
 * conversation holds it, and the use is silent (nothing it causes is marked seen).
 */
export const PERSON_SCOPE_HOLDER = "device-owner";

/**
 * The budget of a person-scoped ensure or stop includes the relay round trip.
 *
 * Person handle contract: a person handle is checked once, at entry. A person-scoped call then
 * runs on its own `AbortSignal.timeout(PERSON_SCOPE_TIMEOUT_MS)`, and the placement lock waits on
 * that signal, independent of the page action or query handler's signal: the handler may return
 * (and its handle be revoked) while the start goes on, and the start still records its placement
 * and its audit row. A new call through a revoked handle is refused.
 *
 * A tool-scoped call runs on the tool call's signal (`ToolSpec.timeoutMs`, `tools.timeoutMs` by
 * default, 60 s): a tool that starts host services must declare `timeoutMs` of at least 120 s, or
 * a first start waiting on the owner's dialog is cut. Such a timeout falls inside
 * `whileDeviceStarting`, so the model gets the pipeline's "still starting" text (retry, and tell
 * the user when the tool's time limit is too short), never a bare timeout.
 */
export const PERSON_SCOPE_TIMEOUT_MS = 120_000;

/** What a person-scoped request adds to its own `timeoutMs` (the device's round trip). */
export const PERSON_REQUEST_SLACK_MS = 30_000;

/** The budget of one owed stop's delivery in `HostServiceAccess.deliverOwedStops`. */
export const STOP_JOB_DEVICE_TIMEOUT_MS = 60_000;

/** The lifetime of a placement lock without renewal (renewed while held). */
export const PLACEMENT_LOCK_TTL_MS = 30_000;

/**
 * How long a start, stop or delivery waits for another one of the same placement: past a start
 * that holds it for its whole budget ({@link PERSON_SCOPE_TIMEOUT_MS}, a 90 s dialog included).
 */
export const PLACEMENT_LOCK_WAIT_MS = 150_000;

/** The lock of one placement (no `:`; `LockService` adds its prefix). */
export const placementLockKey = (deviceId: string, extension: string, service: string): string =>
  `host-service-${deviceId}-${extension}-${service}`;

export function consentDetailsOf(e: unknown): DeviceConsentRefusalDetails | undefined {
  const reason = (e as { details?: { reason?: unknown } } | null)?.details?.reason;
  return reason === "disabled" || reason === "unreadable" ? { reason } : undefined;
}

export function hostConsentText(
  details: DeviceConsentRefusalDetails | undefined,
  _serviceId: string,
): string {
  return details?.reason === "disabled" ? HOST_CONSENT_DISABLED_TEXT : HOST_CONSENT_GENERIC_TEXT;
}

export function ensureOf(
  p: DeviceServiceMethods,
): NonNullable<DeviceServiceMethods["ensureService"]> {
  return p.ensureService as NonNullable<DeviceServiceMethods["ensureService"]>;
}

/** Refuses a provider without the device service methods before the device is touched. */
export function requireHostServices(p: DeviceServiceMethods): void {
  if (!p.ensureService || !p.stopHostService || !p.serviceRequest)
    throw new DeviceAccessError(
      "capability_missing",
      "This device's provider cannot run device services, so it cannot run host services.",
    );
}

/**
 * A provider's `DeviceAccessError` with `code`, matched by name and code, never `instanceof`: a
 * provider may carry its own SDK copy (`host_consent_missing`: the owner has not allowed the
 * service; `capability_missing`: the provider cannot run device services).
 */
export function isProviderRefusal(
  e: unknown,
  code: "host_consent_missing" | "capability_missing",
): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { name?: unknown }).name === "DeviceAccessError" &&
    (e as { code?: unknown }).code === code
  );
}

export function hostKeyRevoked(extension: string, service: string): DeviceAccessError {
  return new DeviceAccessError(
    "capability_missing",
    `The platform revoked the host service ${service} for this revision of ${extension}; a super admin can restore it.`,
  );
}

export function hostKeyDropped(extension: string, service: string): DeviceAccessError {
  return new DeviceAccessError(
    "capability_missing",
    `The approved revision of ${extension} does not run the host service ${service}; this older revision is being replaced.`,
  );
}

export function notEnabled(extension: string): DeviceAccessError {
  return new DeviceAccessError(
    "capability_missing",
    `The extension ${extension} is not enabled in the organization.`,
  );
}

export function notPersonal(cause?: unknown): DeviceAccessError {
  return new DeviceAccessError(
    "not_personal_device",
    "Host services run only on the person's own personal device; this device is not theirs.",
    cause === undefined ? undefined : { cause },
  );
}

/** The device resolution's API errors as the extension's refusal codes (as `ctx.deviceAccess`). */
export function deviceRefusal(e: unknown, log: Pick<Logger, "warn">): unknown {
  if (e instanceof ApiError) {
    if (e.code === "device.not_found" || e.code === "sandbox.unavailable")
      return new DeviceAccessError("no_device", e.message, { cause: e });
    if (e.code === "device.unavailable")
      return new DeviceAccessError("provider_unavailable", e.message, { cause: e });
  }
  return mapSandboxError(e, log);
}
