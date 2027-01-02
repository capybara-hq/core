import {
  isDeviceOfflineError,
  isDeviceRequestNotSent,
  isDialInAnswerTimeoutError,
  isFileSystemGoneError,
  isSandboxOperationOutcomeUnknownError,
  isSandboxScopeDeniedError,
  isSandboxWorkUnsettledError,
  type Logger,
  outsideSandboxConsentOf,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { DeviceProtocolError } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  OutsideExecSubjectMismatch,
  outsideExecMismatchToolError,
} from "../../../../background/launch.js";
import {
  ANONYMOUS_NO_DEVICE,
  type DeviceUnusableReason,
  NO_DEVICE,
} from "../../../../devices/conversation-devices.js";
import { COMPUTER_UNAVAILABLE } from "../../../../devices/conversation-policy.js";
import { ApiError } from "../../../../errors.js";
import { SandboxPathBusyError } from "../../../../sandbox/leases.js";
import {
  MANAGED_DEVICE_CONTEXT_FAILED_TEXT,
  MANAGED_DEVICE_CONTEXT_STALE_TEXT,
  MANAGED_DEVICE_CONTEXT_UNAVAILABLE_TEXT,
  ManagedDeviceContextFailed,
  ManagedDeviceContextStale,
  ManagedDeviceContextUnavailable,
} from "../../../../sandbox/managed-device-context.js";
import { networkNotSentText } from "../../../../sandbox/network-republish.js";
import { isEscalationGrantMissing } from "../../../../sandbox/operation-authority-types.js";
import { outsideSandboxConsentText } from "../../../../sandbox/outside-consent-text.js";
import {
  PermissionAdmissionUnavailable,
  type PermissionAvailabilityCause,
} from "../../../../sandbox/permission-availability.js";
import { isDeviceProgramRestarted } from "../../../../sandbox/request-not-sent.js";
import { SandboxLockLostError } from "../../../../sandbox/sandbox.service.js";
import {
  providerConnectionFailure,
  SandboxProviderUnreachableError,
} from "../../../../sandbox/unreachable.js";
import type { ToolListingScope } from "../../../registry.js";
import type { SandboxToolDeps } from "./types.js";

export { DEVICE_OF_ANOTHER_ACCOUNT_TEXT } from "../device-owner.js";
export { outsideSandboxConsentText, PermissionAdmissionUnavailable };

const BUSY_TEXT =
  "The device is busy: all its command slots are taken by commands of this or another conversation sharing it; wait for one to finish and retry.";
const NO_SANDBOX_TEXT =
  "No device provider is on in this organization; ask an org admin to switch one on, or do the task without the sandbox.";
/**
 * A conversation with no device while device providers are on in the org: its owner has no default
 * device and the org has no default device provider to make one.
 */
export const NO_DEVICE_TEXT =
  "This conversation has no device: its owner has no default device and the organization has no default device provider to make one. Ask the user to create a device on the devices page and start a new conversation on it, or ask an org admin to choose a default device provider; or do the task without the sandbox.";
/** The message the kernel reports for a sandbox tool call with no provider, minus its final period. */
export const SANDBOX_UNAVAILABLE_REASON = NO_SANDBOX_TEXT.slice(0, -1);

/** The error of a sandbox call with no device provider on in the org. */
export function noSandboxError(): ToolError {
  return new ToolError(NO_SANDBOX_TEXT);
}

const PATH_BUSY_TEXT =
  "Another sub-agent or another conversation on this device is writing this file; wait a moment and retry.";
const ANONYMOUS_TEXT =
  "The sandbox is not available to anonymous IM senders; do the task without the sandbox, or ask the person to link their account and start a new conversation.";
const ENV_NOT_FOUND_TEXT =
  "This conversation's device was deleted or its owner can no longer use it; ask the user to start a new conversation on another device.";
const ENV_FORBIDDEN_TEXT =
  "This conversation's owner may no longer use its device; ask the user to start a new conversation on a device they can use.";
/** A device whose provider does not serve its org now (`device.unavailable`): files kept. */
export const ENV_UNAVAILABLE_TEXT =
  "This conversation's device runs on a device provider that is off in this organization or not installed; its files are kept. Ask an org admin to switch the provider back on, or start a new conversation on another device.";
