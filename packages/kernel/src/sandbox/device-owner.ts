import type { DeviceProviderEntry } from "./providers.js";

/**
 * Whether a device has an owner (device model simplification design, §5.1): a person owns the
 * machine, consents on it when connecting, and the kernel applies the owner rules of §5.2 to it
 * ({@link OperationRulesService}) instead of the platform and org ceilings.
 *
 */
export function deviceHasOwner(provider: Pick<DeviceProviderEntry, "impl"> | undefined): boolean {
  return provider?.impl.declarations.owner === true;
}
