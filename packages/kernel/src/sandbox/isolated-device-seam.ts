import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import type { DeviceCallAuthority } from "./device-call-authority.js";
import type { SandboxLease } from "./leases.js";
import type { StreamBinding } from "./stream-binding.js";

/**
 * The kernel authority an isolated provider call binds: the device lease the kernel entry point
 * holds and the authority it acts with. Passed explicitly by the lease point that took the lease
 * (SandboxService), never from a provider, a request, the child or async context.
 */
export interface DeviceCallScope {
  readonly deviceId: string;
  readonly lease: SandboxLease;
  /** None: every call is refused (a missing principal is never defaulted). */
  readonly authority: DeviceCallAuthority | undefined;
  /** A viewer's stream binding: the only way the scope's `openStream` is served. */
  readonly stream?: StreamBinding;
}

/** Binds an isolated device point to one lease point's scope (isolated-device-calls.ts). */
export type IsolatedDeviceWrap = (
  plugin: string,
  point: DeviceProvider,
  scope: DeviceCallScope,
) => DeviceProvider;

/**
 * The wraps the gated test installation created (TESTS ONLY). Kept apart from the installation
 * so DeviceProviders depends on nothing of the isolated host: it accepts only a wrap recorded
 * here, never an arbitrary function.
 */
const wraps = new WeakSet<IsolatedDeviceWrap>();

export function recordIsolatedDeviceWrap(wrap: IsolatedDeviceWrap): IsolatedDeviceWrap {
  wraps.add(wrap);
  return wrap;
}

export function isIsolatedDeviceWrap(value: unknown): value is IsolatedDeviceWrap {
  return typeof value === "function" && wraps.has(value as IsolatedDeviceWrap);
}