/**
 * The device's files are gone at its provider (`device.files_lost`): the devices page resets them
 * where the provider offers that; otherwise the device is set up again where its provider keeps
 * its files (a dial-in device: its machine signs in to it again).
 */
export const ENV_FILES_LOST_TEXT =
  "This device's files are gone. Ask the user to reset its files on the devices page, or, where its provider offers no reset, to set the device up again (for a device served by a machine: sign that machine in to it again), then retry.";
/** The cloud key that created the device was retired as dead (`device.engine_unauthorized`). */
export const ENV_ENGINE_UNAUTHORIZED_TEXT =
  "The cloud key that created this conversation's device no longer works, so the device cannot run again. Ask the user to delete it on the devices page and start a new conversation on another device.";
/**
 * A provider call that never connected (refused, unknown host, unreachable network): the request
 * did not reach the provider, so the call did nothing in the sandbox.
 */
export const SANDBOX_UNREACHABLE_TEXT =
  "The sandbox provider can't be reached (the connection failed), so this call did nothing in the sandbox; retrying won't help until a super admin checks the sandbox extension's configuration (Admin console → Plugins → its extension page). Continue without the sandbox, or ask the person to have a super admin check it.";
/** A provider connection that broke during the call: the provider may have acted before it broke. */
export const SANDBOX_CONNECTION_DROPPED_TEXT =
  "The connection to the sandbox provider broke during this call, so it may or may not have taken effect; check the sandbox state before retrying. If it fails again, continue without the sandbox and ask the person to have a super admin check the sandbox extension's configuration (Admin console → Plugins → its extension page).";
/** A dial-in device whose machine is not connected (`device.offline`, the SDK's offline error). */
export const DEVICE_OFFLINE_TEXT =
  "The machine serving this device is offline. Ask the person to connect it again, or to start a new conversation on another device.";
const DEVICE_OUTDATED_TEXT =
  "The machine serving this device runs an outdated device program. Ask the person to update it on that machine and connect it again.";
const DEVICE_REVOKED_TEXT =
  "The machine serving this device was disconnected. Ask the person to sign that machine in to this device again, or to start a new conversation on another device.";
const deviceProtocolText = (detail: string): string =>
  `The machine serving this device sent an answer the platform cannot read (${detail}). Ask the person to update the device program on that machine, then retry.`;
/**
 * A cloud provider refused the device's open public network (`sandbox.open_network_refused`): the
 * fixed text, never the provider's own message (it may name its settings).
 */
export const SANDBOX_OPEN_NETWORK_REFUSED_TEXT =
  "The provider refused open public network access, so nothing ran. Ask an org admin to restrict the public network to an allowlist or a super admin to provide a compatible device provider. Continue without the sandbox meanwhile.";
/** A cloud provider failed to create the device's sandbox otherwise (`sandbox.create_failed`). */
export const SANDBOX_CREATE_FAILED_TEXT =
  "The cloud sandbox provider could not create this device's sandbox, so nothing ran in it. Retry once; if it fails again, continue without the sandbox and ask the person to have a super admin check the sandbox extension's settings (Admin console → Plugins → its extension page).";
const LOCK_LOST_TEXT =
  "The sandbox operation was interrupted because the sandbox lock was lost; check the sandbox state and retry.";
const PROVIDER_PAUSED_TEXT =
  "The platform has paused new devices. Ask a super admin to resume a device provider.";

/**
 * The device does not allow running outside the sandbox (`device.outside_sandbox_not_allowed`).
 */
export const OUTSIDE_SANDBOX_CEILING_TOOL_TEXT =
  "This device does not allow running commands outside the sandbox, so nothing ran. Run the command inside the sandbox, or ask the device's owner whether its provider can allow it.";
/**
 * A managed operation outside the admitted scope (`SandboxScopeDeniedError`): fixed text, never
 * the refusal's own message (a provider may write it).
 */
export const SCOPE_DENIED_TOOL_TEXT =
  "This operation reaches outside the scope this conversation has on the device (a path outside the directories it may read or write, or a host it may not reach), so it did not run. Keep the call inside the working directory and the directories already granted, or ask the user to grant the directory, then retry.";

