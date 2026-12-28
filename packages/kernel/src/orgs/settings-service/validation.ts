import { ApiError } from "../../errors.js";
import type { DevicesNetworkView } from "../../sandbox/device-sandbox-settings.js";
import { resolvePublicNetwork, within } from "../../sandbox/public-network.js";
import type { DeviceNetworkSetting } from "../device-network-setting.js";
import {
  membersConnectChannels,
  NAV_PRIMARY_MAX,
  type OrgSettings,
  type OrgSettingsPatch,
} from "./schemas.js";

export const externalSharingNotAllowed = (message: string): ApiError =>
  new ApiError("org.external_sharing_not_allowed", message);

/** Checks the primary navigation limit for plugin pages. */
export function checkNavigationPrimaryLimit(patch: OrgSettingsPatch): void {
  const primary = patch.navigation?.pluginPages.filter((e) => e.section === "primary").length;
  if (primary !== undefined && primary > NAV_PRIMARY_MAX) {
    throw new ApiError(
      "org_settings.nav_primary_limit",
      `At most ${NAV_PRIMARY_MAX} plugin pages can be in the primary navigation`,
      [{ path: "navigation.pluginPages" }],
    );
  }
}

/**
 * Validate stored coverage as well as current reach. A platform restriction can hide a
 * widening that would become active when the platform changes.
 */
export function checkNetwork(
  platform: DevicesNetworkView,
  current: DeviceNetworkSetting | undefined,
  next: DeviceNetworkSetting | null,
  onlyNarrows: boolean,
): void {
  if (next === null) {
    if (onlyNarrows) {
      throw new ApiError(
        "org.network_not_allowed",
        "Following the platform requires a person in the organization settings.",
        [{ path: "deviceNetwork" }],
      );
    }
    return;
  }
  const requested = { mode: "allowlist" as const, hosts: next.hosts };
  if (!within(requested, platform)) {
    throw new ApiError(
      "org.sandbox_egress_not_allowed",
      "The requested public hosts exceed the platform allowlist. Ask a super admin to review it.",
      [{ path: "deviceNetwork.hosts" }],
    );
  }
  if (
    onlyNarrows &&
    ((current !== undefined && !within(requested, { mode: "allowlist", hosts: current.hosts })) ||
      !within(resolvePublicNetwork(platform, next), resolvePublicNetwork(platform, current)))
  ) {
    throw new ApiError(
      "org.sandbox_egress_not_allowed",
      "Widening public access needs a person in the organization settings.",
      [{ path: "deviceNetwork.hosts" }],
    );
  }
}

/** Refuses non-narrowing changes to `externalSharing` and `channelsMemberConnect` for tokens/Platform tool. */
export function checkOtherRestrictions(before: OrgSettings, patch: OrgSettingsPatch): void {
  if (patch.externalSharing === "on" && before.externalSharing !== "on") {
    throw externalSharingNotAllowed(
      "Turning external sharing on needs a person in the organization settings on the web; an API token or the Platform tool may only turn it off.",
    );
  }
  if (
    (patch.channelsMemberConnect === "on" || patch.channelsMemberConnect === null) &&
    !membersConnectChannels(before)
  ) {
    throw new ApiError(
      "org.member_channels_not_allowed",
      "Letting members connect channels needs a person in the organization settings on the web; an API token or the Platform tool may only turn it off.",
    );
  }
}
