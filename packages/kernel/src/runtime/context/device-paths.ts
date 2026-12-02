import type { SandboxRoots } from "@capybara-hq/plugin-sdk";
import type { ManagedDevicePathsV1 } from "../../conversations/events.js";
import { managedDevicePathsHash, managedDevicePathsIdemKey } from "./permission-profile.js";

export type DevicePathsPayload = ManagedDevicePathsV1;

/** Whether two sets of roots are the same paths. */
export const sameRoots = (a: SandboxRoots, b: SandboxRoots): boolean =>
  a.workspace === b.workspace && a.skills === b.skills && a.tmp === b.tmp;

/** Append the managed paths only when their recorded facts change. */
export function devicePathsChangeFromPayload(
  latest: { seq: number; payload: DevicePathsPayload } | undefined,
  payload: DevicePathsPayload,
  runId?: string,
): {
  type: "device_paths";
  runId?: string;
  idemKey: string;
  payload: DevicePathsPayload;
} | null {
  if (latest && managedDevicePathsHash(latest.payload) === managedDevicePathsHash(payload))
    return null;
  return {
    type: "device_paths",
    ...(runId !== undefined && { runId }),
    idemKey: managedDevicePathsIdemKey(payload, latest?.seq ?? 0),
    payload: structuredClone(payload),
  };
}