/** An approved sandbox escalation whose grant no longer matches at admission (nothing ran). */
export const ESCALATION_GRANT_MISSING_TEXT =
  'This Bash call was approved to run outside the sandbox, but the approval no longer matches: the device, its outside-sandbox setting or this conversation\'s permission scope changed since it was approved, so it did not run. Call Bash again with sandbox: "escalated" and a justification to ask again, or call it without sandbox to run it inside the sandbox.';
/** {@link ESCALATION_GRANT_MISSING_TEXT} as the reason of a refused background start. */
export const ESCALATION_GRANT_MISSING_LAUNCH_WHY =
  'its approval to run outside the sandbox no longer matches (the device, its outside-sandbox setting or the permission scope changed since it was approved); call Bash again with sandbox: "escalated" and a justification to ask again';
/** A request the machine never got: it reconnected, or its instance was gone, before it was sent. */
export const DEVICE_REQUEST_NOT_SENT_TOOL_TEXT =
  "The device's machine reconnected or changed before this operation was sent, so nothing ran. Retry the tool call.";
/** Earlier work on the device blocks a new operation (`SandboxWorkUnsettledError`). */
export const WORK_UNSETTLED_TOOL_TEXT =
  "Earlier work on this device has not settled yet, so nothing ran. Retry in a moment; if it keeps happening, ask the device's owner to stop the device's background tasks or restart its device program.";

/**
 * Admission's refusal on a device without permission-scoped operations
 * ({@link PermissionAdmissionUnavailable}): rendered from the cause, never from a provider's text.
 */
export function admissionUnavailableText(cause: PermissionAvailabilityCause): string {
  if (cause.kind === "provider-outdated")
    return `This device's sandbox plugin (${cause.plugin} ${cause.version}) cannot run device tools under a permission profile, so nothing ran. A super admin updates the plugin on the Plugins page; until then, continue without the device, or ask the user to start a new conversation on another device.`;
  return "This device's runtime cannot enforce its sandbox, so nothing ran. Ask the device's owner to update its device program (or a super admin to update its device plugin), or continue without the device.";
}

/**
 * A device refused an operation scope as invalid (`SandboxScopeValidationError`): the kernel only
 * sends scopes it validated, so this is a kernel invariant break (or a skewed device), never the
 * model's doing; whether anything ran is not proven.
 */
export const SCOPE_INVALID_TOOL_TEXT =
  "The device refused this operation as malformed, which points to a problem in the platform itself, not in the request. Tell the user the device rejected the operation and that it should be reported; do not retry it unchanged.";
/**
 * A device request whose machine came back as a new run of its device program before answering
 * (`DeviceProgramRestartedError`, also as the cause of an unknown outcome): its result is lost.
 */
export const DEVICE_PROGRAM_RESTARTED_TOOL_TEXT =
  "The device program restarted on the machine serving this device while this operation was in progress, so its result is lost and whether it ran, or how far, is unknown. Check the device's state (for example with Read, Glob or TaskList), then run it again if it is still needed; do not repeat an operation that must not run twice.";
/** A managed operation whose outcome could not be confirmed (`SandboxOperationOutcomeUnknownError`). */
export const OUTCOME_UNKNOWN_TOOL_TEXT =
  "The device may or may not have run this operation: its outcome could not be confirmed. Check the device's state (for example with Read, Glob or TaskList) before retrying, and do not repeat an operation that must not run twice.";

/** The provider connection failure behind an unknown outcome, with the raw error to log. */
function unreachableCause(
  cause: unknown,
): { failure: "connect" | "dropped"; err: unknown } | undefined {
  if (cause instanceof SandboxProviderUnreachableError)
    return { failure: cause.failure, err: cause.cause };
  const failure = providerConnectionFailure(cause);
  return failure ? { failure, err: cause } : undefined;
}

