import { type DeviceProviderEntry, servesDialIn } from "./providers.js";

/**
 * Whether a device has an owner (device model simplification design, §5.1): a person owns the
 * machine, consents on it when connecting, and the kernel applies the owner rules of §5.2 to it
 * ({@link OperationRulesService}) instead of the platform and org ceilings.
 *
 * Phase 1 rule: the device's provider serves dial-in (`device-local`). Phase 3 replaces this test
 * with the provider's `owner` declaration; every branch on owner devices goes through this one
 * function so that change touches one place. A device without a provider (undefined) has none.
 */
export function deviceHasOwner(provider: Pick<DeviceProviderEntry, "impl"> | undefined): boolean {
  return provider !== undefined && servesDialIn(provider);
}
