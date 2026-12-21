import {
  type DeviceProviderDeclarations,
  type OperationRules,
  parseOperationRules,
} from "@capybara-hq/plugin-sdk";
import { ApiError } from "../errors.js";
import { effectiveHosts } from "./public-network.js";

/** Capability is required even for an empty allowlist. The configured target can be
 * larger than the actual rules installed on this instance, so do not encode it here. */
export function assertNetworkCapability(
  declarations: DeviceProviderDeclarations,
  kind: "open-public" | "allowlist",
): void {
  if (!declarations.owner && kind === "allowlist" && !declarations.egressAllowlist)
    throw new ApiError(
      "device.provider_no_allowlist",
      "This provider cannot enforce the organization's device network allowlist. Choose a device whose provider supports allowlists or ask an admin to review the deviceNetwork setting.",
    );
}

/** Lifecycle and service calls get no conversation or run authority. */
export function baselineRules(
  declarations: DeviceProviderDeclarations,
  network: { kind: "open-public" | "allowlist"; hosts: readonly string[] },
): OperationRules {
  assertNetworkCapability(declarations, network.kind);
  return parseOperationRules({
    writeRoots: declarations.owner ? [] : "instance",
    privateHosts: [],
    publicNetwork:
      declarations.owner || network.kind === "open-public"
        ? "open"
        : { allowlist: effectiveHosts(network.hosts) },
  });
}