function mapManagedContextAndOutcomeError(
  e: unknown,
  log: Pick<Logger, "warn"> | undefined,
): ToolError | undefined {
  if (e instanceof ManagedDeviceContextStale)
    return new ToolError(MANAGED_DEVICE_CONTEXT_STALE_TEXT, { kind: "unavailable" });
  if (e instanceof ManagedDeviceContextUnavailable)
    return new ToolError(MANAGED_DEVICE_CONTEXT_UNAVAILABLE_TEXT, { kind: "unavailable" });
  if (e instanceof ManagedDeviceContextFailed)
    return new ToolError(MANAGED_DEVICE_CONTEXT_FAILED_TEXT, { kind: "unavailable" });
  // the machine came back as a new program run: the request's result can never arrive
  if (isDeviceProgramRestarted(e)) {
    log?.warn("device program restarted before answering", { err: e, outcome: "unknown" });
    return new ToolError(DEVICE_PROGRAM_RESTARTED_TOOL_TEXT, { kind: "unavailable" });
  }
  // the managed route's typed refusals (unknown first: it never proves the operation had no effect)
  if (isSandboxOperationOutcomeUnknownError(e)) {
    // the provider could not be reached after the durable dispatch: the ledger keeps the outcome
    // unknown, the model gets the actionable connection text (a connection never made did
    // nothing; a broken one may have acted)
    const unreachable = unreachableCause((e as { cause?: unknown }).cause);
    if (unreachable) {
      log?.warn("sandbox provider unreachable", { ...unreachable, outcome: "unknown" });
      if (unreachable.failure === "connect")
        return new ToolError(SANDBOX_UNREACHABLE_TEXT, { kind: "unavailable" });
      return new ToolError(SANDBOX_CONNECTION_DROPPED_TEXT, { kind: "unavailable" });
    }
    log?.warn("sandbox operation outcome unknown", { err: e });
    return new ToolError(OUTCOME_UNKNOWN_TOOL_TEXT, { kind: "unavailable" });
  }
  // a connected dial-in machine that never answered (the relay's give-up): it may have acted
  if (isDialInAnswerTimeoutError(e)) {
    log?.warn("dial-in machine did not answer in time", { err: e });
    return new ToolError(OUTCOME_UNKNOWN_TOOL_TEXT, { kind: "unavailable" });
  }
  return undefined;
}

function mapScopeAndConsentError(
  e: unknown,
  log: Pick<Logger, "warn"> | undefined,
): ToolError | undefined {
  // a dial-in provider's machine is not connected (the SDK's error, from any provider)
  if (isDeviceOfflineError(e)) return new ToolError(DEVICE_OFFLINE_TEXT);
  // the device's network had to be published again (#2312 C4b): nothing ran, its own text
  const network = networkNotSentText(e);
  if (network !== undefined) return new ToolError(network, { kind: "unavailable" });
  // kernel-typed, before the scope refusal it extends: nothing was sent, a retry is safe
  if (isDeviceRequestNotSent(e))
    return new ToolError(DEVICE_REQUEST_NOT_SENT_TOOL_TEXT, { kind: "unavailable" });
  if (isEscalationGrantMissing(e)) {
    log?.warn("sandbox escalation grant no longer matches", { err: e });
    return new ToolError(ESCALATION_GRANT_MISSING_TEXT);
  }
  // the machine's owner has not allowed an approved outside-sandbox call (yet): a scope denial
  // whose message head names the reason, before the generic scope text
  if (e instanceof OutsideExecSubjectMismatch) return outsideExecMismatchToolError();
  const consent = outsideSandboxConsentOf(e);
  if (consent) {
    log?.warn("outside-sandbox call refused for the machine owner's consent", { err: e });
    return new ToolError(outsideSandboxConsentText(consent));
  }
  if (isSandboxScopeDeniedError(e) && !(e instanceof PermissionAdmissionUnavailable)) {
    log?.warn("sandbox operation outside its scope", { err: e });
    return new ToolError(SCOPE_DENIED_TOOL_TEXT);
  }
  // admission's own refusal and the unsettled refusal before the device's refusal they extend
  if (e instanceof PermissionAdmissionUnavailable) {
    log?.warn("device work refused: the device cannot run permission-scoped operations", {
      err: e,
    });
    return new ToolError(admissionUnavailableText(e.cause));
  }
  if (isSandboxWorkUnsettledError(e)) {
    log?.warn("device refused: earlier work is not settled", { err: e });
    return new ToolError(WORK_UNSETTLED_TOOL_TEXT);
  }
  return undefined;
}

