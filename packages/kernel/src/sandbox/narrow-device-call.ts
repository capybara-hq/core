import { deviceServiceFilesDigest } from "@capybara-hq/plugin-sdk";
import type { DeviceHostMethod } from "../extensions/isolated/codecs/device-arguments.js";
import type { NarrowOwner } from "./device-call-authority.js";

/** What a narrow owner entry binds: its device, provider and, per entry, the service and spec. */
export function narrowAllows(
  narrow: NarrowOwner,
  plugin: string,
  deviceId: string,
  method: DeviceHostMethod,
  named: Record<string, unknown>,
): boolean {
  if (narrow.deviceId !== deviceId || narrow.provider !== plugin) return false;
  const spec = method === "ensureService" ? (named.spec as Record<string, unknown>) : undefined;
  // the loopback refresh only reapplies a running service's baseline, never starts one
  if (narrow.entry === "loopbackRefresh" && named.ifRunning !== true) return false;
  // a rotation or an approved start starts exactly the recorded spec (and never one without it)
  if (narrow.spec) {
    if (!spec || spec.name !== narrow.spec.service) return false;
    try {
      if (deviceServiceFilesDigest(spec.files as never) !== narrow.spec.digest) return false;
    } catch {
      return false;
    }
  }
  // a reconcile status read names only its operation's own tag
  if (narrow.entry === "operationReconcile" && (!narrow.tag || named.tag !== narrow.tag))
    return false;
  // a conversation target reaches only its own plugin's services
  if (narrow.plugin !== undefined) {
    const service = spec ? spec.name : named.name;
    if (typeof service !== "string" || !service.startsWith(`${narrow.plugin}.`)) return false;
  }
  return true;
}
