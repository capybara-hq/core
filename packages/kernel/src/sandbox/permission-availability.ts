import {
  type DeviceProvider,
  type SandboxPermissionSupport,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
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

/** Read models never provision or probe. Runtime activation will persist provenance-bound reports. */
export type PermissionAvailability =
  | { state: "supported"; report: SandboxPermissionSupport }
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

/**
 * Why a recorded runtime report cannot run permission-scoped work on its device, or null when it
 * can: the one rule admission's withheld scope and the people's view both apply (the "one
 * verdict" rule, B-16), the same for every provider. A runtime without a restricted mode and
 * without an instance boundary only runs outside its sandbox.
 */
export function runtimeReportVerdict(report: SandboxPermissionSupport): string | null {
  if (report.restricted === null && !(report.boundary === "instance" && !report.unavailableReason))
    return report.unavailableReason ?? "This device's runtime cannot enforce its sandbox";
  return null;
}

/**
 * The availability of device work as people see it (the HTTP views): a supported report that
 * {@link runtimeReportVerdict} refuses reads `unsupported` with the runtime cause, as admission
 * refuses it. Kernel readers keep the raw availability (its report decides the provider layer and
 * the kernel read route).
 */
export function deviceWorkAvailability(
  availability: PermissionAvailability,
): PermissionAvailability {
  if (availability.state !== "supported" || "declarations" in availability) return availability;
  const reason = runtimeReportVerdict(availability.report);
  return reason === null
    ? availability
    : { state: "unsupported", reason, cause: { kind: "runtime" } };
}
