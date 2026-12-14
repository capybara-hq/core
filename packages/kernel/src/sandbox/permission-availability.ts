import { type DeviceProvider, SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
/**
 * Why a device cannot run permission-scoped work, for people and for the kernel-rendered admission
 * text (ruling R9): an outdated sandbox provider plugin, or a runtime that cannot enforce the
 * sandbox. The recorded `permission_context` keeps only `{ state, reason }`.
 */
export type PermissionAvailabilityCause =
  | { kind: "provider-outdated"; plugin: string; version: string }
  | { kind: "runtime" };

/**
 * Admission's refusal of device work on a device that cannot run permission-scoped operations:
 * nothing was sent. It extends {@link SandboxScopeDeniedError} (and keeps its name), so
 * every check that treats that error as a definite refusal treats this one the same way; the
 * model's text is rendered from `cause` (`admissionUnavailableText`), never from the message,
 * which is the availability reason (a provider may write it). Exported to tools from
 * `tools/builtins/sandbox/common.ts`.
 */
export class PermissionAdmissionUnavailable extends SandboxScopeDeniedError {
  override readonly cause: PermissionAvailabilityCause;

  constructor(cause: PermissionAvailabilityCause, reason: string) {
    super(reason);
    this.cause = cause;
  }
}

/** Read models use loaded declarations without provisioning or probing. */
export type PermissionAvailability =
  | { state: "supported"; declarations: DeviceProvider["declarations"] }
  | { state: "unsupported"; reason: string; cause: PermissionAvailabilityCause }
  | { state: "unprobed"; reason: string };
export const unprobedPermissionAvailability = (): PermissionAvailability => ({
  state: "unprobed",
  reason: "Checked when this device starts",
});

/** Availability follows the loaded provider. No runtime capability probe. */
export function permissionAvailabilityFor(
  provider: { impl: DeviceProvider; plugin: string; version?: string } | undefined,
): PermissionAvailability {
  if (!provider)
    return {
      state: "unsupported",
      reason: "This device's sandbox provider is not available",
      cause: { kind: "runtime" },
    };
  return { state: "supported", declarations: provider.impl.declarations };
}

/** Work availability uses the same declarations as admission, without provisioning. */
export function deviceWorkAvailability(
  availability: PermissionAvailability,
): PermissionAvailability {
  return availability;
}
