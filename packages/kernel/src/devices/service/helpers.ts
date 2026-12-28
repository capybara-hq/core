import type { DeviceReport } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { cancelDeviceProposals, UnverifiableDecision } from "../../dial-in/relogin-ownership.js";
import { ApiError } from "../../errors.js";
import type { PersonRef } from "../../identity/account-avatar.js";
import type { DeviceLimits } from "../../sandbox/modes.js";
import type { DeviceProviderEntry } from "../../sandbox/providers.js";
import type { DeviceLimitsState } from "../../sandbox/sandbox.service.js";
import type {
  DeviceNetworkChangeVia,
  DeviceNetworkSetting,
  DeviceSandboxView,
  DeviceSettingChangeView,
} from "./types.js";

export const isUniqueViolation = (e: unknown, constraint: string): boolean =>
  typeof e === "object" &&
  e !== null &&
  (e as { code?: unknown }).code === "23505" &&
  (e as { constraint?: unknown }).constraint === constraint;

/** The names of `on`, for a refusal's message; a hint when there are none. */
const providerChoices = (on: DeviceProviderEntry[]): string =>
  on.length > 0
    ? on.map((e) => e.plugin).join(", ")
    : "none is on in this organization; ask an org admin to switch one on";

export const providerPausedMessage = (provider: string): string =>
  `The platform has paused new devices from ${provider}. Ask a super admin to resume the provider.`;

/** A new device names no provider and the org has no default one serving it (400). */
export const providerRequired = (on: DeviceProviderEntry[]): ApiError =>
  new ApiError("device.provider_required", `Choose a device provider: ${providerChoices(on)}`);

/**
 * A new device names a provider that does not serve the org (unknown, not loaded, off in the org,
 * or kernel-internal): `validation_failed` at `provider`.
 */
export const providerNotOn = (
  provider: string,
  on: DeviceProviderEntry[],
  paused: boolean,
): ApiError => {
  const message = paused
    ? providerPausedMessage(provider)
    : `Device provider ${provider} is not on in this organization; choose one of: ${providerChoices(on)}`;
  return new ApiError("validation_failed", message, [{ path: "provider", message }]);
};

/** A new device is created on a dial-in provider: its devices are made by the machine (409). */
export const providerDialIn = (provider: string): ApiError =>
  new ApiError(
    "device.provider_dial_in",
    `Devices of provider ${provider} are connected from the machine: follow its guide in New device (新建设备) instead of creating one here`,
  );

/** A device sign-in names a provider that is no dial-in provider on in the org (403). */
export const dialInProviderUnavailable = (provider: string, paused = false): ApiError =>
  new ApiError(
    "device.provider_unavailable",
    paused
      ? providerPausedMessage(provider)
      : `Device provider ${provider} cannot take a machine in this organization; choose one of the providers listed on the sign-in page`,
  );

export const nameTaken = (): ApiError =>
  new ApiError("device.name_taken", "You already have a device with this name");

/**
 * A device whose provider last reported no file reset (`report.reset` false, device-provider spec
 * §6.1): its files are kept where the provider keeps them and the platform never wipes them
 * (`device.files_on_device`, with the provider's own description). A device with no stored report
 * yet is not refused: its provider's reset decides.
 */
export function refuseDeviceReset(report: DeviceReport | null): void {
  if (report !== null && !report.reset) {
    throw new ApiError(
      "device.files_on_device",
      `This device's provider does not reset its files from here (${report.description.en}).`,
    );
  }
}

/** A copy of `l` for a view (its lists not shared; the kernel-internal tier left out). */
export const limitsView = (l: DeviceLimits): Omit<DeviceLimits, "mode"> => {
  const { mode: _kernelOnly, ...rest } = l;
  return { ...rest, network: { kind: l.network.kind, hosts: [...l.network.hosts] } };
};

/** One side of an audited network change. */
function networkSettingOf(v: unknown): DeviceNetworkSetting {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const mode = o.mode;
  return {
    mode: mode === "open" || mode === "allowlist" || mode === "none" ? mode : null,
    hosts: Array.isArray(o.hosts) ? o.hosts.filter((h): h is string => typeof h === "string") : [],
  };
}

/** One `device.network_changed` audit row as a {@link DeviceSettingChangeView}. */
export function settingChangeOf(
  at: Date,
  d: Record<string, unknown>,
  by: PersonRef | null,
): DeviceSettingChangeView {
  const via: DeviceNetworkChangeVia =
    d.via === "im" || d.via === "token" || d.via === "agent" ? d.via : "web";
  return {
    at: at.toISOString(),
    kind: "network",
    network: { from: networkSettingOf(d.from), to: networkSettingOf(d.to) },
    by,
    via,
  };
}

/** An owner machine has no managed instance policy. Never substitute a target for missing evidence. */
export function sandboxViewOf(
  state: DeviceLimitsState,
  owner: boolean,
  outsideSandbox: boolean,
  recent: DeviceSettingChangeView[],
): DeviceSandboxView {
  const network = state.effective.network;
  const installed = owner ? null : state.applied?.network;
  const appliedNetwork = installed
    ? {
        mode: (installed.kind === "open-public" ? "open" : "allowlist") as "open" | "allowlist",
        hosts: [...installed.hosts],
      }
    : null;
  return {
    network: network.kind === "open-public" ? "open" : "allowlist",
    hosts: [...network.hosts],
    appliedNetwork,
    outsideSandbox,
    pendingNextUse: !owner && state.pendingNextUse,
    pendingFilesReset: !owner && state.pendingFilesReset,
    recent,
  };
}

/**
 * Cancels the pending replacement decisions of devices that are being retired, in the retiring
 * transaction and before the authority locks and any ownership evidence. A decision whose owner
 * cannot be verified aborts the whole retirement: nothing is half-removed and nothing stays live.
 */
export async function cancelProposalsOrRefuse(
  db: KernelSchemaDb,
  orgId: string,
  deviceIds: readonly string[],
): Promise<void> {
  try {
    await cancelDeviceProposals(db, orgId, deviceIds);
  } catch (error) {
    if (!(error instanceof UnverifiableDecision)) throw error;
    throw new ApiError(
      "device.relogin_unverifiable",
      "A pending device replacement for this member cannot be verified, so nothing was removed. " +
        "Reconcile or purge that decision for the device, then retry.",
      undefined,
      { cause: error },
    );
  }
}
