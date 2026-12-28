import { isRecord } from "./parse-helpers.js";
import type { DeviceText } from "./report.js";

/**
 * The instance is definitely gone on the provider's side (container removed, E2B sandbox expired).
 * Work calls throw this error when they find the instance gone. The kernel then rebuilds it.
 * See {@link DeviceProvider.kill} for E2B cancellation after confirmed file system destruction.
 * A transient connection failure throws a plain error. A gone instance
 * found **before** the request reached the machine throws a {@link DeviceRequestNotSentError} with
 * this error as its `cause`: the call is then recorded as not started rather than as an unknown
 * outcome, and the instance is still rebuilt, so the call can be retried on it.
 */
export class SandboxGoneError extends Error {
  readonly sandboxGone = true as const;

  constructor(message: string, opts?: { cause?: unknown }) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "SandboxGoneError";
  }
}

/** Duck-typed check (not instanceof), so a plugin bundling another plugin-sdk copy still matches. */
export function isSandboxGoneError(e: unknown): e is SandboxGoneError {
  return (
    e instanceof Error &&
    e.name === "SandboxGoneError" &&
    (e as { sandboxGone?: unknown }).sandboxGone === true
  );
}

/**
 * A provider owns the retirement claim for this instance, but a paused legacy snapshot
 * needs a cold replacement on the same file system. Destruction remains unconfirmed.
 * Only a kernel already replacing this instance under its exclusive lease may proceed
 * to the authorized create. Preserve every pending stop until separately confirmed.
 */
export class DeviceReplacementRequiredError extends Error {
  readonly deviceReplacementRequired = true as const;

  constructor(message: string) {
    super(message);
    this.name = "DeviceReplacementRequiredError";
  }
}

/** Recognizes the error across SDK copies. It carries no authority to select a provider. */
export function isDeviceReplacementRequired(e: unknown): e is DeviceReplacementRequiredError {
  return (
    e instanceof Error &&
    e.name === "DeviceReplacementRequiredError" &&
    (e as { deviceReplacementRequired?: unknown }).deviceReplacementRequired === true
  );
}

/**
 * Earlier work on the device has not settled, so it refused to start a new call: a definite
 * refusal, nothing ran.
 */
export class SandboxWorkUnsettledError extends Error {
  readonly sandboxWorkUnsettled = true as const;

  constructor(message: string, opts?: ErrorOptions) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "SandboxWorkUnsettledError";
  }
}

/** Recognizes the name and tag across SDK copies without requiring this class's identity. */
export function isSandboxWorkUnsettledError(e: unknown): e is SandboxWorkUnsettledError {
  return (
    e instanceof Error &&
    e.name === "SandboxWorkUnsettledError" &&
    (e as { sandboxWorkUnsettled?: unknown }).sandboxWorkUnsettled === true
  );
}

/**
 * The call is outside its rules (a write outside `rules.writeRoots`, a path the device never
 * serves): a definite refusal, nothing ran.
 */
export class SandboxScopeDeniedError extends Error {
  readonly sandboxScopeDenied = true as const;

  constructor(message: string, opts?: ErrorOptions) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "SandboxScopeDeniedError";
  }
}

/** Recognizes the name and tag across SDK copies without requiring this class's identity. */
export function isSandboxScopeDeniedError(e: unknown): e is SandboxScopeDeniedError {
  return (
    e instanceof Error &&
    e.name === "SandboxScopeDeniedError" &&
    (e as { sandboxScopeDenied?: unknown }).sandboxScopeDenied === true
  );
}

/** The local maximum is disabled, or the machine cannot determine its value. */
export type OutsideSandboxConsentReason = "disabled" | "unreadable";
export interface OutsideSandboxConsentRefusal {
  reason: OutsideSandboxConsentReason;
}

/** A scope denial with a stable prefix for the kernel to recognize. */
export function outsideSandboxConsentMessage(
  refusal: OutsideSandboxConsentRefusal,
  text: string,
): string {
  return `outside_sandbox_refused[${refusal.reason}]: ${text}`;
}

/** Read only the machine's reason. The kernel supplies the message shown to the user. */
export function outsideSandboxConsentOf(e: unknown): OutsideSandboxConsentRefusal | undefined {
  if (!isSandboxScopeDeniedError(e)) return undefined;
  const reason = /^outside_sandbox_refused\[(disabled|unreadable)\]: /.exec(e.message)?.[1];
  return reason === "disabled" || reason === "unreadable" ? { reason } : undefined;
}