function mapDeviceApiError(e: ApiError): ToolError | undefined {
  const detail = e.details?.[0] as { reason?: unknown } | undefined;
  if (e.code === "device.not_found") return new ToolError(ENV_NOT_FOUND_TEXT);
  if (e.code === "device.forbidden" && detail?.reason === "machine_revoked") {
    return new ToolError(DEVICE_REVOKED_TEXT);
  }
  if (e.code === "device.forbidden") return new ToolError(ENV_FORBIDDEN_TEXT);
  if (e.code === "device.provider_no_allowlist") {
    return new ToolError(
      "This device provider cannot enforce the organization's network allowlist. Use a device that supports allowlists or ask an org admin to review the device network settings.",
      { kind: "unavailable" },
    );
  }
  if (e.code === "device.unavailable") return new ToolError(ENV_UNAVAILABLE_TEXT);
  if (e.code === "device.files_lost") return new ToolError(ENV_FILES_LOST_TEXT);
  if (e.code === "device.engine_unauthorized") {
    return new ToolError(ENV_ENGINE_UNAUTHORIZED_TEXT, { kind: "unavailable" });
  }
  if (e.code === "device.offline") return new ToolError(DEVICE_OFFLINE_TEXT);
  if (e.code === "device.program_outdated") return new ToolError(DEVICE_OUTDATED_TEXT);
  if (e.code === "device.outside_sandbox_not_allowed") {
    return new ToolError(OUTSIDE_SANDBOX_CEILING_TOOL_TEXT);
  }
  return undefined;
}

function mapApiError(e: ApiError): ToolError | undefined {
  if (e.code === "sandbox.provider_paused") return new ToolError(PROVIDER_PAUSED_TEXT);
  if (e.code === "sandbox.busy") return new ToolError(BUSY_TEXT);
  if (e.code === "sandbox.unavailable") {
    const reason = (e.details?.[0] as { reason?: unknown } | undefined)?.reason;
    if (reason === ANONYMOUS_NO_DEVICE) return new ToolError(ANONYMOUS_TEXT);
    if (reason === NO_DEVICE) return new ToolError(NO_DEVICE_TEXT);
    return new ToolError(NO_SANDBOX_TEXT);
  }
  if (e.code === "sandbox.open_network_refused") {
    return new ToolError(SANDBOX_OPEN_NETWORK_REFUSED_TEXT);
  }
  if (e.code === "sandbox.create_failed") return new ToolError(SANDBOX_CREATE_FAILED_TEXT);
  return mapDeviceApiError(e);
}

/**
 * Sandbox service errors -> actionable text for the model; anything else is returned unchanged
 * (the pipeline reports a generic tool failure). A provider that cannot be reached becomes a
 * fixed text (providers never write model-visible text) with `kind: "unavailable"`, and its raw
 * error is logged to `log` as a warning (the pipeline logs only errors it did not get as a
 * `ToolError`).
 */
export function mapSandboxError(e: unknown, log: Pick<Logger, "warn"> | undefined): unknown {
  const managed = mapManagedContextAndOutcomeError(e, log);
  if (managed) return managed;
  const scoped = mapScopeAndConsentError(e, log);
  if (scoped) return scoped;
  if (e instanceof SandboxProviderUnreachableError) {
    log?.warn("sandbox provider unreachable", { failure: e.failure, err: e.cause });
    if (e.failure === "connect") {
      return new ToolError(SANDBOX_UNREACHABLE_TEXT, { kind: "unavailable" });
    }
    return new ToolError(SANDBOX_CONNECTION_DROPPED_TEXT, { kind: "unavailable" });
  }
  if (e instanceof ApiError) {
    const mapped = mapApiError(e);
    if (mapped) return mapped;
  }
  // an operation outside the sandbox service's own mapping (it records lost files itself)
  if (isFileSystemGoneError(e)) return new ToolError(ENV_FILES_LOST_TEXT);
  if (e instanceof DeviceProtocolError) return new ToolError(deviceProtocolText(e.message));
  if (e instanceof SandboxLockLostError) return new ToolError(LOCK_LOST_TEXT);
  if (e instanceof SandboxPathBusyError) return new ToolError(PATH_BUSY_TEXT);
  return e;
}