/**
 * A request refused because the machine's connection changed before it was sent: the request
 * never reached the machine, so it ran nothing. A scope refusal (it keeps that error's name, so
 * every scope check treats it as the definite pre-effect failure it is) that the kernel records as
 * `not_sent`, never as an unknown outcome ({@link isDeviceRequestNotSent}).
 *
 * A provider throws it too when it finds the instance gone before contacting the machine, with a
 * {@link SandboxGoneError} as its `cause`: nothing ran, and the kernel also rebuilds the instance
 * so a retry of the call runs on the new one. A gone instance found after the request was sent is
 * a bare `SandboxGoneError` (its outcome is unknown).
 */
export class DeviceRequestNotSentError extends SandboxScopeDeniedError {
  readonly notSent = true as const;
}

/** Recognizes {@link DeviceRequestNotSentError} by its scope refusal's name and tags, across SDK copies. */
export function isDeviceRequestNotSent(e: unknown): boolean {
  return isSandboxScopeDeniedError(e) && (e as { notSent?: unknown }).notSent === true;
}

/**
 * The request reached the provider but its outcome is unknown (the relay was lost mid-call).
 * Never retried automatically: the kernel settles it by the tag's status
 * ({@link DeviceProvider.backgroundStatus}).
 */
export class SandboxOperationOutcomeUnknownError extends Error {
  readonly sandboxOperationOutcomeUnknown = true as const;

  constructor(message: string, opts?: ErrorOptions) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "SandboxOperationOutcomeUnknownError";
  }
}

/** Recognizes unknown outcomes across SDK copies; an unknown outcome is not a gone instance. */
export function isSandboxOperationOutcomeUnknownError(
  e: unknown,
): e is SandboxOperationOutcomeUnknownError {
  return (
    e instanceof Error &&
    e.name === "SandboxOperationOutcomeUnknownError" &&
    (e as { sandboxOperationOutcomeUnknown?: unknown }).sandboxOperationOutcomeUnknown === true
  );
}

/**
 * Thrown by a lifecycle or network publication call whose {@link DeviceFence} token is lower than one the instance
 * already applied: the caller is a stale holder, and nothing was changed. The kernel handles it as
 * a lost lease (never as a reason to recreate). `current` is the token the instance holds, when the
 * provider knows it.
 */
export class StaleFenceError extends Error {
  readonly staleFence = true as const;
  readonly current: number | undefined;

  constructor(message: string, opts?: { cause?: unknown; current?: number }) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "StaleFenceError";
    this.current = opts?.current;
  }
}

/** Duck-typed check (not instanceof), so a plugin bundling another plugin-sdk copy still matches. */
export function isStaleFenceError(e: unknown): e is StaleFenceError {
  return (
    e instanceof Error &&
    e.name === "StaleFenceError" &&
    (e as { staleFence?: unknown }).staleFence === true
  );
}

/**
 * The file system is definitely gone on the provider's side (volume removed, E2B sandbox killed).
 * `create` throws it instead of attaching the instance to a new, empty file system; the kernel then
 * reports the device's files as lost rather than handing out a silently empty workspace.
 */
export class FileSystemGoneError extends Error {
  readonly fileSystemGone = true as const;

  constructor(message: string, opts?: { cause?: unknown }) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "FileSystemGoneError";
  }
}

/** Duck-typed check (not instanceof), so a plugin bundling another plugin-sdk copy still matches. */
export function isFileSystemGoneError(e: unknown): e is FileSystemGoneError {
  return (
    e instanceof Error &&
    e.name === "FileSystemGoneError" &&
    (e as { fileSystemGone?: unknown }).fileSystemGone === true
  );
}

/**
 * The provider refuses a project directory (`projects` operations: it lies where the provider
 * will not serve, for example another connection's directory). `reason` is shown to the person.
 * The kernel answers it as `device.project_refused` (422).
 */
export class ProjectPathRefusedError extends Error {
  readonly projectPathRefused = true as const;
  readonly reason: DeviceText;

  constructor(reason: DeviceText, opts?: { cause?: unknown }) {
    super(reason.en, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "ProjectPathRefusedError";
    this.reason = reason;
  }
}

/** Duck-typed check (not instanceof), so a plugin bundling another plugin-sdk copy still matches. */
export function isProjectPathRefusedError(e: unknown): e is ProjectPathRefusedError {
  return (
    e instanceof Error &&
    e.name === "ProjectPathRefusedError" &&
    (e as { projectPathRefused?: unknown }).projectPathRefused === true &&
    isRecord((e as { reason?: unknown }).reason)
  );
}