/**
 * Whether a sandbox tool call of the conversation tree rooted at `conversationId` can run
 * (ruling R8): the conversation's device (an unbound one: the device it would bind to) has its
 * provider on in the org. Without a conversation: some device provider is on in the org
 * (`ConversationDevices.usableNow`).
 */
export async function sandboxUsable(
  deps: Pick<SandboxToolDeps, "devices">,
  orgId: string,
  conversationId: string | undefined,
): Promise<boolean> {
  return deps.devices.usableNow ? deps.devices.usableNow(orgId, conversationId) : true;
}

/** The model-facing text of each {@link DeviceUnusableReason}. */
const UNUSABLE_TEXT: Record<DeviceUnusableReason, string> = {
  ...COMPUTER_UNAVAILABLE,
  "provider-off": ENV_UNAVAILABLE_TEXT,
  "provider-paused": PROVIDER_PAUSED_TEXT,
  "no-device": NO_DEVICE_TEXT,
  none: NO_SANDBOX_TEXT,
};

/**
 * Why a sandbox tool call of the tree rooted at `conversationId` cannot run, as model-facing text,
 * or null when it can (`ConversationDevices.unusableReason`): the conversation's device has
 * its provider off ({@link ENV_UNAVAILABLE_TEXT}), it has no device while providers are on
 * ({@link NO_DEVICE_TEXT}), or no device provider is on in the org ({@link NO_SANDBOX_TEXT}). A
 * stub with only `usableNow` reads a false answer as the last.
 */
export async function sandboxUnusableText(
  deps: Pick<SandboxToolDeps, "devices">,
  orgId: string,
  conversationId: string | undefined,
): Promise<string | null> {
  const reason = await sandboxUnusableReason(deps, orgId, conversationId);
  return reason === null ? null : UNUSABLE_TEXT[reason];
}

/**
 * The tool error of a call whose conversation's device cannot run ({@link sandboxUnusableText}),
 * or null when it can.
 */
export async function sandboxUnusableError(
  deps: Pick<SandboxToolDeps, "devices">,
  orgId: string,
  conversationId: string | undefined,
): Promise<ToolError | null> {
  const reason = await sandboxUnusableReason(deps, orgId, conversationId);
  if (reason === null) return null;
  if (reason === "none") return noSandboxError();
  if (reason === "provider-off") return new ToolError(ENV_UNAVAILABLE_TEXT);
  if (reason === "provider-paused") return new ToolError(PROVIDER_PAUSED_TEXT);
  if (reason === "no-device") return new ToolError(NO_DEVICE_TEXT);
  if (reason === "offline")
    return new ToolError(`${UNUSABLE_TEXT[reason]} Ask the user to reconnect it before retrying.`);
  return new ToolError(`${UNUSABLE_TEXT[reason]} Use tools that do not require a computer.`);
}

/** `ConversationDevices.unusableReason`, read from a stub's `usableNow` when it has only that. */
export async function sandboxUnusableReason(
  deps: Pick<SandboxToolDeps, "devices">,
  orgId: string,
  conversationId: string | undefined,
): Promise<DeviceUnusableReason | null> {
  if (deps.devices.unusableReason) return deps.devices.unusableReason(orgId, conversationId);
  return (await sandboxUsable(deps, orgId, conversationId)) ? null : "none";
}

/**
 * The reason the registry reports the sandbox tools unavailable with, or null when they can run
 * ({@link sandboxUnusableText}; the listing passes the root conversation of the run). An eval replay
 * lists them as available (`replay`: its calls are never executed). `memo` (one per listing)
 * makes every sandbox tool of a listing share one answer.
 */
export const unavailableWhenNoSandbox =
  (deps: Pick<SandboxToolDeps, "sandbox" | "devices">) =>
  async (ctx: ToolListingScope): Promise<string | null> => {
    if (ctx.replay === true) return null;
    const key = "sandboxUsable";
    let text = ctx.memo?.get(key) as Promise<string | null> | undefined;
    if (text === undefined) {
      text = sandboxUnusableText(deps, ctx.orgId, ctx.conversationId);
      ctx.memo?.set(key, text);
    }
    const t = await text;
    // the listing's reason has no final period
    return t === null ? null : t.slice(0, -1);
  };
